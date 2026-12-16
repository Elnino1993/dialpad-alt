import Stripe from 'stripe'

/** A row of `plans`, numbers already made numbers. */
export interface PlanRow {
  id: string; name: string; public: boolean; seat_cents: number; minutes_per_seat: number; overage_cents_per_min: number; number_cents: number; numbers_included: number
  ai_cents_per_min: number | null; sms_cents: number | null; trial_days: number; tax_percent: number; new_days: number; new_calls: number; new_spend: number; new_people: number; new_numbers: number
  stripe_product: string | null; stripe_seat_price: string | null; stripe_number_price: string | null; archived_at: Date | null; created_at: Date
}
export type StripeEvent = Stripe.Event
/** A subscription as it is now, with what its latest invoice paid. */
export interface SubscriptionNow { status: string; start: Date | null; end: Date | null; invoice: { id: string; paidCents: number; /** The invoice as Stripe has it now, to keep it when its own events came before the company existed. */ raw?: any } | null }

/** Everything we ask of Stripe. Minutes over the package and AI minutes are not Stripe prices: they go onto the invoice as lines. */
export interface Payments {
  /** Creates new prices when amounts changed, never edits old ones. */
  syncPlan(p: PlanRow): Promise<{ product: string; seatPrice: string; numberPrice: string }>
  /** Returns the Checkout URL; `ref` goes to client_reference_id. */
  checkout(o: { customerEmail: string; customer?: string; plan: PlanRow; seats: number; numbers: number; trialDays: number; ref: string; successUrl: string; cancelUrl: string; metadata?: Record<string, string> }): Promise<string>
  /** The portal settings we allow: the card and past invoices only. Made once in Stripe, found again by its metadata. */
  portalConfiguration(): Promise<string>
  portal(customer: string, returnUrl: string, configuration: string): Promise<string>
  /** With proration. */
  setQuantities(subscription: string, seats: number, numbers: number): Promise<void>
  /** Without proration, so the new prices count from the next period. */
  moveToPrices(subscription: string, plan: PlanRow): Promise<void>
  addLine(o: { customer: string; invoice: string; cents: number; description: string; key: string }): Promise<void>
  /** A one-off invoice of these lines, charged to `paymentMethod` (the ended subscription's card: Checkout keeps it there), else to the customer's default. `key` makes a retry a no-op. */
  finalInvoice(o: { customer: string; key: string; paymentMethod?: string | null; lines: { what: string; cents: number; description: string }[] }): Promise<void>
  /** Events can reach us before the company exists; this is read once it does. */
  subscriptionNow(subscription: string): Promise<SubscriptionNow | null>
  /** `charge` may also be a PaymentIntent id (pi_…). `key` makes a retried refund a no-op. */
  refund(charge: string, cents?: number, key?: string): Promise<void>
  /** Ends the subscription at once, without proration. `reason` goes to cancellation_details.comment and comes back on the deleted event. */
  cancelNow(subscription: string, reason?: string): Promise<void>
  /** What paid the invoice, for a refund: a PaymentIntent or charge id; null when nothing was charged (a trial). */
  paymentOf(invoice: string): Promise<string | null>
  /** Disputes name only the charge. */
  chargeCustomer(charge: string): Promise<string | null>
  /** Null when the subscription never had a trial. Invoices do not say it. */
  trialEnd(subscription: string): Promise<Date | null>
  /** `key` makes a retried discount a no-op. */
  coupon(subscription: string, percentOff: number, months: number, key?: string): Promise<void>
  /** The trial ends then, without proration. */
  trialUntil(subscription: string, until: Date): Promise<void>
  /** Ends the subscription when the paid month ends. */
  cancelAtEnd(subscription: string): Promise<void>
  /** Throws on a bad signature. */
  event(raw: Buffer, signature: string): StripeEvent
}

/** Stripe said no for certain (a bad request, a declined card, a wrong key): nothing happened, so it may be asked again freely.
 * A lost connection, a 5xx, a rate limit or a request still running may have gone through. */
export const refusedByStripe = (e: unknown) => { const x = e as { type?: string; statusCode?: number }; return x?.type === 'StripeInvalidRequestError' || x?.type === 'StripeCardError' || (!!x?.statusCode && x.statusCode >= 400 && x.statusCode < 500 && x.statusCode !== 409 && x.statusCode !== 429) }
const PORTAL = 'card-and-invoices-v1'
/** The comment of a subscription the operator ended by making the company free: its end is never billed. */
export const DROP_TO_FREE = 'switchyard:drop-to-free'
/** The comment of a subscription ended because the operator closed the company: its end is not billed either, and a reopened company adds a card again. */
export const CLOSED = 'switchyard:closed'
type Kind = 'seat' | 'number'
const kind = (i: Stripe.SubscriptionItem) => i.price.metadata.kind as Kind | undefined
const prices = (p: PlanRow) => { if (!p.stripe_seat_price || !p.stripe_number_price) throw new Error(`Plan ${p.name} is not in Stripe yet.`); return { seat: p.stripe_seat_price, number: p.stripe_number_price } }

