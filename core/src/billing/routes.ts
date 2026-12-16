import type { FastifyInstance, FastifyReply } from 'fastify'
import type { Person } from '../crm.ts'
import type { Db, Query } from '../db.ts'
import type { Mailer } from '../mail.ts'
import { operatorIs } from '../owner.ts'
import { billableMinutes } from './minutes.ts'
import { DROP_TO_FREE, refusedByStripe, type Payments, type PlanRow } from './payments.ts'

const uuid = { type: 'string', format: 'uuid' }, idParams = { type: 'object', properties: { id: uuid } }
const body = (properties: object) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties })
const off = { code: 'billing-off', message: 'Payments are not set up on this server.' }
const dollars = (cents: number) => '$' + (cents / 100).toFixed(2)
/** As on the invoice: minutes at a price in thousandths of a cent, rounded up to whole cents. */
const centsUp = (minutes: number, milli: number) => Math.ceil(minutes * milli / 1000)

export interface Mine { plan: PlanRow | null; next_plan: { id: string; name: string } | null; state: string; period_start: Date | null; period_end: Date | null; new_until: Date | null; failed_at: Date | null; customer: string | null; subscription: string | null; live: boolean; trial_days: number | null; people: number; numbers: number; owner_email: string | null; terms: { package: number; over_milli: number; ai_milli: number | null; tax_bp: number } }

const mine = async (q: Query) => (await q('select * from billing_mine()'))[0] as Mine
/** What the next invoice will come to: seats and numbers for the next month, minutes of this one (free in a trial), tax last. Before a subscription the calendar month stands in; minutes count on the terms of the month that runs. */
export async function expectedBill(q: Query, b: Mine) {
  const p = b.plan, now = new Date(), tm = b.terms
  const from = b.period_start ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)), to = b.period_end ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
  const used = await billableMinutes(q, from, to), included = p ? tm.package * b.people : 0; let expected = 0
  if (p) {
    const free = b.state === 'trial', subtotal = p.seat_cents * b.people + p.number_cents * b.numbers + (free ? 0 : centsUp(Math.max(0, used.talk - included), tm.over_milli) + (tm.ai_milli === null ? 0 : centsUp(used.ai, tm.ai_milli)))
    expected = subtotal + Math.floor((subtotal * tm.tax_bp + 5000) / 10000)
  }
  return { used, included, expected }
}

