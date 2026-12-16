import { readFileSync } from 'node:fs'
import type { Carrier } from './carrier.ts'
import { releaseNumbers } from './carrierWork.ts'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { hashPassword, sha256, token } from './auth.ts'
import { requireCapacity } from './billing/caps.ts'
import type { Person } from './crm.ts'
import { readAdmin } from './admin.ts'
import type { Db, Row } from './db.ts'
import type { Mailer } from './mail.ts'
import { inviteMail, sendLater } from './notices.ts'
import { E911_NOTICE } from './e911.ts'
import { REQUIRED } from './terms.ts'
import { destination, normalize } from './rules.ts'

const uuid = { type: 'string', format: 'uuid' }, idParams = { type: 'object', properties: { id: uuid } }, bool = { type: 'boolean' }, HOURS = 72
const str = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength, pattern: '\\S' }), body = (properties: object) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties })
const VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version
/** Where a company stands on 911: the notice accepted (null when not, or an older text) and people with no address. */
const e911Of = (r?: Row) => ({ acceptedAt: r?.ack_at && r.ack_version === E911_NOTICE.version ? r.ack_at : null, version: r?.ack_version ?? null, missing: r?.missing ?? 0 })
/** Per kind of text: the version in force and who accepted which. Empty when nothing is published. */
const termsOf = (rows: Row[]) => rows.map(r => ({ kind: r.kind, current: r.current_version, accepted: r.accepted_version, at: r.at, by: r.by_name, ip: r.ip }))
const no = (message: string, statusCode = 409) => Object.assign(new Error(message), { statusCode })
/** Amounts of money in an audit entry (refunds, discounts, disputes, a day's spend), as the operator journal hides them from support. */
const withoutMoney = (d: Record<string, unknown> | null) => { if (!d) return d; const { cents, percent, spentToday, ...rest } = d; return rest }

/** For every /api/owner/* route. The database checks the right once more. */
export async function operatorOnly(req: FastifyRequest, reply: FastifyReply) { if (!req.user?.operator) return reply.code(403).send({ code: 'role', message: 'Only the operator of this service can do this.' }) }
export type OperatorRole = 'owner' | 'support' | 'billing'
export const OPERATOR_ROLES: OperatorRole[] = ['owner', 'support', 'billing']
/** Staff of the service with one of these roles. Owner: everything. Support: companies, journal, server, SIP capture. Billing: plans and money. The database checks the role once more. */
export const operatorIs = (...roles: OperatorRole[]) => async (req: FastifyRequest, reply: FastifyReply) => {
  if (!req.user?.operator) return operatorOnly(req, reply)
  if (!roles.includes(req.user.operatorRole as OperatorRole)) return reply.code(403).send({ code: 'role', message: 'Your role on this service does not allow this.' })
}