/** Null without STRIPE_SECRET: billing is off. STRIPE_HOST is host:port:protocol, for the fake Stripe of the stand. Throws on settings that cannot work. */
export function paymentsFromEnv(env: Record<string, string | undefined> = process.env): Payments | null {
  const h = /^([^:]+):(\d+):(https?)$/.exec(env.STRIPE_HOST ?? ''); if (env.STRIPE_HOST && !h) throw new Error('STRIPE_HOST must be host:port:protocol')
  if (!env.STRIPE_SECRET) return null
  if (!env.STRIPE_WEBHOOK_SECRET) throw new Error('Missing STRIPE_WEBHOOK_SECRET in the environment')
  return stripePayments(env.STRIPE_SECRET, env.STRIPE_WEBHOOK_SECRET, h ? { host: h[1], port: Number(h[2]), protocol: h[3] as 'http' | 'https' } : undefined)
}

/** `host` points the SDK elsewhere, at the fake Stripe of the stand. The API version is the one the SDK is built for. */
export function stripePayments(secret: string, webhookSecret: string, host?: { host: string; port: number; protocol: 'http' | 'https' }): Payments {
  const stripe = new Stripe(secret, { maxNetworkRetries: 2, ...host })
  async function price(product: string, old: string | null, cents: number, k: Kind) {
    if (old) { const p = await stripe.prices.retrieve(old); if (p.active && p.product === product && p.unit_amount === cents) return old }
    return (await stripe.prices.create({ product, currency: 'usd', unit_amount: cents, recurring: { interval: 'month' }, metadata: { kind: k } })).id
  }
  /** The newest number price of a product, for a subscription that started without numbers. */
  async function numberPrice(product: string) { return (await stripe.prices.list({ product, active: true, limit: 100 })).data.filter(p => p.metadata.kind === 'number').sort((a, b) => b.created - a.created)[0]?.id }
  const items = async (subscription: string) => (await stripe.subscriptions.retrieve(subscription)).items.data
  let portalId: Promise<string> | undefined
  return {
    async syncPlan(p) {
      const product = p.stripe_product ? (await stripe.products.update(p.stripe_product, { name: p.name })).id : (await stripe.products.create({ name: p.name, metadata: { plan: p.id } })).id
      return { product, seatPrice: await price(product, p.stripe_seat_price, p.seat_cents, 'seat'), numberPrice: await price(product, p.stripe_number_price, p.number_cents, 'number') }
    },
    async checkout(o) {
      const pr = prices(o.plan), s = await stripe.checkout.sessions.create({
        mode: 'subscription', allowed_payment_method_types: ['card'], client_reference_id: o.ref, success_url: o.successUrl, cancel_url: o.cancelUrl, ...(o.metadata ? { metadata: o.metadata } : {}), ...(o.customer ? { customer: o.customer } : { customer_email: o.customerEmail }),
        line_items: [{ price: pr.seat, quantity: o.seats }, ...(o.numbers > 0 ? [{ price: pr.number, quantity: o.numbers }] : [])],
        ...(o.trialDays > 0 ? { subscription_data: { trial_period_days: o.trialDays } } : {}),
      })
      if (!s.url) throw new Error('Stripe gave no Checkout address.'); return s.url
    },
    portalConfiguration() {
      portalId ??= (async () => {
        const found = (await stripe.billingPortal.configurations.list({ active: true, limit: 100 })).data.find(c => c.metadata?.switchyard === PORTAL)
        if (found) return found.id
        // Plans and cancelling go through our own screen, so the owner alone can change them and the newcomer rules hold.
        return (await stripe.billingPortal.configurations.create({ metadata: { switchyard: PORTAL }, features: {
          payment_method_update: { enabled: true }, invoice_history: { enabled: true }, customer_update: { enabled: false }, subscription_cancel: { enabled: false }, subscription_update: { enabled: false },
        } }, { idempotencyKey: 'portal:' + PORTAL })).id
      })().catch(e => { portalId = undefined; throw e })
      return portalId
    },
    async portal(customer, returnUrl, configuration) { return (await stripe.billingPortal.sessions.create({ customer, return_url: returnUrl, configuration })).url },
    async setQuantities(subscription, seats, numbers) {
      const all = await items(subscription), seat = all.find(i => kind(i) !== 'number'), num = all.find(i => kind(i) === 'number'), change: Stripe.SubscriptionUpdateParams.Item[] = []
      if (seat) change.push({ id: seat.id, quantity: seats })
      if (num) change.push({ id: num.id, quantity: numbers })
      else if (numbers > 0 && seat) { const p = await numberPrice(typeof seat.price.product === 'string' ? seat.price.product : seat.price.product.id); if (!p) throw new Error('This plan has no number price in Stripe.'); change.push({ price: p, quantity: numbers }) }
      if (change.length) await stripe.subscriptions.update(subscription, { items: change, proration_behavior: 'create_prorations' })
    },
    async moveToPrices(subscription, plan) {
      const pr = prices(plan), change = (await items(subscription)).map(i => ({ id: i.id, price: kind(i) === 'number' ? pr.number : pr.seat }))
      await stripe.subscriptions.update(subscription, { items: change, proration_behavior: 'none' })
    },
    async addLine(o) { await stripe.invoiceItems.create({ customer: o.customer, invoice: o.invoice, amount: Math.round(o.cents), currency: 'usd', description: o.description }, { idempotencyKey: o.key }) },
    async finalInvoice(o) {
      for (const l of o.lines) await stripe.invoiceItems.create({ customer: o.customer, amount: Math.round(l.cents), currency: 'usd', description: l.description }, { idempotencyKey: `${o.key}:${l.what}` })
      const i = await stripe.invoices.create({ customer: o.customer, pending_invoice_items_behavior: 'include', collection_method: 'charge_automatically', auto_advance: true, ...(o.paymentMethod ? { default_payment_method: o.paymentMethod } : {}) }, { idempotencyKey: o.key })
      await stripe.invoices.finalizeInvoice(i.id!, {}, { idempotencyKey: o.key + ':finalize' })
    },
    async subscriptionNow(subscription) {
      const s = await stripe.subscriptions.retrieve(subscription, { expand: ['latest_invoice'] }), item: any = s.items.data[0], i = s.latest_invoice, when = (secs?: number) => secs ? new Date(secs * 1000) : null
      const raw = !i ? null : typeof i === 'string' ? await stripe.invoices.retrieve(i) : i
      return { status: s.status, start: when(item?.current_period_start), end: when(item?.current_period_end), invoice: !raw ? null : { id: raw.id!, paidCents: raw.status === 'paid' ? raw.amount_paid : 0, raw } }
    },
    async refund(charge, cents, key) { await stripe.refunds.create({ ...(charge.startsWith('pi_') ? { payment_intent: charge } : { charge }), ...(cents === undefined ? {} : { amount: cents }) }, key ? { idempotencyKey: key } : undefined) },
    async cancelNow(subscription, reason) { await stripe.subscriptions.cancel(subscription, reason ? { cancellation_details: { comment: reason } } : {}, { idempotencyKey: 'cancel:' + subscription + (reason ? ':' + reason : '') }) },
    async paymentOf(invoice) {
      const p = (await stripe.invoices.retrieve(invoice, { expand: ['payments'] })).payments?.data.find(x => x.status === 'paid' && x.amount_paid && x.amount_paid > 0)?.payment
      const id = p?.payment_intent ?? p?.charge; return id ? (typeof id === 'string' ? id : id.id) : null
    },
    async trialEnd(subscription) { const t = (await stripe.subscriptions.retrieve(subscription)).trial_end; return t ? new Date(t * 1000) : null },
    async chargeCustomer(charge) { const c = (await stripe.charges.retrieve(charge)).customer; return c ? (typeof c === 'string' ? c : c.id) : null },
    async coupon(subscription, percentOff, months, key) {
      const once = (what: string) => key ? { idempotencyKey: what + key } : undefined
      const c = await stripe.coupons.create({ percent_off: percentOff, duration: 'repeating', duration_in_months: months }, once('coupon:'))
      await stripe.subscriptions.update(subscription, { discounts: [{ coupon: c.id }] }, once('discount:'))
    },
    async trialUntil(subscription, until) { await stripe.subscriptions.update(subscription, { trial_end: Math.floor(until.getTime() / 1000), proration_behavior: 'none' }) },
    async cancelAtEnd(subscription) { await stripe.subscriptions.update(subscription, { cancel_at_period_end: true }) },
    event: (raw, signature) => stripe.webhooks.constructEvent(raw, signature, webhookSecret),
  }
}
