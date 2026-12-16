import type { FastifyInstance } from 'fastify'
import type { Person } from '../crm.ts'
import type { Db, Row } from '../db.ts'
import type { Mailer } from '../mail.ts'
import { operatorIs } from '../owner.ts'
import type { Payments, PlanRow } from './payments.ts'

const int = (minimum: number, maximum: number) => ({ type: 'integer', minimum, maximum }), num = (maximum: number) => ({ type: 'number', minimum: 0, maximum }), orNull = (maximum: number) => ({ type: ['number', 'null'], minimum: 0, maximum })
/** What the operator edits, by its name in the API and in the database. */
const FIELDS = {
  name: ['name', { type: 'string', minLength: 1, maxLength: 80, pattern: '\\S' }], public: ['public', { type: 'boolean' }], seatCents: ['seat_cents', int(0, 1_000_000)], minutesPerSeat: ['minutes_per_seat', int(0, 1_000_000)],
  overageCentsPerMin: ['overage_cents_per_min', num(10_000)], numberCents: ['number_cents', int(0, 1_000_000)], numbersIncluded: ['numbers_included', int(0, 1000)], aiCentsPerMin: ['ai_cents_per_min', orNull(10_000)], smsCents: ['sms_cents', orNull(10_000)],
  trialDays: ['trial_days', int(0, 365)], taxPercent: ['tax_percent', num(100)], newDays: ['new_days', int(0, 365)], newCalls: ['new_calls', int(1, 500)], newSpend: ['new_spend', num(100_000)], newPeople: ['new_people', int(1, 10_000)], newNumbers: ['new_numbers', int(0, 1000)],
} as const
type Field = keyof typeof FIELDS
const DEFAULTS = { numbersIncluded: 0, aiCentsPerMin: null, smsCents: null, trialDays: 0, taxPercent: 0, newDays: 14, newCalls: 2, newSpend: 5, newPeople: 3, newNumbers: 1 }
const properties = Object.fromEntries(Object.entries(FIELDS).map(([k, [, s]]) => [k, s]))
const create = { type: 'object', additionalProperties: false, required: ['name', 'public', 'seatCents', 'minutesPerSeat', 'overageCentsPerMin', 'numberCents'], properties }, change = { type: 'object', additionalProperties: false, minProperties: 1, properties }
const idParams = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } }
const NUMERIC = ['overage_cents_per_min', 'ai_cents_per_min', 'sms_cents', 'tax_percent', 'new_spend'] as const
/** What the minutes of a month are billed on. Subscribers keep the old ones until their month ends. */
const TERMS = ['minutes_per_seat', 'overage_cents_per_min', 'ai_cents_per_min', 'tax_percent'] as const

const plan = (r: Row) => { const p = { ...r } as PlanRow; for (const k of NUMERIC) if (p[k] !== null) (p as any)[k] = Number(p[k]); return p }
const toDb = (b: Partial<Record<Field, unknown>>) => Object.fromEntries(Object.entries(b).map(([k, v]) => [FIELDS[k as Field][0], v]))
const view = (p: PlanRow) => ({ id: p.id, ...Object.fromEntries(Object.entries(FIELDS).map(([k, [c]]) => [k, p[c]])), inStripe: !!(p.stripe_seat_price && p.stripe_number_price), archivedAt: p.archived_at })
const dollars = (cents: number) => '$' + (cents / 100).toFixed(2)
const day = (d: Date) => d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
const cents = (c: number) => c >= 100 ? dollars(c) : `${c}¢`
function termsText(p: PlanRow) {
  const extra = p.numbers_included ? ` beyond the ${p.numbers_included} included` : ''
  return `${dollars(p.seat_cents)} per person a month with ${p.minutes_per_seat} minutes each, then ${cents(p.overage_cents_per_min)} a minute. ${dollars(p.number_cents)} per phone number a month${extra}.` +
    (p.ai_cents_per_min === null ? '' : ` AI: ${cents(p.ai_cents_per_min)} a minute.`) + (p.tax_percent ? ` Taxes and fees: ${p.tax_percent}%.` : '')
}