/** The desk of whoever runs this service: companies, their ceilings and numbers. It shows figures only. The database checks the right once more. */
export function ownerRoutes(root: FastifyInstance, db: Db, mail: Mailer, origin: string, hooks: { paused(tenantId: string): void; reload(tenantId: string): void; system(): Promise<{ name: string; ok: boolean; text: string }[]>; live(): number; /** Null when BulkVS is not set up: numbers are given back by hand. */ carrier?: Carrier | null }) {
  root.register(async app => {
    app.addHook('preHandler', operatorOnly)
    const companies = { preHandler: operatorIs('owner', 'support') }
    const sent = (what: string, to: { email: string; name: string }, company: string, t: string) => sendLater(what, () => inviteMail(mail, origin, to, company, t, HOURS))
    const me = (r: { user?: Person }) => r.user!.id, link = () => { const t = token(); return { t, hash: sha256(t), until: new Date(Date.now() + HOURS * 3600_000) } }
    /** The database refuses a lower role acting against staff of the service. */
    const reach = (e: { code?: string }): never => { if (e.code === '55000') throw no('This company is closed. Reopen it instead.'); if (e.code === '42501') throw no('Only an owner of this service can do this to a company or person on its staff.', 403); throw e }
    const taken = (e: { code?: string; constraint?: string }): never => { if (e.code === '23505') throw no(e.constraint === 'numbers_pkey' ? 'This number already belongs to a company.' : 'This email is already in use.'); if (e.code === '23503') throw no('Company not found.', 404); throw e }
    app.get('/api/owner/companies', async req => { const see = req.user!.operatorRole !== 'billing', e = new Map(see ? (await db.system('select * from desk_e911($1)', [me(req)])).map(r => [r.tenant_id, r]) : []), closed = new Map((await db.system('select * from desk_closed($1)', [me(req)])).map(r => [r.id, r])); return (await db.system('select * from desk_companies($1)', [me(req)])).map(c => ({ closedAt: closed.get(c.id)?.closed_at ?? null, deleteAfter: closed.get(c.id)?.delete_after ?? null, e911: see ? e911Of(e.get(c.id)) : null, id: c.id, name: c.name, since: c.created_at, pausedAt: c.suspended_at, people: c.people, numbers: c.numbers, maxCalls: c.calls_ceiling, maxSpend: c.spend_ceiling, maxAi: c.ai_ceiling, ownNumbers: c.can_add_numbers, live: c.live, calls: c.calls, minutes: c.minutes, spent: c.spent, spentToday: c.spent_today, ai: c.ai, lastCall: c.last_call, mine: c.id === req.user!.tenantId, planId: c.plan_id, plan: c.plan, billingState: c.billing_state, failedAt: c.failed_at, newUntil: c.new_until })) })
    // The health of the whole server, for whoever looks after it.
    app.get('/api/owner/system', companies, async () => ({ checks: await hooks.system(), server: { version: VERSION, node: process.version, startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(), liveCalls: hooks.live(), memoryMb: Math.round(process.memoryUsage().rss / 1048576) } }))
    app.get('/api/owner/journal', async req => db.system('select * from desk_journal($1)', [me(req)]))
    app.get<{ Params: { id: string } }>('/api/owner/companies/:id', { schema: { params: idParams } }, async req => { const c = (await db.system('select * from desk_company($1,$2)', [me(req), req.params.id]))[0]; return c && { ...c, e911: req.user!.operatorRole === 'billing' ? null : e911Of((await db.system('select * from desk_e911($1,$2)', [me(req), req.params.id]))[0]), terms: req.user!.operatorRole === 'billing' ? null : termsOf(await db.system('select * from desk_terms($1,$2)', [me(req), req.params.id])) } })
    // Texts the company owners accept. Owners publish a new version; support reads. A published version is never changed.
    app.get('/api/owner/documents', companies, async req => (await db.system('select * from desk_documents($1)', [me(req)])).map(d => ({ id: d.id, kind: d.kind, version: d.version, title: d.title, publishedAt: d.published_at, by: d.published_by })))
    app.post<{ Body: { kind: string; title: string; text: string } }>('/api/owner/documents', { preHandler: operatorIs('owner'), schema: { body: body({ kind: { enum: REQUIRED }, title: { type: 'string', minLength: 1, maxLength: 120, pattern: '\\S' }, text: { type: 'string', minLength: 1, maxLength: 200000, pattern: '\\S' } }) } }, async req => ({ version: (await db.system('select desk_publish_document($1,$2,$3,$4) v', [me(req), req.body.kind, req.body.title.trim(), req.body.text]))[0].v }))
    // What the company's admin screens show, read-only, only while its owner has allowed support in. The database checks the role and the window, and writes the view to both journals.
    app.get<{ Params: { id: string } }>('/api/owner/companies/:id/support', { ...companies, schema: { params: idParams } }, async req => ({ until: (await db.system('select desk_support_until($1,$2) u', [me(req), req.params.id]))[0].u }))
    app.get<{ Params: { id: string } }>('/api/owner/companies/:id/settings', { ...companies, schema: { params: idParams } }, async req => {
      if (!(await db.system('select desk_settings_access($1,$2) ok', [me(req), req.params.id]))[0].ok) throw no('The company has not allowed support to look at its settings, the time is over, or the company is closed.', 403)
      const { dnc, blocked, ...d } = await db.tenant(req.params.id, readAdmin), money = req.user!.operatorRole === 'owner' // customers' numbers stay with the company; money only for an owner
      return { ...d, company: { ...d.company, spentToday: money ? d.company.spentToday : null }, audit: money ? d.audit : d.audit.map(a => ({ ...a, detail: withoutMoney(a.detail) })), dncCount: dnc.length, blockedCount: blocked.length }
    })
    app.post<{ Body: { name: string; admin: string; email: string } }>('/api/owner/companies', { ...companies, schema: { body: body({ name: str(80), admin: str(120), email: { type: 'string', maxLength: 200, pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' } }) } }, async req => {
      const b = req.body, l = link(), r = (await db.system('select desk_add_company($1,$2,$3,$4,$5,$6,$7) id', [me(req), b.name.trim(), b.admin.trim(), b.email.trim(), await hashPassword(token()), l.hash, l.until]).catch(taken))[0]; sent('invitation mail', { email: b.email.trim(), name: b.admin.trim() }, b.name.trim(), l.t); return { id: r.id, invite: l.t, hours: HOURS }
    })
    app.patch<{ Params: { id: string }; Body: { maxCalls: number; maxSpend: number; maxAi: number; ownNumbers: boolean } }>('/api/owner/companies/:id', { ...companies, schema: { params: idParams, body: body({ maxCalls: { type: 'integer', minimum: 1, maximum: 500 }, maxSpend: { type: 'number', minimum: 0, maximum: 100000 }, maxAi: { type: 'number', minimum: 0, maximum: 10000 }, ownNumbers: bool }) } }, async req => {
      const b = req.body; if (!(await db.system('select desk_limits($1,$2,$3,$4,$5,$6) ok', [me(req), req.params.id, b.maxCalls, b.maxSpend, b.maxAi, b.ownNumbers]))[0].ok) throw no('Company not found.', 404); hooks.reload(req.params.id); return { ok: true }
    })
    app.post<{ Params: { id: string }; Body: { paused: boolean } }>('/api/owner/companies/:id/pause', { ...companies, schema: { params: idParams, body: body({ paused: bool }) } }, async req => {
      if (req.params.id === req.user!.tenantId) throw no('This is your own company. You would lock yourself out.')
      if (!(await db.system('select desk_suspend($1,$2,$3) ok', [me(req), req.params.id, req.body.paused]).catch(reach))[0].ok) throw no('Company not found.', 404); if (req.body.paused) hooks.paused(req.params.id); return { ok: true }
    })
    app.post<{ Params: { id: string }; Body: { userId: string } }>('/api/owner/companies/:id/invite', { ...companies, schema: { params: idParams, body: body({ userId: uuid }) } }, async req => { const l = link(); if (!(await db.system('select desk_invite($1,$2,$3,$4,$5) ok', [me(req), req.params.id, req.body.userId, l.hash, l.until]).catch(reach))[0].ok) throw no('Admin not found.', 404)
      const admin = req.body.userId, tenant = req.params.id, by = me(req)
      sendLater('invitation mail', async () => {
        const who = ((await db.system('select * from desk_company($1,$2)', [by, tenant]))[0]?.admins as { id: string; name: string; email: string }[] | undefined)?.find(a => a.id === admin), name = (await db.tenant(tenant, q => q('select name from tenants')))[0]?.name
        if (who && name) await inviteMail(mail, origin, who, name, l.t, HOURS)
      })
      return { invite: l.t, hours: HOURS }
    })
    app.post<{ Params: { id: string }; Body: { number: string; carrier: string; pool: boolean } }>('/api/owner/companies/:id/numbers', { ...companies, schema: { params: idParams, body: body({ number: str(30), carrier: { enum: ['bulkvs', 'telnyx'] }, pool: bool }) } }, async req => {
      const n = normalize(req.body.number); if (!n || destination(n) !== 'ok') throw no('Enter a 10-digit US number.', 400); await db.tenant(req.params.id, q => requireCapacity(q, 'numbers')); await db.system('select desk_number($1,$2,$3,$4,$5)', [me(req), req.params.id, n, req.body.carrier, req.body.pool]).catch(taken); hooks.reload(req.params.id); return { ok: true }
    })
    app.delete<{ Params: { id: string; e164: string } }>('/api/owner/companies/:id/numbers/:e164', { ...companies, schema: { params: { type: 'object', properties: { id: uuid, e164: { type: 'string', pattern: '^\\+1[2-9][0-9]{9}$' } } } } }, async req => {
      const ok = await db.system('select desk_drop_number($1,$2,$3) ok', [me(req), req.params.id, req.params.e164]).catch(e => { if (e.code === '55000') throw no('This company is closed. Reopen it first: a number given back cannot be taken back.'); throw e })
      if (!ok[0].ok) throw no('Number not found.', 404); hooks.reload(req.params.id)
      // A BulkVS number is given back to the carrier now; when that fails it stays queued and is tried every hour, and the journal says why. Others, and without the API, by hand.
      const r = (await releaseNumbers(db, hooks.carrier ?? null, req.params.e164))[0]?.outcome
      return { ok: true, released: r === 'released' || r === 'gone' ? 'yes' : r ? 'later' : 'by hand' }
    })

    // Staff, for owners only. A person joins by the email of an account they already have, and sets up the second step before the desk opens.
    const staff = { preHandler: operatorIs('owner') }, roleOf = { enum: OPERATOR_ROLES }
    const STAFF: Record<string, [string, number]> = { missing: ['No such person on this service, or not active.', 404], staff: ['This person is staff already. Change their role instead.', 409], self: ['You cannot remove yourself.', 409], last: ['Someone has to stay an owner. Make another person an owner first.', 409] }
    const outcome = (o: string) => { if (o !== 'ok') throw no(...STAFF[o]); return { ok: true } }
    app.get('/api/owner/staff', staff, async req => (await db.system('select * from desk_staff($1)', [me(req)])).map(s => ({ id: s.id, name: s.name, email: s.email, company: s.company, role: s.role, secondStep: s.totp, me: s.id === me(req) })))
    app.post<{ Body: { email: string; role: OperatorRole } }>('/api/owner/staff', { ...staff, schema: { body: body({ email: str(200), role: roleOf }) } }, async req => outcome((await db.system('select desk_staff_add($1,$2,$3) o', [me(req), req.body.email.trim(), req.body.role]))[0].o))
    app.patch<{ Params: { id: string }; Body: { role: OperatorRole } }>('/api/owner/staff/:id', { ...staff, schema: { params: idParams, body: body({ role: roleOf }) } }, async req => outcome((await db.system('select desk_staff_role($1,$2,$3) o', [me(req), req.params.id, req.body.role]))[0].o))
    app.delete<{ Params: { id: string } }>('/api/owner/staff/:id', { ...staff, schema: { params: idParams } }, async req => outcome((await db.system('select desk_staff_role($1,$2,null) o', [me(req), req.params.id]))[0].o))
  })
}
