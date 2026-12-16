import type { FastifyInstance } from 'fastify'
import type Stripe from 'stripe'
import type { Db } from '../db.ts'
import type { Mailer } from '../mail.ts'
import { billableMinutes } from './minutes.ts'
import { CLOSED, DROP_TO_FREE, type Payments } from './payments.ts'
import { createFromCheckout } from './signup.ts'

/** A paused subscription is a trial that ended without a card; incomplete, a first payment that did not go through: both overdue, so access ends on the usual clock. */
const STATES: Record<string, string> = { trialing: 'trial', active: 'active', past_due: 'past_due', unpaid: 'past_due', paused: 'past_due', incomplete: 'past_due', canceled: 'cancelled', incomplete_expired: 'cancelled' }
const INVOICE_STATES = ['draft', 'open', 'paid', 'uncollectible', 'void']
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const idOf = (x: string | { id: string } | null | undefined) => x == null ? null : typeof x === 'string' ? x : x.id
const at = (secs: number) => new Date(secs * 1000)
/** Minutes at a price in thousandths of a cent, in whole cents rounded up. Integers only, so 0.333¢ × 300 is 100, not 99.9 rounded the wrong way. */
const centsUp = (minutes: number, milli: number) => Math.ceil(minutes * milli / 1000)
/** Webhook payloads carry ids, not objects; older API versions keep the price and the proration flag elsewhere. */
const priceOf = (l: any) => idOf(l.pricing?.price_details?.price ?? l.price)
const isProration = (l: any) => !!(l.parent?.subscription_item_details?.proration ?? l.proration)
const subscriptionOf = (i: any) => idOf(i.parent?.subscription_details?.subscription ?? i.subscription)
const day = (d: Date) => d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })

interface Found { tenant: string; name: string; has_plan: boolean; owner_email: string | null; seat_prices: string[]; package: number; over_milli: number; ai_milli: number | null; tax_bp: number }

/** Minutes over the package, AI minutes, then tax on `subtotal` and both. Only lines with money. */
function usageLines(t: Found, seats: number, used: { talk: number; ai: number }, subtotal: number) {
  const included = t.package * seats, over = Math.max(0, used.talk - included), overCents = centsUp(over, t.over_milli), aiCents = t.ai_milli === null ? 0 : centsUp(used.ai, t.ai_milli)
  const tax = Math.floor(((subtotal + overCents + aiCents) * t.tax_bp + 5000) / 10000)
  return [{ what: 'overage', cents: overCents, description: `${over} minutes over the ${included} included` }, { what: 'ai', cents: aiCents, description: `${used.ai} minutes with AI` }, { what: 'tax', cents: tax, description: `Taxes and fees (${t.tax_bp / 100}%)` }].filter(l => l.cents > 0)
}

