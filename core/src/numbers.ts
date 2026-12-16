import type { FastifyInstance, FastifyReply } from 'fastify'
import { requireCapacity } from './billing/caps.ts'
import { CarrierRefused, type Available, type Carrier } from './carrier.ts'
import type { Person } from './crm.ts'
import type { Db, Query } from './db.ts'
import { operatorIs } from './owner.ts'

/** Searches per company an hour: each one is a few requests to the carrier. */
export const SEARCHES_PER_HOUR = 30
/** Purchases per company in 24 hours, by admins and staff together, counting those whose outcome is unknown. */
export const BUYS_PER_DAY = 5
/** A number can be bought only for a while after a search for that company showed it. */
const OFFER_MS = 30 * 60_000
class Answer extends Error { status: number; code: string; constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code } }
const uuid = { type: 'string', format: 'uuid' }, e164 = { type: 'string', pattern: '^\\+1[2-9][0-9]{9}$' }
const area = { type: 'object', additionalProperties: false, required: ['areaCode'], properties: { areaCode: { type: 'string', pattern: '^[2-9][0-9]{2}$' } } }
/** Toll-free, premium and service codes are not local numbers; 555 is not a real exchange. */
const badArea = (a: string) => /^(8(00|33|44|55|66|77|88)|900|[2-9]11)$/.test(a), badExchange = (x: string) => /^([2-9]11|555)$/.test(x)
export const localNumber = (n: string) => /^\+1[2-9][0-9]{9}$/.test(n) && !badArea(n.slice(2, 5)) && !badExchange(n.slice(5, 8))
const COUNTED = ['number_bought', 'number_purchase_unknown', 'number_paid_not_added']