/** Plans on the operator's desk. Our plan is the source; Stripe gets a product and new prices on every save that changes an amount. */
export function planRoutes(root: FastifyInstance, db: Db, pay: Payments | null, mail: Mailer) {
  root.register(async app => {
    app.addHook('preHandler', operatorIs('owner', 'billing'))
    app.addHook('preHandler', async (_req, reply) => { if (!pay) return reply.code(503).send({ code: 'billing-off', message: 'Payments are not set up on this server.' }) })
    const me = (r: { user?: Person }) => r.user!.id, all = async (by: string) => (await db.system('select * from desk_plans($1)', [by])).map(plan)
    const put = async (by: string, id: string | null, row: object) => { const [r] = await db.system('select * from desk_save_plan($1,$2,$3)', [by, id, JSON.stringify(row)]); return r ? plan(r) : null }
    /** A plan Stripe refused stays saved without new prices; saving it again tries again. */
    async function sync(by: string, p: PlanRow): Promise<PlanRow | Error> {
      try { const ids = await pay!.syncPlan(p); await db.system('select desk_plan_stripe($1,$2,$3,$4,$5)', [by, p.id, ids.product, ids.seatPrice, ids.numberPrice]); return { ...p, stripe_product: ids.product, stripe_seat_price: ids.seatPrice, stripe_number_price: ids.numberPrice } } catch (e) { console.error('plan to Stripe:', (e as Error).message); return e as Error }
    }
    /** The plan comes back too, so the retry edits it instead of making another one. */
    const stripeSays = (e: Error, p: PlanRow) => ({ code: 'stripe', message: `Saved, but Stripe did not take it: ${e.message} Save again to retry.`, plan: view(p) })
    app.get('/api/owner/plans', async req => (await all(me(req))).map(view))
    app.post<{ Body: Partial<Record<Field, unknown>> }>('/api/owner/plans', { schema: { body: create } }, async (req, reply) => {
      const saved = (await put(me(req), null, toDb({ ...DEFAULTS, ...req.body })))!, p = await sync(me(req), saved); return p instanceof Error ? reply.code(502).send(stripeSays(p, saved)) : view(p)
    })
    app.patch<{ Params: { id: string }; Body: Partial<Record<Field, unknown>> }>('/api/owner/plans/:id', { schema: { params: idParams, body: change } }, async (req, reply) => {
      const by = me(req), was = (await all(by)).find(p => p.id === req.params.id && !p.archived_at)
      if (!was) return reply.code(404).send({ code: 'request', message: 'Plan not found.' })
      const saved = await put(by, was.id, { ...was, ...toDb(req.body) }); if (!saved) return reply.code(404).send({ code: 'request', message: 'Plan not found.' })
      const now = await sync(by, saved); if (now instanceof Error) return reply.code(502).send(stripeSays(now, saved))
      // New prices and terms reach subscribers from their next billing month, and the owner hears of it first. A subscriber Stripe refused is moved on the next save.
      const failed: string[] = [], terms = TERMS.some(k => was[k] !== now[k])
      if (now.stripe_seat_price && now.stripe_number_price) for (const t of await db.system('select * from desk_plan_tenants($1,$2)', [by, now.id])) {
        const seat = t.seat_price ?? was.stripe_seat_price, number = t.number_price ?? was.stripe_number_price, priced = seat !== now.stripe_seat_price || number !== now.stripe_number_price
        if (!priced && !terms) continue
        if (priced) try { await pay!.moveToPrices(t.subscription, now); await db.system('select desk_tenant_prices($1,$2,$3,$4)', [by, t.id, now.stripe_seat_price, now.stripe_number_price]) } catch (e) {
          console.error('plan price for', t.id, (e as Error).message); failed.push(t.id)
          if (!t.seat_price) await db.system('select desk_tenant_prices($1,$2,$3,$4)', [by, t.id, seat, number]) // remember the old prices, so the next save still sees a difference
          if (!terms) continue
        }
        if (!t.email) continue
        const when = t.period_end ? day(new Date(t.period_end)) : null, what = priced && !failed.includes(t.id) ? 'price' : 'terms', verb = what === 'price' ? 'changes' : 'change'
        await mail.send(t.email, when ? `Your ${what} ${verb} on ${when}` : `Your ${what} ${verb} next month`, `The ${what} of your ${now.name} plan ${verb} ${when ? `on ${when}, when your next billing month starts` : 'when your next billing month starts'}.\n\nFrom then on: ${termsText(now)}\n\nNothing changes before then.`).catch(e => console.error('plan price mail:', e.message))
      }
      return { ...view(now), notMoved: failed }
    })
    app.post<{ Params: { id: string } }>('/api/owner/plans/:id/archive', { schema: { params: idParams } }, async (req, reply) => {
      if (!(await db.system('select desk_archive_plan($1,$2) ok', [me(req), req.params.id]))[0].ok) return reply.code(404).send({ code: 'request', message: 'Plan not found.' }); return { ok: true }
    })
  })
}