/** The bill a company sees, and the operator's billing controls. Stripe is the only thing that charges; we never hold money. */
export function billingRoutes(root: FastifyInstance, db: Db, o: { origin: string; pay: Payments | null; mail: Mailer; reload(tenantId: string): void }) {
  const back = o.origin + '/app.html#/billing'
  const stripeSays = (reply: FastifyReply, e: unknown) => { console.error('billing to Stripe:', (e as Error).message); return reply.code(502).send({ code: 'stripe', message: 'Stripe did not take it. Try again in a minute.' }) }
  const tell = (to: string | null | undefined, subject: string, text: string) => to ? o.mail.send(to, subject, text).catch(e => console.error('billing mail:', e.message)) : undefined

  // The company: admins see the bill and the card; only the owner changes the plan or leaves.
  root.register(async app => {
    app.addHook('preHandler', async (req, reply) => { if (req.user?.role !== 'admin') return reply.code(403).send({ code: 'role', message: 'Only admins can see billing.' }) })
    const owner = async (u: Person) => !!(await db.tenant(u.tenantId, q => q('select owner from users where id = $1', [u.id])))[0]?.owner
    const notOwner = { code: 'role', message: 'Only the owner of the company can change the plan.' }

    app.get('/api/billing', async req => db.tenant(req.user!.tenantId, async q => {
      const b = await mine(q), p = b.plan, { used, included, expected } = await expectedBill(q, b), me = (await q('select owner from users where id = $1', [req.user!.id]))[0]?.owner === true
      return {
        plan: p && { id: p.id, name: p.name, seatCents: p.seat_cents, minutesPerSeat: p.minutes_per_seat, overageCentsPerMin: Number(p.overage_cents_per_min), numberCents: p.number_cents, numbersIncluded: p.numbers_included, aiCentsPerMin: p.ai_cents_per_min === null ? null : Number(p.ai_cents_per_min), trialDays: p.trial_days },
        state: b.state, periodStart: b.period_start, periodEnd: b.period_end, people: b.people, seatCents: p?.seat_cents ?? 0, minutes: { used: used.talk, included }, expectedCents: expected,
        newUntil: b.new_until, failedAt: b.failed_at, hasCard: b.live, owner: me, nextPlan: b.next_plan, trialDays: b.trial_days ?? 0,
      }
    }))
    app.post('/api/billing/portal', async (req, reply) => {
      if (!o.pay) return reply.code(503).send(off)
      const b = await db.tenant(req.user!.tenantId, mine); if (!b.customer) return reply.code(409).send({ code: 'card', message: 'There is no card yet. Add a card first.' })
      try { return { url: await o.pay.portal(b.customer, back, await o.pay.portalConfiguration()) } } catch (e) { return stripeSays(reply, e) }
    })
    // For a company the operator put on a plan. The webhook connects the subscription by this reference.
    app.post('/api/billing/card', async (req, reply) => {
      if (!o.pay) return reply.code(503).send(off)
      const u = req.user!, b = await db.tenant(u.tenantId, mine)
      if (!b.plan) return reply.code(409).send({ code: 'plan', message: 'Your company is not on a plan, so there is nothing to pay.' })
      if (b.live) return reply.code(409).send({ code: 'card', message: 'Your company already has a card. Change it in Card and invoices.' })
      try {
        return { url: await o.pay.checkout({ customerEmail: b.owner_email ?? u.email, ...(b.customer ? { customer: b.customer } : {}), plan: b.plan, seats: b.people, numbers: b.numbers, trialDays: b.trial_days ?? 0, ref: 'tenant:' + u.tenantId, successUrl: back, cancelUrl: back }) }
      } catch (e) { return stripeSays(reply, e) }
    })
    // Another public plan, from the next billing month.
    app.post<{ Body: { planId: string } }>('/api/billing/plan', { schema: { body: body({ planId: uuid }) } }, async (req, reply) => {
      const u = req.user!; if (!(await owner(u))) return reply.code(403).send(notOwner)
      if (!o.pay) return reply.code(503).send(off)
      const b = await db.tenant(u.tenantId, mine); if (!b.plan) return reply.code(409).send({ code: 'plan', message: 'Your company is not on a plan. Ask your phone service provider.' })
      const p = (await db.system('select billing_plan_for_sale($1) p', [req.body.planId]))[0].p as PlanRow | null; if (!p) return reply.code(400).send({ code: 'plan', message: 'This plan is not available. Choose another one.' })
      if (b.live) try { await o.pay.moveToPrices(b.subscription!, p) } catch (e) { return stripeSays(reply, e) }
      await db.tenant(u.tenantId, q => q('select billing_set_plan($1,$2,$3)', [u.id, p.id, b.live])); return { ok: true }
    })
    // Works until the end of the paid month.
    app.post('/api/billing/cancel', async (req, reply) => {
      const u = req.user!; if (!(await owner(u))) return reply.code(403).send({ ...notOwner, message: 'Only the owner of the company can cancel the subscription.' })
      if (!o.pay) return reply.code(503).send(off)
      const b = await db.tenant(u.tenantId, mine); if (!b.live) return reply.code(409).send({ code: 'card', message: 'There is no subscription to cancel.' })
      try { await o.pay.cancelAtEnd(b.subscription!) } catch (e) { return stripeSays(reply, e) }
      await db.tenant(u.tenantId, q => q("insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,'subscription_cancelled','{}')", [u.tenantId, u.id])); return { ok: true, until: b.period_end }
    })
  })

  // The operator. Discounts and refunds carry an id from the page, so a second click or a retry does nothing twice.
  root.register(async app => {
    app.addHook('preHandler', operatorIs('owner', 'billing'))
    const me = (r: { user?: Person }) => r.user!.id
    const company = async (by: string, id: string) => (await db.system('select * from desk_billing($1,$2)', [by, id]))[0] as { plan_id: string | null; name: string; subscription: string | null; live: boolean; owner_email: string | null } | undefined
    // Money of the whole platform for a period (default: this month, UTC). Cents are as Stripe has them; costs are our estimate from minutes and AI use, in dollars.
    const date = { type: 'string', pattern: '^20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$' }
    app.get<{ Querystring: { from?: string; to?: string } }>('/api/owner/money', { schema: { querystring: { type: 'object', properties: { from: date, to: date } } } }, async (req, reply) => {
      const now = new Date(), day = (d: Date) => d.toISOString().slice(0, 10), from = req.query.from ?? day(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))), to = req.query.to ?? day(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)))
      if (!(from < to) || Date.parse(to) - Date.parse(from) > 366 * 864e5 || new Date(from + 'T00:00Z').toISOString().slice(0, 10) !== from || new Date(to + 'T00:00Z').toISOString().slice(0, 10) !== to) return reply.code(400).send({ code: 'request', message: 'Choose a period of up to one year.' })
      const m = (await db.system('select desk_money($1,$2,$3) m', [me(req), from, to]))[0].m as { paidCents: number; refundedCents: number; months: object[]; companies: any[]; invoices: object[] }
      // Paid and refunded for the period come from all invoices and refunds, deleted companies included; the list is per company that still exists.
      // What each subscribed company will be billed at the end of its month, by the same sum its own billing page shows.
      for (const c of m.companies) c.expectedCents = c.subscribed ? (await db.tenant(c.id, async q => expectedBill(q, await mine(q)))).expected : 0
      return { from, to, months: m.months, companies: m.companies, invoices: m.invoices, expectedCents: m.companies.reduce((n, c) => n + c.expectedCents, 0), paidCents: m.paidCents, refundedCents: m.refundedCents, netCents: m.paidCents - m.refundedCents, owedCents: m.companies.reduce((n, c) => n + c.owedCents, 0) }
    })
    const missing = { code: 'request', message: 'Company not found.' }, noPlan = { code: 'plan', message: 'This company is not on a plan.' }, shut = { code: 'closed', message: 'This company is closed. Reopen it first.' }
    // Before Stripe is asked anything; the database refuses too.
    const closed = async (by: string, id: string) => !!(await db.system('select 1 from desk_closed($1) where id = $2', [by, id])).length

    app.post<{ Params: { id: string }; Body: { planId: string | null } }>('/api/owner/companies/:id/plan', { schema: { params: idParams, body: body({ planId: { type: ['string', 'null'], format: 'uuid' } }) } }, async (req, reply) => {
      const by = me(req), id = req.params.id, c = await company(by, id); if (!c) return reply.code(404).send(missing)
      if (req.body.planId === null) {
        // Back to free at once, without a refund. The plan goes first: Stripe's event of the end may come before desk_drop_plan, and a free company is never billed.
        // When Stripe says no, the plan comes back so the operator sees it and can try again; if Stripe cancelled after all, its event makes the company free.
        if (c.live && !o.pay) return reply.code(503).send(off)
        const was = (await db.system('select * from desk_plan_off($1,$2)', [by, id]))[0]
        if (c.live) try { await o.pay!.cancelNow(c.subscription!, DROP_TO_FREE) } catch (e) {
          await db.system('select desk_plan_back($1,$2,$3,$4,$5)', [by, id, c.subscription, was.plan_id, was.pending_plan_id]); return stripeSays(reply, e)
        }
        await db.system('select desk_drop_plan($1,$2)', [by, id]); o.reload(id); return { ok: true }
      }
      if (await closed(by, id)) return reply.code(409).send(shut)
      const p = (await db.system('select * from desk_plans($1)', [by])).find(x => x.id === req.body.planId && !x.archived_at) as PlanRow | undefined
      if (!p) return reply.code(400).send({ code: 'plan', message: 'This plan does not exist or is archived.' })
      if (!p.stripe_seat_price || !p.stripe_number_price) return reply.code(409).send({ code: 'stripe', message: 'This plan is not in Stripe yet. Save it again first.' })
      // A subscription moves to the new prices from its next month; without one the company pays from the day it adds a card.
      if (c.live) { if (!o.pay) return reply.code(503).send(off); try { await o.pay.moveToPrices(c.subscription!, p) } catch (e) { return stripeSays(reply, e) } }
      await db.system('select desk_set_plan($1,$2,$3,$4)', [by, id, p.id, c.live])
      const prices = `${dollars(p.seat_cents)} per person a month with ${p.minutes_per_seat} minutes each, and ${dollars(p.number_cents)} per phone number a month${p.numbers_included ? ` beyond the ${p.numbers_included} included` : ''}.`
      if (c.live) await tell(c.owner_email, 'Your Switchyard plan changes', `${c.name} moves to the ${p.name} plan from your next billing month: ${prices}\n\nNothing changes before then.`)
      else await tell(c.owner_email, 'Add a card to your Switchyard company', `${c.name} is now on the ${p.name} plan: ${prices}${p.trial_days ? `\n\nThe first ${p.trial_days} days are free.` : ''}\n\nAdd a card here:\n\n${back}\n\nUntil you add a card, everything works as before and nothing is charged.`)
      return { ok: true }
    })
    // The trial ends that many days from now. Without a subscription yet, Checkout gives it when the card is added.
    app.post<{ Params: { id: string }; Body: { days: number } }>('/api/owner/companies/:id/trial', { schema: { params: idParams, body: body({ days: { type: 'integer', minimum: 1, maximum: 365 } }) } }, async (req, reply) => {
      const by = me(req), id = req.params.id, c = await company(by, id); if (!c) return reply.code(404).send(missing); if (!c.plan_id) return reply.code(409).send(noPlan); if (await closed(by, id)) return reply.code(409).send(shut)
      if (c.live) { if (!o.pay) return reply.code(503).send(off); try { await o.pay.trialUntil(c.subscription!, new Date(Date.now() + req.body.days * 86400_000)) } catch (e) { return stripeSays(reply, e) } }
      await db.system('select desk_trial($1,$2,$3,$4)', [by, id, req.body.days, !c.live]); return { ok: true }
    })
    app.post<{ Params: { id: string } }>('/api/owner/companies/:id/graduate', { schema: { params: idParams } }, async (req, reply) => {
      if (!(await db.system('select desk_graduate($1,$2) ok', [me(req), req.params.id]))[0].ok) return reply.code(404).send(missing); o.reload(req.params.id); return { ok: true }
    })

    /** Takes the request; `run` talks to Stripe. A request done before answers ok again without repeating it.
     * Only a certain refusal forgets the request. When the answer is lost it may have gone through: the request stays taken and can be sent again,
     * with the same Stripe key, after 5 minutes. */
    async function once(by: string, id: string, key: string, kind: 'refund' | 'discount', detail: object, reply: FastifyReply, run: (r: { invoice: string | null; subscription: string | null }) => Promise<string | null>) {
      if (!o.pay) return reply.code(503).send(off)
      const r = (await db.system('select * from desk_request_take($1,$2,$3,$4,$5)', [by, id, key, kind, JSON.stringify(detail)]))[0] as { outcome: string; invoice: string | null; subscription: string | null }
      switch (r.outcome) {
        case 'missing': return reply.code(404).send(missing)
        case 'conflict': return reply.code(409).send({ code: 'request', message: 'This request was already used for something else. Reload the page.' })
        case 'busy': return reply.code(409).send({ code: 'busy', message: 'This is being done already. Wait a moment.' })
        case 'nosub': return reply.code(409).send({ code: 'card', message: 'This company has no subscription to discount.' })
        case 'unpaid': return reply.code(409).send({ code: 'unpaid', message: 'This company has not paid anything yet.' })
        case 'over': return reply.code(400).send({ code: 'over', message: 'That is more than is left of the last payment.' })
        case 'done': return { ok: true }
      }
      let refused: string | null
      try { refused = await run(r) } catch (e) {
        if (refusedByStripe(e)) { await db.system('select desk_request_drop($1,$2)', [by, key]); return stripeSays(reply, e) }
        console.error('billing to Stripe, answer lost:', (e as Error).message); return reply.code(502).send({ code: 'stripe-unsure', message: 'Stripe did not answer, so it may have gone through. Check in Stripe, or send the same request again in 5 minutes: it will not be done twice.' })
      }
      if (refused) { await db.system('select desk_request_drop($1,$2)', [by, key]); return reply.code(409).send({ code: 'request', message: refused }) }
      await db.system('select desk_request_done($1,$2)', [by, key]); return { ok: true }
    }
    app.post<{ Params: { id: string }; Body: { percent: number; months: number; requestId: string } }>('/api/owner/companies/:id/discount', { schema: { params: idParams, body: body({ percent: { type: 'integer', minimum: 1, maximum: 100 }, months: { type: 'integer', minimum: 1, maximum: 36 }, requestId: uuid }) } }, async (req, reply) => {
      const b = req.body; return once(me(req), req.params.id, b.requestId, 'discount', { percent: b.percent, months: b.months }, reply, async r => { await o.pay!.coupon(r.subscription!, b.percent, b.months, b.requestId); return null })
    })
    // Goes back to the card of the last paid invoice.
    app.post<{ Params: { id: string }; Body: { cents: number; requestId: string } }>('/api/owner/companies/:id/refund', { schema: { params: idParams, body: body({ cents: { type: 'integer', minimum: 1, maximum: 10_000_000 }, requestId: uuid }) } }, async (req, reply) => {
      const b = req.body; return once(me(req), req.params.id, b.requestId, 'refund', { cents: b.cents }, reply, async r => {
        const charge = await o.pay!.paymentOf(r.invoice!); if (!charge) return 'The last invoice was not paid by card, so there is nothing to refund.'
        await o.pay!.refund(charge, b.cents, 'refund:' + b.requestId); return null
      })
    })
  })
}