/** Buying a new number at the carrier: company admins when the operator lets them add numbers and they have a plan, and the operator (owner, support) for any open company. */
export function numberShopRoutes(root: FastifyInstance, db: Db, carrier: Carrier | null, reload: (tenantId: string) => void) {
  const searches = new Map<string, number[]>(), offered = new Map<string, Map<string, number>>(), busy = new Set<string>()
  const answer = (reply: FastifyReply) => (e: unknown) => { if (e instanceof Answer) return reply.code(e.status).send({ code: e.code, message: e.message }); throw e }
  const need = () => { if (!carrier) throw new Answer(503, 'carrier-off', 'Buying numbers is not set up on this server.'); return carrier }
  /** What one more number costs a month: nothing while the plan's included numbers are not used up; null without a plan. */
  const price = async (q: Query) => {
    const p = (await q('select plan from billing_mine()'))[0]?.plan as { number_cents: number; numbers_included: number } | null, active = (await q('select count(*)::int n from numbers where active'))[0].n as number
    return { monthlyCents: p ? (active < p.numbers_included ? 0 : p.number_cents) : null, included: p?.numbers_included ?? 0, active, numberCents: p?.number_cents ?? null }
  }
  const search = async (tenant: string, areaCode: string, allowed: (q: Query) => Promise<void>) => {
    const c = need(); if (badArea(areaCode)) throw new Answer(400, 'request', 'This is not a local area code. Enter the area code of a city.')
    const info = await db.tenant(tenant, async q => { await allowed(q); return price(q) })
    // Read and counted with no wait in between, so searches at the same moment cannot pass the limit together.
    const now = Date.now(), recent = (searches.get(tenant) ?? []).filter(t => t > now - 3600_000)
    if (recent.length >= SEARCHES_PER_HOUR) throw new Answer(429, 'too-many', 'Too many searches for this company. Try again in an hour.')
    recent.push(now); searches.set(tenant, recent)
    // Never a number that costs us more than the company pays for it: a one-time charge, or a monthly one above the plan's number price. Without a plan there is no price to compare,
    // so only the one-time charge counts; the operator buys those for companies billed outside plans. The prices themselves are not shown: they are our costs.
    const { numberCents, ...priced } = info, cheap = (n: Available) => n.nrc <= 0 && (numberCents === null || n.mrc * 100 <= numberCents + 1e-6)
    const numbers = (await c.searchNumbers({ areaCode, limit: 20 }).catch(e => { console.error('number search:', e.message); throw new Answer(502, 'carrier', 'The carrier did not answer. Try again in a minute.') }))
      .filter(n => localNumber(n.e164) && cheap(n)).map(n => ({ e164: n.e164, city: n.city, state: n.state }))
    const shown = offered.get(tenant) ?? new Map<string, number>(); for (const [k, until] of shown) if (until < now) shown.delete(k)
    for (const n of numbers) shown.set(n.e164, now + OFFER_MS); offered.set(tenant, shown)
    return { ...priced, numbers }
  }
  /** The company's log gets a fixed text; the carrier's own words go only to the operator's journal and the server log. */
  const loud = async (tenant: string, action: string, detail: { number: string; error: string } & Record<string, string>) => {
    console.error(`NUMBER PURCHASE NEEDS THE OPERATOR: ${action} ${tenant} ${JSON.stringify(detail)}`)
    const { error, ...plain } = detail, note = action === 'number_paid_not_added' ? 'Bought at the carrier but not added. The operator will add it.' : 'The carrier did not answer clearly. The operator will check it.'
    await db.tenant(tenant, q => q('insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,$3,$4)', [tenant, plain.user ?? null, action, JSON.stringify({ ...plain, note })])).catch(e => console.error('number purchase log:', e.message))
    await db.system('select carrier_journal($1,$2,$3)', [tenant, action, JSON.stringify(detail)]).catch(e => console.error('number purchase journal:', e.message))
  }
  /** Checks first, then the carrier, then our side. Once the carrier has sold it, nothing here refuses any more: the number is paid for. */
  const buy = async (tenant: string, number: string, o: { allowed: (q: Query) => Promise<void>; add: () => Promise<void>; who: Record<string, string> }) => {
    const c = need()
    if (!localNumber(number)) throw new Answer(400, 'request', 'This number cannot be bought here.')
    if (busy.has(tenant)) throw new Answer(409, 'busy', 'Another number is being bought for this company. Try again in a moment.')
    busy.add(tenant)
    try {
      await db.tenant(tenant, async q => {
        await o.allowed(q)
        if ((offered.get(tenant)?.get(number) ?? 0) < Date.now()) throw new Answer(409, 'not-offered', 'Search again and choose a number from the list.')
        if ((await q('select number_taken($1) t', [number]))[0].t) throw new Answer(409, 'taken', 'This number is not available. Choose another.')
        if ((await q("select action from audit_log where action in ('number_purchase_unknown', 'number_purchase_checked') and detail->>'number' = $1 order by id desc limit 1", [number]))[0]?.action === 'number_purchase_unknown') throw new Answer(409, 'checking', 'This number is being checked with the carrier. It can be bought again once the operator has looked at it.')
        if ((await q("select count(*)::int n from audit_log where at > now() - interval '24 hours' and action = any($1)", [COUNTED]))[0].n >= BUYS_PER_DAY) throw new Answer(429, 'daily-limit', `A company can get ${BUYS_PER_DAY} new numbers a day. Try again tomorrow.`)
        await requireCapacity(q, 'numbers')
      })
      try { await c.buyNumber(number) } catch (e) {
        if (e instanceof CarrierRefused) { console.error(`number purchase refused: ${tenant} ${number} ${e.message}`); throw new Answer(409, 'carrier-refused', 'The carrier did not sell this number. Choose another.') }
        await loud(tenant, 'number_purchase_unknown', { number, error: (e as Error).message, ...o.who })
        throw new Answer(502, 'carrier', 'The carrier did not answer clearly, so the number may have been bought. The operator will check it. Do not try again.')
      }
      try { await o.add() } catch (e) {
        await loud(tenant, 'number_paid_not_added', { number, error: (e as Error).message, ...o.who })
        throw new Answer(502, 'not-added', 'The number was bought but could not be added to your numbers. The operator has been told and will add it.')
      }
      offered.get(tenant)?.delete(number); reload(tenant); return { ok: true, e164: number }
    } finally { busy.delete(tenant) }
  }

  // Company admins, only while the operator lets the company add numbers and the company has a plan to bill them on.
  root.register(async app => {
    app.addHook('preHandler', async (req, reply: FastifyReply) => { if (req.user?.role !== 'admin') return reply.code(403).send({ code: 'role', message: 'Only admins can change company settings.' }) })
    const me = (r: { user?: Person }) => r.user!
    const allowed = async (q: Query) => {
      if (!(await q('select can_add_numbers c from tenants'))[0].c) throw new Answer(403, 'request', 'Numbers for this company are added by the system operator.')
      if (!(await q('select plan from billing_mine()'))[0]?.plan) throw new Answer(403, 'no-plan', 'Your company has no plan yet. Ask the service to add a number for you.')
    }
    app.get<{ Querystring: { areaCode: string } }>('/api/admin/numbers/available', { schema: { querystring: area } }, async (req, reply) => search(me(req).tenantId, req.query.areaCode, allowed).catch(answer(reply)))
    app.post<{ Body: { e164: string; deptId?: string | null } }>('/api/admin/numbers/buy', { schema: { body: { type: 'object', additionalProperties: false, required: ['e164'], properties: { e164, deptId: { anyOf: [uuid, { type: 'null' }] } } } } }, async (req, reply) => {
      const u = me(req), n = req.body.e164; let dept: string | null = null
      return buy(u.tenantId, n, {
        who: { user: u.id },
        allowed: async q => { await allowed(q); dept = req.body.deptId === undefined ? (await q('select id from departments order by name limit 1'))[0]?.id ?? null : req.body.deptId; if (dept && !(await q('select 1 from departments where id = $1', [dept])).length) throw new Answer(404, 'request', 'Department not found.') },
        // As the admin's own "Add number", and one entry in the company's audit log.
        add: () => db.tenant(u.tenantId, async q => { await q("insert into numbers (e164, tenant_id, carrier, department_id, local_pool) values ($1,$2,'bulkvs',$3,false)", [n, u.tenantId, dept]); await q('insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,$3,$4)', [u.tenantId, u.id, 'number_bought', JSON.stringify({ number: n, carrier: 'bulkvs' })]) }),
      }).catch(answer(reply))
    })
  })

  // The operator, for any open company. The database checks the role once more.
  root.register(async app => {
    app.addHook('preHandler', operatorIs('owner', 'support'))
    const params = { type: 'object', properties: { id: uuid } }, me = (r: { user?: Person }) => r.user!.id, one = { type: 'object', additionalProperties: false, required: ['e164'], properties: { e164 } }
    // desk_company checks that this is staff with the second step before any money is spent; the hook above checked the role. Outside the company's transaction.
    app.addHook('preHandler', async (req, reply: FastifyReply) => { if (!(await db.system('select 1 from desk_company($1, null)', [req.user!.id]).then(() => true, () => false))) return reply.code(403).send({ code: 'role', message: 'Only the operator of this service can do this.' }) })
    const allowed = () => async (q: Query) => { const t = (await q('select closed_at from tenants'))[0]; if (!t) throw new Answer(404, 'request', 'Company not found.'); if (t.closed_at) throw new Answer(409, 'request', 'This company is closed. Reopen it first.') }
    // Support sees no money: no price.
    app.get<{ Params: { id: string }; Querystring: { areaCode: string } }>('/api/owner/companies/:id/numbers/available', { schema: { params, querystring: area } }, async (req, reply) =>
      search(req.params.id, req.query.areaCode, allowed()).then(r => req.user!.operatorRole === 'owner' ? r : { ...r, monthlyCents: null }).catch(answer(reply)))
    app.post<{ Params: { id: string }; Body: { e164: string } }>('/api/owner/companies/:id/numbers/buy', { schema: { params, body: one } }, async (req, reply) => {
      const by = me(req), tenant = req.params.id, n = req.body.e164
      return buy(tenant, n, {
        who: { operator: by }, allowed: allowed(),
        // The operator's usual path: to the first department, in the journal, with the note that it was bought in the same transaction, so the daily count never misses it.
        add: () => db.tenant(tenant, async q => { await q('select desk_number($1,$2,$3,$4,$5)', [by, tenant, n, 'bulkvs', false]); await q('insert into audit_log (tenant_id, action, detail) values ($1,$2,$3)', [tenant, 'number_bought', JSON.stringify({ number: n, carrier: 'bulkvs', by: 'service operator', operator: by })]) }),
      }).catch(answer(reply))
    })
    // After a purchase with no clear answer: the operator has looked at the carrier, so the number may be bought again.
    app.post<{ Params: { id: string }; Body: { e164: string } }>('/api/owner/companies/:id/numbers/checked', { schema: { params, body: one } }, async (req, reply) => db.tenant(req.params.id, async q => {
      await allowed()(q); await q('insert into audit_log (tenant_id, action, detail) values ($1,$2,$3)', [req.params.id, 'number_purchase_checked', JSON.stringify({ number: req.body.e164, by: 'service operator', operator: me(req) })]); return { ok: true }
    }).catch(answer(reply)))
  })
}