/** Stripe's events. Each is taken once (a retry of a handled one is answered 200), a failed one is forgotten so Stripe's retry is handled, and state changes older than the last applied one are dropped. */
export function webhookRoutes(app: FastifyInstance, db: Db, pay: Payments | null, mail: Mailer, origin: string, operatorMail?: string) {
  const tell = (to: string | null | undefined, subject: string, text: string) => { if (to) void mail.send(to, subject, text).catch(e => console.error('billing mail:', e.message)) }
  /** By subscription when there is one: a customer can hold a cancelled duplicate whose events must not touch the company. */
  const find = async (event: string, customer: string | null, subscription: string | null) => (await db.system('select * from billing_find($1,$2,$3)', [event, subscription ? null : customer, subscription]))[0] as Found | undefined
  const findInvoice = (e: Stripe.Event, i: Stripe.Invoice) => find(e.id, idOf(i.customer), subscriptionOf(i))

  /** A payment that must not stand: stopped and given back. Stripe keys make a retry repeat nothing. 'unknown' when no invoice was found to say what was charged. */
  async function undo(subscription: string, invoice: string | null): Promise<'refunded' | 'free' | 'unknown'> {
    const inv = invoice ?? (await pay!.subscriptionNow(subscription))?.invoice?.id ?? null
    await pay!.cancelNow(subscription)
    const paid = inv ? await pay!.paymentOf(inv) : null
    if (paid) await pay!.refund(paid, undefined, 'refund:' + inv)
    return paid ? 'refunded' : inv ? 'free' : 'unknown'
  }
  const undone = (r: 'refunded' | 'free' | 'unknown') => r === 'refunded' ? ' and refunded the payment. The refund reaches your card in 5 to 10 days.' : r === 'free' ? '. Nothing was charged.' : '.'

  /** With real Stripe the subscription's own events and its first invoice usually come before Checkout's, when the company could not be found yet: what they said is read now. */
  async function settle(e: Stripe.Event, subscription: string) {
    const t = await find(e.id, null, subscription), now = t ? await pay!.subscriptionNow(subscription) : null; if (!t || !now) return
    await db.system('select billing_subscription($1,$2,$3,$4,$5)', [t.tenant, at(e.created), STATES[now.status] ?? null, now.start, now.end])
    if (now.invoice?.raw) await record(e, now.invoice.raw, t)
    if (now.invoice?.paidCents) { await db.system('select billing_paid($1,$2,$3)', [t.tenant, at(e.created), now.invoice.paidCents]); await db.system('select billing_last_paid($1,$2,$3,$4)', [t.tenant, at(e.created), now.invoice.id, now.invoice.paidCents]) }
  }

  async function checkout(e: Stripe.Event, s: Stripe.Checkout.Session) {
    const customer = idOf(s.customer), subscription = idOf(s.subscription), invoice = idOf(s.invoice), email = s.customer_details?.email ?? s.customer_email, ref = s.client_reference_id ?? ''
    // Only cards are offered, but a session completed without money (a delayed method) must not make or activate a company.
    if (s.mode !== 'subscription' || !customer || !subscription || !['paid', 'no_payment_required'].includes(s.payment_status)) return
    if (s.metadata?.signup) {
      const made = (await createFromCheckout(db, s.metadata.signup, s.metadata.plan, customer, subscription)).outcome
      // The page after Checkout says this mail comes.
      if (made === 'created') tell(email, 'Your Switchyard company is ready', `Your company is ready. Sign in with this email and the password you chose:\n\n${origin}/app.html`)
      if (made !== 'duplicate') return settle(e, subscription)
      const r = await undo(subscription, invoice)
      await db.system('select billing_refunded($1,$2,$3)', [null, s.metadata.signup, JSON.stringify({ email, subscription, refunded: r === 'refunded' })])
      tell(email, 'Your second Switchyard payment was cancelled', `This email already has a Switchyard company, so we did not make another one. We cancelled the new subscription${undone(r)}\n\nSign in with this email to use your company.`)
    } else if (ref.startsWith('tenant:')) {
      const tenant = ref.slice('tenant:'.length), r = UUID.test(tenant) ? (await db.system('select billing_card($1,$2,$3,$4) r', [tenant, customer, subscription, s.payment_status === 'paid']))[0].r : 'duplicate'
      if (r !== 'duplicate') return settle(e, subscription)
      const u = await undo(subscription, invoice)
      if (UUID.test(tenant)) await db.system('select billing_refunded($1,$2,$3)', [tenant, null, JSON.stringify({ email, subscription, refunded: u === 'refunded' })])
      tell(email, 'Your new Switchyard subscription was cancelled', `Your company already pays for Switchyard, is not on a plan, or is closed, so we cancelled the new subscription${undone(u)}\n\nTo change your card, open Billing in Switchyard.`)
    }
  }

  async function subscriptionChanged(e: Stripe.Event, s: Stripe.Subscription) {
    const t = await find(e.id, null, s.id); if (!t) return
    // The operator made the company free: nothing to bill, hold or tell. The event finishes the drop, in case the operator's request failed after Stripe cancelled.
    if (e.type === 'customer.subscription.deleted' && s.cancellation_details?.comment === DROP_TO_FREE) { await db.system('select billing_drop($1)', [t.tenant]); return }
    // The operator closed the company: no last bill either. The event finishes it, in case the operator's request failed after Stripe cancelled.
    if (e.type === 'customer.subscription.deleted' && s.cancellation_details?.comment === CLOSED) { await db.system('select billing_closed($1)', [t.tenant]); return }
    const item: any = s.items?.data?.[0], start = item?.current_period_start ?? (s as any).current_period_start, end = item?.current_period_end ?? (s as any).current_period_end
    if (e.type === 'customer.subscription.deleted' && t.has_plan && start && end) await finalBill(t, s, start, s.ended_at ?? end)
    const pause = (await db.system('select billing_subscription($1,$2,$3,$4,$5) p', [t.tenant, at(e.created), STATES[s.status] ?? null, start ? at(start) : null, end ? at(end) : null]))[0].p as Date | null
    if (pause) tell(t.owner_email, 'Your Switchyard subscription has ended', `The subscription of ${t.name} has ended, so outgoing calls are stopped. Incoming calls still work.\n\nTo start again, open Billing in Switchyard and add a card. Otherwise the company is paused on ${day(new Date(pause))}.`)
  }

  /** No cycle invoice follows the last month, so its minutes over the package, AI minutes and their tax go on an invoice of their own. Its seats were paid in advance. */
  async function finalBill(t: Found, s: Stripe.Subscription, start: number, end: number) {
    if (s.trial_end && s.trial_end >= end) return
    const used = await db.tenant(t.tenant, q => billableMinutes(q, at(start), at(end))); if (!used.talk && !used.ai) return
    const prices = new Set(t.seat_prices), seats = (s.items?.data ?? []).filter(i => prices.has(idOf(i.price)!)).reduce((n, i) => n + (i.quantity ?? 0), 0)
    if (!seats) throw new Error(`subscription ${s.id} has no seat item for ${[...prices].join(', ')}`)
    const lines = usageLines(t, seats, used, 0)
    if (lines.length) await pay!.finalInvoice({ customer: idOf(s.customer)!, key: s.id + ':final', paymentMethod: idOf(s.default_payment_method), lines })
  }

  /** The draft of a new period gets the minutes over the package of the period that ended, AI minutes, then tax on all of it. */
  async function bill(e: Stripe.Event, i: Stripe.Invoice) {
    if (i.status !== 'draft' || i.billing_reason !== 'subscription_cycle') return
    const t = await findInvoice(e, i); if (!t?.has_plan) return
    const prices = new Set(t.seat_prices), seats = i.lines.data.filter(l => !isProration(l) && prices.has(priceOf(l)!)).reduce((n, l) => n + (l.quantity ?? 0), 0)
    // Without seats every minute would look like overage: Stripe is told to try again and the log says why.
    if (!seats) throw new Error(`invoice ${i.id} has no seat line for ${[...prices].join(', ')}`)
    // Minutes of a free trial are free, the package included.
    const sub = subscriptionOf(i), trial = sub ? await pay!.trialEnd(sub) : null, free = !!trial && i.period_end * 1000 <= trial.getTime()
    const used = free ? { talk: 0, ai: 0 } : await db.tenant(t.tenant, q => billableMinutes(q, at(i.period_start), at(i.period_end)))
    for (const l of usageLines(t, seats, used, i.subtotal)) await pay!.addLine({ customer: idOf(i.customer)!, invoice: i.id!, cents: l.cents, description: l.description, key: `${i.id}:${l.what}` })
    // The month that ended is billed on its terms; a plan chosen during it, and the plan's terms of today, start now.
    await db.system('select billing_plan_due($1)', [t.tenant])
  }

  /** Every invoice event keeps the invoice as Stripe shows it. A redelivery, or an event that comes after a newer one, changes nothing. */
  async function record(e: Stripe.Event, i: Stripe.Invoice, t?: Found) {
    t ??= await findInvoice(e, i); if (!t || !i.id || !INVOICE_STATES.includes(i.status as string)) return
    const when = (secs: number | null | undefined) => secs ? at(secs) : null
    await db.system('select billing_invoice($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)', [t.tenant, at(e.created), i.id, i.number, i.total ?? i.amount_due ?? 0, i.amount_paid ?? 0, i.status === 'open' ? i.amount_remaining ?? Math.max(0, (i.total ?? 0) - (i.amount_paid ?? 0)) : 0, i.status, when(i.period_start), when(i.period_end), i.hosted_invoice_url ?? null, when(i.due_date),
      i.status === 'paid' ? when(i.status_transitions?.paid_at) ?? at(e.created) : null, when(i.created)])
  }

  /** What a charge has given back so far; money kept net of it. */
  async function refunded(e: Stripe.Event, c: Stripe.Charge) {
    const t = await find(e.id, idOf(c.customer as any), null); if (t && c.amount_refunded > 0) await db.system('select billing_refund($1,$2,$3,$4)', [t.tenant, at(e.created), c.id, c.amount_refunded])
  }

  async function paid(e: Stripe.Event, i: Stripe.Invoice) {
    const t = await findInvoice(e, i); if (!t) return
    await record(e, i, t)
    await db.system('select billing_paid($1,$2,$3)', [t.tenant, at(e.created), i.amount_paid ?? 0]); await db.system('select billing_last_paid($1,$2,$3,$4)', [t.tenant, at(e.created), i.id, i.amount_paid ?? 0])
  }

  async function failed(e: Stripe.Event, i: Stripe.Invoice) {
    const t = await findInvoice(e, i); if (t) await record(e, i, t)
    if (!t || !(await db.system('select billing_failed($1,$2,$3) ok', [t.tenant, at(e.created), i.id]))[0].ok) return
    tell(t.owner_email, 'Your Switchyard payment did not go through', 'We could not charge your card for Switchyard. Stripe will try again over the next days.\n\nOpen Switchyard, go to Billing and update your card. If payment still fails, outgoing calls stop 7 days after the last try. Incoming calls keep working.')
  }

  async function dispute(e: Stripe.Event, d: Stripe.Dispute) {
    const charge = idOf(d.charge), customer = charge ? await pay!.chargeCustomer(charge) : null, t = customer ? await find(e.id, customer, null) : undefined
    if (!t) { console.error(`dispute ${d.id}: no company for charge ${charge}`); return }
    await db.system('select billing_dispute($1,$2,$3)', [t.tenant, at(e.created), JSON.stringify({ dispute: d.id, charge, cents: d.amount, reason: d.reason })])
    tell(operatorMail, `Payment dispute: ${t.name}`, `${t.name} disputed a payment of $${(d.amount / 100).toFixed(2)} (reason: ${d.reason}). ${t.has_plan ? 'Their outgoing calls are on hold until a payment goes through.' : 'The company has no plan, so its calls go on.'}\n\nDispute ${d.id} is in Stripe.`)
  }

  async function handle(e: Stripe.Event) {
    const o: any = e.data.object
    switch (e.type) {
      case 'checkout.session.completed': return checkout(e, o)
      case 'customer.subscription.created': case 'customer.subscription.updated': case 'customer.subscription.deleted': return subscriptionChanged(e, o)
      case 'invoice.created': await record(e, o); return bill(e, o)
      case 'invoice.finalized': case 'invoice.voided': case 'invoice.marked_uncollectible': return record(e, o)
      case 'charge.refunded': return refunded(e, o)
      case 'invoice.paid': return paid(e, o)
      case 'invoice.payment_failed': return failed(e, o)
      case 'charge.dispute.created': return dispute(e, o)
    }
  }

  // Stripe events can be larger than the app's usual 16 KB.
  app.post('/stripe/webhook', { bodyLimit: 1_048_576 }, async (req, reply) => {
    if (!pay) return reply.code(503).send({ code: 'billing-off', message: 'Payments are not set up on this server.' })
    let e: Stripe.Event
    try { e = pay.event(req.body as Buffer, String(req.headers['stripe-signature'] ?? '')) } catch { return reply.code(400).send({ code: 'signature', message: 'The signature does not match.' }) }
    const taken = (await db.system('select billing_event_take($1,$2) r', [e.id, e.type]))[0].r
    if (taken === 'done') return { received: true }
    if (taken === 'busy') return reply.code(409).send({ code: 'busy', message: 'This event is being handled. Try again later.' })
    // Done is written only after handling: a process that dies halfway leaves the event to be taken again. Handlers can run twice safely.
    try { await handle(e); await db.system('select billing_event_done($1)', [e.id]) } catch (x) {
      await db.system('select billing_event_drop($1)', [e.id]).catch(() => {})
      console.error(`stripe event ${e.id} (${e.type}):`, (x as Error).message); return reply.code(500).send({ code: 'server', message: 'Try again.' })
    }
    return { received: true }
  })
}
