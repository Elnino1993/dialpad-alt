import type { FastifyInstance, FastifyReply } from 'fastify'
import { hashPassword, sha256, token } from './auth.ts'
import { requireCapacity } from './billing/caps.ts'
import type { Person } from './crm.ts'
import type { Db, Query } from './db.ts'
import { hoursProblem, hoursSchema } from './line.ts'
import type { Mailer } from './mail.ts'
import { inviteMail, sendLater } from './notices.ts'
import { isOpen, normalize, type Holiday, type Hours } from './rules.ts'
import { soundProblem } from './sounds.ts'
import { DEFAULT_TEXT, MAX_TEXT, type Speak } from './voice.ts'
import type { Check } from './watch.ts'

/** reload: everyone in the company fetches fresh data. kick: this person is signed out of the phone and the event stream at once. removed: they left the company, so they leave its rooms too. */
export interface AdminHooks { speak: Speak; system(): Promise<Check[]>; reload(tenantId: string): void; kick(userId: string): void; reconnect(userId: string): void; removed(userId: string): Promise<void> }
class Refused extends Error { statusCode: number; constructor(message: string, statusCode = 409) { super(message); this.statusCode = statusCode } }

const str = (maxLength: number, minLength = 0) => ({ type: 'string', maxLength, minLength }), uuid = { type: 'string', format: 'uuid' }, ids = { type: 'array', maxItems: 500, uniqueItems: true, items: uuid }, role = { enum: ['agent', 'supervisor', 'admin'] }
const body = (required: string[], properties: object, minProperties = 0) => ({ type: 'object', additionalProperties: false, required, properties, minProperties }), idParams = { type: 'object', properties: { id: uuid } }
const email = { type: 'string', maxLength: 200, pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' }
const ZONES = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu']
const dept = { anyOf: [uuid, { type: 'null' }] }, text = str(MAX_TEXT), person = dept
const menu = { type: 'array', maxItems: 10, items: { type: 'object', additionalProperties: false, required: ['key', 'deptId'], properties: { key: { type: 'string', pattern: '^[0-9]$' }, deptId: dept, skill: str(40, 1) } } }
interface DeptBody { name?: string; ringSecs?: number; memberIds?: string[]; hours?: Hours; closedTo?: string | null; greeting?: string; closedText?: string; menuText?: string; ringMode?: string; waitSecs?: number; waitText?: string; callBack?: boolean; record?: boolean; extension?: string; skillWait?: number | null; areas?: { codes: string[]; deptId: string }[]; officeId?: string | null; menu?: { key: string; deptId: string | null; skill?: string }[] }
const INVITE_HOURS = 72
const ext = { type: 'string', pattern: '^([1-9][0-9]{2,4})?$' }, skills = { type: 'array', maxItems: 20, items: str(40, 1) }
/** Keeps the spelling that was typed first. "spanish" and "Spanish" are one skill. */
const tidySkills = (l: string[]) => [...new Map(l.map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean).reverse().map(s => [s.toLowerCase(), s])).values()].reverse()
/** Numbers people dial in an emergency or for a service must never become somebody's extension. */
const SERVICE = /^([2-9]11|112|933|988)$/
export const PASSWORD_MIN = 12

/** Used without a session: the token in the link is the credential. */
export function inviteRoutes(app: FastifyInstance, db: Db) {
  const gone = () => new Refused('This link has expired or was already used. Ask your admin for a new one.', 410), t = str(100, 20)
  app.post<{ Body: { token: string } }>('/api/invite/check', { schema: { body: body(['token'], { token: t }) } }, async req => (await db.system('select * from invite_lookup($1)', [sha256(req.body.token)]))[0] ?? Promise.reject(gone()))
  app.post<{ Body: { token: string; password: string } }>('/api/invite/accept', { schema: { body: body(['token', 'password'], { token: t, password: str(200, PASSWORD_MIN) }) } }, async req => {
    const h = sha256(req.body.token)
    if (!(await db.system('select 1 from invite_lookup($1)', [h])).length) throw gone() // before the slow hashing
    if (!(await db.system('select invite_use($1,$2) u', [h, await hashPassword(req.body.password)]))[0].u) throw gone()
    return { ok: true }
  })
}

/** Everything the admin screens show, for the company the query runs under. Reads only, and nothing secret: no keys, tokens or passwords. Support sees the same while the company allows it. */
export const readAdmin = async (q: Query) => { const holidays = await q("select id, name, to_char(date, 'YYYY-MM-DD') date, yearly, office_id \"officeId\" from holidays order by date"), tz = (await q('select tz from tenants'))[0].tz, offices = await q('select id, name, tz, record from offices order by name'); return { offices,
      holidays, texts: DEFAULT_TEXT,
      company: (await q(`select name, max_calls "maxCalls", max_calls_per_minute "perMinute", max_spend_per_day::float "maxSpend", calling_enabled "callingEnabled", calls_ceiling "callsCeiling", spend_ceiling::float "spendCeiling", can_add_numbers "canAddNumbers", hidden_callers "hiddenCallers", tz, drop_text "dropText", survey_enabled "surveyOn", survey_text "surveyText", require_totp "requireTotp", keep_recordings_days "keepDays", call_from "callFrom", call_to "callTo", max_attempts "maxAttempts", wrap_seconds "wrapSecs",
        (select coalesce(sum(cost_estimate), 0)::float from calls where started_at > now() - interval '24 hours' and not room_line) "spentToday" from tenants`))[0],
      owner: (await q('select id, name from users where owner'))[0] ?? null,
      people: await q(`select u.id, u.name, u.email, u.role, u.owner, u.team_only "teamOnly", u.active, u.office_id "officeId", coalesce(u.extension, '') extension, u.skills, coalesce((select confirmed from totp_get(u.id)), false) totp, coalesce((select json_agg(m.department_id) from department_members m where m.user_id = u.id), '[]') "deptIds" from users u order by u.active desc, u.name`),
      departments: (await q(`select d.id, d.name, d.ring_seconds "ringSecs", d.hours, d.closed_department_id "closedTo", d.greeting, d.closed_text "closedText", d.menu_text "menuText", d.menu, d.ring_mode "ringMode", d.wait_seconds "waitSecs", d.wait_text "waitText", d.offer_callback "callBack", d.record, d.areas, d.office_id "officeId", coalesce(d.extension, '') extension, d.skill_wait "skillWait", coalesce((select json_agg(m.user_id order by m.position, m.user_id) from department_members m where m.department_id = d.id), '[]') "memberIds" from departments d order by d.name`)).map(d => ({ ...d, open: isOpen(d.hours, (holidays as (Holiday & { officeId: string | null })[]).filter(h => !h.officeId || h.officeId === d.officeId), offices.find(o => o.id === d.officeId)?.tz ?? tz) })),
      numbers: await q(`select e164 id, e164, carrier, department_id "deptId", user_id "userId", local_pool "pool", rooms, active, skill from numbers order by active desc, local_pool, e164`),
      dnc: await q(`select d.phone id, d.phone, d.reason, d.created_at at, u.name "by" from dnc_entries d left join users u on u.id = d.created_by order by d.created_at desc limit 2000`),
      blocked: await q(`select b.phone id, b.phone, b.hits, b.last_at "lastAt", b.created_at at, u.name "by" from blocked_callers b left join users u on u.id = b.created_by order by b.created_at desc limit 2000`),
      audit: await q(`select a.id::text, a.at, a.action, a.detail, coalesce(u.name, 'System') who from audit_log a left join users u on u.id = a.user_id order by a.id desc limit 500`),
} }

export function adminRoutes(root: FastifyInstance, db: Db, hooks: AdminHooks, mail: Mailer, origin: string) {
  root.register(async app => {
    app.addHook('preHandler', async (req, reply: FastifyReply) => { if (req.user?.role !== 'admin') return reply.code(403).send({ code: 'role', message: 'Only admins can change company settings.' }) })
    const me = (r: { user?: Person }) => r.user!
    /** After the change is saved. Never awaited and never fails the request: the admin still has the link on screen.
     * One lookup, then one mail after another, so an import of 200 people is not a burst. A failed mail does not stop the rest. */
    const mailLinks = (u: Person, links: [string, string][]) => { if (links.length) sendLater('invitation mail', async () => {
      const found = await db.tenant(u.tenantId, q => q('select u.id, u.name, u.email, (select name from tenants) company from users u where u.id = any($1)', [links.map(l => l[0])]))
      for (const [id, t] of links) { const p = found.find(x => x.id === id); if (p) await inviteMail(mail, origin, p as { email: string; name: string }, p.company, t, INVITE_HOURS).catch(e => console.error('invitation mail:', e.message)) }
    }) }
    const mailLink = (u: Person, userId: string, t: string) => mailLinks(u, [[userId, t]])
    /** Every change goes through here: one transaction, one audit entry, then everyone's screen refreshes. */
    const change = async <T>(u: Person, action: string, detail: object, fn: (q: Query) => Promise<T>): Promise<T> => {
      const r = await db.tenant(u.tenantId, async q => {
        await q('select pg_advisory_xact_lock(hashtext($1))', ['admin:' + u.tenantId]) // so two admins cannot remove each other at once
        const x = await fn(q); await q('insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,$3,$4)', [u.tenantId, u.id, action, JSON.stringify(detail)]); return x
      }).catch(e => { if (e.code === '23505') throw new Refused(e.constraint === 'numbers_pkey' ? 'This number is already in the system.' : e.constraint?.startsWith('holidays') ? 'This holiday is already on the list.' : 'This email is already in use.'); if (e.code === '23503') throw new Refused('One of the selected items no longer exists. Reload the page.'); throw e })
      hooks.reload(u.tenantId); return r
    }
    const one = async (q: Query, sql: string, p: unknown[], what: string) => (await q(sql, p))[0] ?? Promise.reject(new Refused(`${what} not found.`, 404))
    const keepAdmin = async (q: Query) => { if (!(await q("select 1 from users where role = 'admin' and active limit 1")).length) throw new Refused('Keep at least one admin. Make someone else an admin first.') }
    const setDepts = async (q: Query, tenantId: string, userId: string, deptIds: string[]) => {
      await q('delete from department_members where user_id = $1 and not department_id = any($2)', [userId, deptIds]) // the rest keep their place in the ringing order
      for (const d of deptIds) await q('insert into department_members (tenant_id, department_id, user_id, position) values ($1,$2,$3,(select coalesce(max(position), -1) + 1 from department_members where department_id = $2)) on conflict do nothing', [tenantId, d, userId])
    }
    const setOffice = async (q: Query, table: 'users' | 'departments', id: string, officeId?: string | null) => { if (officeId === undefined) return; if (officeId) await one(q, 'select id from offices where id = $1', [officeId], 'Office'); await q(`update ${table} set office_id = $2 where id = $1`, [id, officeId]) }
    /** One company, one list of extensions, for people and departments together. An empty one takes it away. */
    const setExt = async (q: Query, table: 'users' | 'departments', id: string, e?: string) => {
      if (e === undefined) return; if (SERVICE.test(e)) throw new Refused(`${e} is an emergency or service number. Choose another extension.`, 400)
      const used = e && (await q('select name from users where extension = $1 and id <> $2 union all select name from departments where extension = $1 and id <> $2 limit 1', [e, id]))[0]; if (used) throw new Refused(`Extension ${e} already belongs to ${used.name}.`)
      await q(`update ${table} set extension = $2 where id = $1`, [id, e || null])
    }
    const invite = async (q: Query, userId: string) => { const t = token(); if (!(await q('select invite_create($1,$2,$3) ok', [sha256(t), userId, new Date(Date.now() + INVITE_HOURS * 3600_000)]))[0].ok) throw new Refused('Person not found.', 404); return { invite: t, hours: INVITE_HOURS } }

    app.get('/api/admin', async req => db.tenant(me(req).tenantId, readAdmin))

    // Support may read these settings, read-only, while the owner's window is open. Every view lands in this company's audit log.
    const onlyOwner = async (q: Query, u: Person) => { if (!(await q('select 1 from users where id = $1 and owner and active', [u.id])).length) throw new Refused('Only the owner of the company can open or close support access.', 403) }
    app.get('/api/admin/support-access', async req => db.tenant(me(req).tenantId, async q => ({ until: (await q('select until from support_grants where revoked_at is null and until > now() order by until desc limit 1'))[0]?.until ?? null, mayChange: !!(await q('select 1 from users where id = $1 and owner', [me(req).id])).length })))
    app.post<{ Body: { hours: number } }>('/api/admin/support-access', { schema: { body: body(['hours'], { hours: { enum: [1, 24, 72] } }) } }, async req => {
      const u = me(req), hours = req.body.hours
      return change(u, 'support_access_granted', { hours }, async q => { await onlyOwner(q, u); await q('update support_grants set revoked_at = now() where revoked_at is null and until > now()'); return (await q("insert into support_grants (tenant_id, granted_by, until) values ($1,$2, now() + $3 * interval '1 hour') returning until", [u.tenantId, u.id, hours]))[0] })
    })
    app.delete('/api/admin/support-access', async req => { const u = me(req); return change(u, 'support_access_revoked', {}, async q => { await onlyOwner(q, u); if (!(await q('update support_grants set revoked_at = now() where revoked_at is null and until > now() returning id')).length) throw new Refused('Support access is not open.'); return { ok: true } }) })

    app.post<{ Body: { name: string; email: string; role: string; deptIds: string[]; officeId?: string | null; extension?: string; skills?: string[]; teamOnly?: boolean } }>('/api/admin/people', { schema: { body: body(['name', 'email', 'role', 'deptIds'], { name: str(120, 1), email, role, deptIds: ids, officeId: dept, extension: ext, skills, teamOnly: { type: 'boolean' } }) } }, async req => {
      const u = me(req), b = req.body, unusable = await hashPassword(token())
      const r = await change(u, 'person_added', { email: b.email, role: b.role }, async q => {
        await requireCapacity(q, 'people')
        const id = (await q('insert into users (tenant_id, email, name, role, password_hash) values ($1,$2,$3,$4,$5) returning id', [u.tenantId, b.email.trim(), b.name.trim(), b.role, unusable]))[0].id
        await setDepts(q, u.tenantId, id, b.deptIds); await setOffice(q, 'users', id, b.officeId); await setExt(q, 'users', id, b.extension); if (b.skills) await q('update users set skills = $2 where id = $1', [id, tidySkills(b.skills)]); if (b.teamOnly) await q('update users set team_only = true where id = $1', [id]); return { id, ...await invite(q, id) }
      })
      mailLink(u, r.id, r.invite); return r
    })
    /** Many people at once. Each gets a link of their own; a wrong line does not stop the others. */
    app.post<{ Body: { people: { name: string; email: string; role: string; department: string }[] } }>('/api/admin/people/import', { bodyLimit: 262_144, schema: { body: body(['people'], { people: { type: 'array', minItems: 1, maxItems: 200, items: body(['name', 'email', 'role', 'department'], { name: str(120), email: str(200), role: str(20), department: str(200) }) } }) } }, async req => {
      const u = me(req), unusable = await hashPassword(token())
      const ids: [string, string][] = [], r = await change(u, 'people_imported', { count: req.body.people.length }, async q => {
        const depts = new Map((await q('select id, name from departments')).map(d => [d.name.toLowerCase(), d.id as string])), out: { name: string; email: string; invite?: string; error?: string }[] = []
        for (const p of req.body.people) {
          const name = p.name.trim(), mail = p.email.trim(), r = p.role.trim().toLowerCase() || 'agent', wanted = p.department.split(/[;|]/).map(d => d.trim()).filter(Boolean), unknown = wanted.find(d => !depts.has(d.toLowerCase())), bad = (error: string) => out.push({ name, email: mail, error })
          if (!name) bad('The name is missing.'); else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) bad('This is not an email address.'); else if (!['agent', 'supervisor', 'admin'].includes(r)) bad(`Unknown role "${p.role}". Use agent, supervisor or admin.`); else if (unknown) bad(`There is no department "${unknown}".`)
          else {
            await requireCapacity(q, 'people')
            const id = (await q('insert into users (tenant_id, email, name, role, password_hash) values ($1,$2,$3,$4,$5) on conflict do nothing returning id', [u.tenantId, mail, name, r, unusable]))[0]?.id; if (!id) { bad('This email is already in use.'); continue }
            await setDepts(q, u.tenantId, id, wanted.map(d => depts.get(d.toLowerCase())!)); const l = (await invite(q, id)).invite; ids.push([id, l]); out.push({ name, email: mail, invite: l })
          }
        } return { people: out, hours: INVITE_HOURS }
      })
      mailLinks(u, ids); return r
    })
    app.patch<{ Params: { id: string }; Body: { name?: string; email?: string; role?: string; deptIds?: string[]; active?: boolean; officeId?: string | null; extension?: string; skills?: string[]; teamOnly?: boolean } }>('/api/admin/people/:id', { schema: { params: idParams, body: body([], { name: str(120, 1), email, role, deptIds: ids, officeId: dept, extension: ext, skills, teamOnly: { type: 'boolean' }, active: { type: 'boolean' } }, 1) } }, async req => {
      const u = me(req), id = req.params.id, b = req.body
      if (b.active === false || (b.role && b.role !== 'admin')) { const t = (await db.tenant(u.tenantId, q => q('select owner from users where id = $1', [id])))[0]; if (t?.owner) throw new Refused('This is the owner of the company. The owner can hand the company over to someone else first, in Company.') }
      if (id === u.id && b.active === false) throw new Refused('You cannot remove yourself. Ask another admin.')
      const before = await change(u, b.active === false ? 'person_removed' : b.active ? 'person_restored' : 'person_changed', { id, ...b }, async q => {
        const old = await one(q, 'select name, role, active from users where id = $1', [id], 'Person')
        if (b.active && !old.active) await requireCapacity(q, 'people')
        await q('update users set name = coalesce($2, name), email = coalesce($3, email), role = coalesce($4, role), active = coalesce($5, active) where id = $1', [id, b.name?.trim() ?? null, b.email?.trim() ?? null, b.role ?? null, b.active ?? null])
        if (b.deptIds) await setDepts(q, u.tenantId, id, b.deptIds); await setOffice(q, 'users', id, b.officeId); await setExt(q, 'users', id, b.active === false ? '' : b.extension) // somebody else may need the extension of a person who left
        if (b.skills) await q('update users set skills = $2 where id = $1', [id, tidySkills(b.skills)])
        if (b.teamOnly !== undefined) await q('update users set team_only = $2 where id = $1', [id, b.teamOnly])
        // Their work must not disappear together with them.
        if (b.active === false) { await q('update tasks set owner_id = null where owner_id = $1 and done_at is null', [id]); await q("update automations set assign = 'nobody', user_id = null where user_id = $1", [id]) }
        await keepAdmin(q); if (b.active === false) await q('select sign_out_user($1)', [id]); return old
      })
      if (b.active === false) { hooks.kick(id); await hooks.removed(id) } else if (b.role && b.role !== before.role) hooks.reconnect(id) // the open stream still carries the old rights
      return { ok: true }
    })
    // Only the owner, and only to an active person of the same company. They become an admin, the old owner stays one.
    app.post<{ Body: { userId: string } }>('/api/admin/owner', { schema: { body: body(['userId'], { userId: uuid }) } }, async req => change(me(req), 'owner_changed', { id: req.body.userId }, async q => { if (!(await q('select owner_hand_over($1,$2) ok', [me(req).id, req.body.userId]))[0].ok) throw new Refused('Only the owner can hand the company over, and only to someone who works here.', 403); return { ok: true } }))
    app.post<{ Params: { id: string } }>('/api/admin/people/:id/invite', { schema: { params: idParams } }, async req => { const u = me(req), r = await change(u, 'password_link_created', { id: req.params.id }, q => invite(q, req.params.id)); mailLink(u, req.params.id, r.invite); return r })

    app.post<{ Body: { name: string } }>('/api/admin/departments', { schema: { body: body(['name'], { name: str(80, 1) }) } }, async req => { const u = me(req); return change(u, 'department_added', req.body, async q => (await q('insert into departments (tenant_id, name) values ($1,$2) returning id', [u.tenantId, req.body.name.trim()]))[0]) })
    app.patch<{ Params: { id: string }; Body: DeptBody }>('/api/admin/departments/:id', { schema: { params: idParams, body: body([], { name: str(80, 1), ringSecs: { type: 'integer', minimum: 10, maximum: 60 }, memberIds: ids, hours: hoursSchema, ringMode: { enum: ['all', 'idle', 'order', 'turn'] }, extension: ext, skillWait: { anyOf: [{ type: 'integer', minimum: 0, maximum: 1800 }, { type: 'null' }] }, waitSecs: { type: 'integer', minimum: 0, maximum: 1800 }, waitText: text, callBack: { type: 'boolean' }, record: { type: 'boolean' }, officeId: dept, areas: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false, required: ['codes', 'deptId'], properties: { codes: { type: 'array', minItems: 1, maxItems: 60, uniqueItems: true, items: { type: 'string', pattern: '^[2-9][0-9]{2}$' } }, deptId: uuid } } }, closedTo: dept, greeting: text, closedText: text, menuText: text, menu }, 1) } }, async req => {
      const u = me(req), id = req.params.id, b = req.body
      const wrong = hoursProblem(b.hours); if (wrong) throw new Refused(wrong, 400)
      if (b.menu && new Set(b.menu.map(m => m.key)).size !== b.menu.length) throw new Refused('Each key can be used only once.', 400)
      if (b.menu?.length && !b.menuText?.trim()) throw new Refused('Write what the menu says.', 400)
      const codes = b.areas?.flatMap(a => a.codes) ?? []; if (new Set(codes).size !== codes.length) throw new Refused('Each area code can lead to only one department.', 400); if (b.areas?.some(a => a.deptId === id)) throw new Refused('Choose another department for these area codes.', 400)
      if (b.closedTo === id) throw new Refused('Choose another department for closed hours.', 400)
      // Several states require everyone on the line to know about the recording.
      // Made now, so a mistake shows up here and not in front of a customer.
      for (const t of [b.greeting, b.closedText, b.menuText, b.waitText]) if (t?.trim() && !t.startsWith('sound:')) await hooks.speak(t)
      return change(u, 'department_changed', { id, ...b }, async q => {
        // Read under a lock, so two admins saving at once (recording on, a plain greeting) cannot both pass: the second one sees what the first stored.
        // Only while the department records does a greeting of its own have to carry the notice, whether it is sent now or already stored.
        const stored = (await q('select record, greeting from departments where id = $1 for update', [id]))[0], records = b.record ?? stored?.record !== false, greeting = (b.greeting ?? stored?.greeting ?? '').trim()
        if (records && greeting && !greeting.startsWith('sound:') && !/record/i.test(greeting)) throw new Refused(b.greeting === undefined ? 'This department has a greeting without the recording notice. Change the greeting first, or keep recording off.' : 'Keep the recording notice in the greeting, for example: "This call may be recorded and transcribed."', 400)
        for (const [t, notice] of [[records ? greeting : b.greeting, records], [b.closedText], [b.menuText], [b.waitText]] as [string | undefined, boolean?][]) { const bad = await soundProblem(q, t, notice); if (bad) throw new Refused(bad, 400) }
        for (const m of b.menu ?? []) if (m.deptId) await one(q, 'select id from departments where id = $1', [m.deptId], 'Department in the menu')
        await setOffice(q, 'departments', id, b.officeId); await setExt(q, 'departments', id, b.extension); if (b.skillWait !== undefined) await q('update departments set skill_wait = $2 where id = $1', [id, b.skillWait])
        for (const a of b.areas ?? []) await one(q, 'select id from departments where id = $1', [a.deptId], 'Department for the area codes')
        await q('update departments set offer_callback = coalesce($2, offer_callback), areas = coalesce($3::jsonb, areas), record = coalesce($4, record) where id = $1', [id, b.callBack ?? null, b.areas ? JSON.stringify(b.areas) : null, b.record ?? null])
        if (b.hours !== undefined) await q('update departments set hours = $2 where id = $1', [id, b.hours ? JSON.stringify(b.hours) : null])
        if (b.closedTo !== undefined) await q('update departments set closed_department_id = $2 where id = $1', [id, b.closedTo])
        await q('update departments set greeting = coalesce($2, greeting), closed_text = coalesce($3, closed_text), menu_text = coalesce($4, menu_text), menu = coalesce($5::jsonb, menu) where id = $1', [id, b.greeting?.trim() ?? null, b.closedText?.trim() ?? null, b.menuText?.trim() ?? null, b.menu ? JSON.stringify(b.menu) : null])
        await one(q, 'update departments set name = coalesce($2, name), ring_seconds = coalesce($3, ring_seconds), ring_mode = coalesce($4, ring_mode), wait_seconds = coalesce($5, wait_seconds), wait_text = coalesce($6, wait_text) where id = $1 returning id', [id, b.name?.trim() ?? null, b.ringSecs ?? null, b.ringMode ?? null, b.waitSecs ?? null, b.waitText?.trim() ?? null], 'Department')
        if (b.memberIds) { await q('delete from department_members where department_id = $1', [id]); for (const [i, m] of b.memberIds.entries()) await q('insert into department_members (tenant_id, department_id, user_id, position) values ($1,$2,$3,$4)', [u.tenantId, id, m, i]) }
        return { ok: true }
      })
    })
    app.delete<{ Params: { id: string } }>('/api/admin/departments/:id', { schema: { params: idParams } }, async req => change(me(req), 'department_deleted', { id: req.params.id }, async q => {
      if ((await q('select 1 from numbers where department_id = $1 limit 1', [req.params.id])).length) throw new Refused('Move this department’s numbers to another department first.')
      const used = (await q("select name from departments where id <> $1 and menu @> jsonb_build_array(jsonb_build_object('deptId', $1::text)) limit 1", [req.params.id]))[0]; if (used) throw new Refused(`The menu of ${used.name} leads here. Change that menu first.`)
      const area = (await q("select name from departments where id <> $1 and areas @> jsonb_build_array(jsonb_build_object('deptId', $1::text)) limit 1", [req.params.id]))[0]; if (area) throw new Refused(`Area codes of ${area.name} lead here. Change them first.`)
      return one(q, 'delete from departments where id = $1 returning id', [req.params.id], 'Department')
    }))

    const e164 = { type: 'object', properties: { e164: { type: 'string', pattern: '^\\+1[2-9][0-9]{9}$' } } }
    app.post<{ Body: { number: string; carrier: string; deptId: string | null; userId?: string | null; pool: boolean } }>('/api/admin/numbers', { schema: { body: body(['number', 'carrier', 'deptId', 'pool'], { number: str(30), carrier: { enum: ['bulkvs', 'telnyx'] }, deptId: dept, userId: person, pool: { type: 'boolean' } }) } }, async req => {
      const u = me(req), b = req.body, n = normalize(b.number); if (!n) throw new Refused('Enter a 10-digit US number.', 400)
      return change(u, 'number_added', { number: n, carrier: b.carrier }, async q => {
        // Otherwise an admin could show customers a number the company does not own.
        if (!(await q('select can_add_numbers c from tenants'))[0].c) throw new Refused('Numbers for this company are added by the system operator.', 403)
        await requireCapacity(q, 'numbers')
        await q('insert into numbers (e164, tenant_id, carrier, department_id, local_pool, user_id) values ($1,$2,$3,$4,$5,$6)', [n, u.tenantId, b.carrier, b.userId ? null : b.deptId, !b.userId && b.pool, b.userId ?? null]); return { ok: true }
      })
    })
    /** The rooms line asks callers for a room code and PIN, so it rings nobody: it is chosen alone, and choosing a department, a person or the pool ends it. */
    app.patch<{ Params: { e164: string }; Body: { deptId?: string | null; userId?: string | null; pool?: boolean; active?: boolean; skill?: string; rooms?: boolean } }>('/api/admin/numbers/:e164', { schema: { params: e164, body: body([], { deptId: dept, userId: person, pool: { type: 'boolean' }, active: { type: 'boolean' }, skill: str(40), rooms: { type: 'boolean' } }, 1) } }, async req => {
      const b = req.body; if (b.rooms && (b.deptId || b.userId || b.pool)) throw new Refused('A rooms line cannot also ring a department or a person, or be in the local pool.', 400)
      return change(me(req), 'number_changed', { number: req.params.e164, ...b }, async q => { if (b.active && (await q('select 1 from numbers where e164 = $1 and not active', [req.params.e164])).length) await requireCapacity(q, 'numbers'); if (b.skill !== undefined) await q('update numbers set skill = $2 where e164 = $1', [req.params.e164, b.skill.trim() || null]); const r = await one(q, `update numbers set user_id = case when $6::uuid is not null then $6 when $7 or $3::uuid is not null or $4 then null else user_id end, department_id = case when $6::uuid is not null then null when $2 then $3::uuid else department_id end,
        local_pool = case when $6::uuid is not null then false else coalesce($4, local_pool) end, active = coalesce($5, active), rooms = case when $8 is false or $6::uuid is not null or $3::uuid is not null or $4 then false else rooms end where e164 = $1 returning e164`, [req.params.e164, b.deptId !== undefined, b.deptId ?? null, b.pool ?? null, b.active ?? null, b.userId ?? null, b.userId === null, b.rooms ?? null], 'Number')
        if (b.rooms) await q('update numbers set rooms = true, department_id = null, user_id = null, local_pool = false where e164 = $1', [req.params.e164]); return r })
    })

    app.post<{ Body: { name: string; date: string; yearly: boolean; officeId?: string | null } }>('/api/admin/holidays', { schema: { body: body(['name', 'date', 'yearly'], { name: str(80, 1), officeId: dept, date: { type: 'string', pattern: '^20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$' }, yearly: { type: 'boolean' } }) } }, async req => {
      const u = me(req), b = req.body; if (new Date(b.date + 'T00:00Z').toISOString().slice(0, 10) !== b.date) throw new Refused('There is no such date.', 400)
      return change(u, 'holiday_added', b, async q => { if (b.officeId) await one(q, 'select id from offices where id = $1', [b.officeId], 'Office'); return (await q('insert into holidays (tenant_id, name, date, yearly, office_id) values ($1,$2,$3,$4,$5) returning id', [u.tenantId, b.name.trim(), b.date, b.yearly, b.officeId ?? null]))[0] })
    })
    app.delete<{ Params: { id: string } }>('/api/admin/holidays/:id', { schema: { params: idParams } }, async req => change(me(req), 'holiday_deleted', { id: req.params.id }, q => one(q, 'delete from holidays where id = $1 returning id', [req.params.id], 'Holiday')))
    app.patch<{ Body: { requireTotp?: boolean; keepDays?: number } }>('/api/admin/security', { schema: { body: body([], { requireTotp: { type: 'boolean' }, keepDays: { enum: [30, 90, 180, 365, 730, 1825] } }, 1) } }, async req => {
      const u = me(req), b = req.body; if (b.requireTotp && !req.totp) throw new Refused('Set up the second step for yourself first, in My settings. Otherwise you could lock yourself out.')
      return change(u, 'security_changed', b, async q => { await q('update tenants set require_totp = coalesce($1, require_totp), keep_recordings_days = coalesce($2, keep_recordings_days)', [b.requireTotp ?? null, b.keepDays ?? null]); return { ok: true } })
    })
    app.post<{ Params: { id: string } }>('/api/admin/people/:id/reset-second-step', { schema: { params: idParams } }, async req => {
      const u = me(req), id = req.params.id; if (id === u.id) throw new Refused('Use My settings to change your own second step.')
      await change(u, 'second_step_reset', { id }, async q => { await one(q, 'select id from users where id = $1', [id], 'Person'); if (!(await q('select totp_clear($1) ok', [id]))[0]?.ok) throw new Refused('This person has no second step.'); await q('select sign_out_user($1)', [id]) }); hooks.kick(id); return { ok: true }
    })
    app.patch<{ Body: { text: string } }>('/api/admin/voicemail-drop', { schema: { body: body(['text'], { text }) } }, async req => {
      const t = req.body.text.trim(); if (t && !t.startsWith('sound:')) await hooks.speak(t)
      return change(me(req), 'voicemail_drop_changed', { text: t }, async q => { const bad = await soundProblem(q, t); if (bad) throw new Refused(bad, 400); await q('update tenants set drop_text = $1', [t]); return { ok: true } })
    })
    app.patch<{ Body: { on: boolean; text: string } }>('/api/admin/survey', { schema: { body: body(['on', 'text'], { on: { type: 'boolean' }, text }) } }, async req => {
      const t = req.body.text.trim(); if (t && !t.startsWith('sound:')) await hooks.speak(t)
      return change(me(req), 'survey_changed', { enabled: req.body.on }, async q => { const bad = await soundProblem(q, t); if (bad) throw new Refused(bad, 400); await q('update tenants set survey_enabled = $1, survey_text = $2', [req.body.on, t]); return { ok: true } })
    })
    app.patch<{ Body: { hidden: string } }>('/api/admin/hidden-callers', { schema: { body: body(['hidden'], { hidden: { enum: ['ring', 'voicemail', 'refuse'] } }) } }, async req => change(me(req), 'hidden_callers_changed', req.body, async q => { await q('update tenants set hidden_callers = $1', [req.body.hidden]); return { ok: true } }))
    app.post<{ Body: { phone: string } }>('/api/admin/blocked', { schema: { body: body(['phone'], { phone: str(30) }) } }, async req => {
      const u = me(req), n = normalize(req.body.phone); if (!n) throw new Refused('Enter a 10-digit US number.', 400)
      return change(u, 'caller_blocked', { phone: n }, async q => { if ((await q('select 1 from numbers where e164 = $1', [n])).length) throw new Refused('This is one of your own numbers.'); await q('insert into blocked_callers (tenant_id, phone, created_by) values ($1,$2,$3) on conflict do nothing', [u.tenantId, n, u.id]); return { ok: true } })
    })
    app.delete<{ Params: { e164: string } }>('/api/admin/blocked/:e164', { schema: { params: e164 } }, async req => change(me(req), 'caller_unblocked', { phone: req.params.e164 }, q => one(q, 'delete from blocked_callers where phone = $1 returning phone', [req.params.e164], 'Number')))
    app.patch<{ Body: { name: string } }>('/api/admin/name', { schema: { body: body(['name'], { name: str(80, 1) }) } }, async req => change(me(req), 'company_renamed', req.body, async q => { const name = req.body.name.trim(); if (!name) throw new Refused('Enter a name.', 400); await q('update tenants set name = $1', [name]); return { ok: true } }))
    app.register(async part => {
      part.addContentTypeParser('image/png', { parseAs: 'buffer', bodyLimit: 150_000 }, (_r, b, done) => done(null, b))
      // The browser sends a small PNG that it has drawn itself. SVG is never accepted, because it can carry scripts.
      part.put<{ Body: Buffer }>('/api/admin/logo', { bodyLimit: 150_000 }, async req => { const b = req.body; if (!Buffer.isBuffer(b) || b.length < 60 || b.toString('hex', 0, 8) !== '89504e470d0a1a0a' || b.readUInt32BE(16) > 512 || b.readUInt32BE(20) > 512) throw new Refused('This picture cannot be used. Try a PNG or JPEG file.', 400); return change(me(req), 'logo_changed', {}, async q => { await q('update tenants set logo = $1', [b]); return { ok: true } }) })
    })
    app.delete('/api/admin/logo', async req => change(me(req), 'logo_changed', {}, async q => { await q('update tenants set logo = null'); return { ok: true } }))
    app.patch<{ Body: { tz: string } }>('/api/admin/timezone', { schema: { body: body(['tz'], { tz: { enum: ZONES } }) } }, async req => change(me(req), 'timezone_changed', req.body, async q => { await q('update tenants set tz = $1', [req.body.tz]); return { ok: true } }))

    app.patch<{ Body: { callFrom?: number; callTo?: number; maxAttempts?: number | null; wrapSecs?: number } }>('/api/admin/call-rules', { schema: { body: body([], { callFrom: { type: 'integer', minimum: 8, maximum: 20 }, callTo: { type: 'integer', minimum: 9, maximum: 21 }, maxAttempts: { anyOf: [{ type: 'integer', minimum: 1, maximum: 20 }, { type: 'null' }] }, wrapSecs: { type: 'integer', minimum: 0, maximum: 600 } }, 1) } }, async req => {
      const b = req.body; return change(me(req), 'call_rules_changed', b, async q => {
        const c = (await q('select call_from, call_to from tenants'))[0]; if ((b.callFrom ?? c.call_from) >= (b.callTo ?? c.call_to)) throw new Refused('The last hour must be later than the first one.', 400)
        await q('update tenants set call_from = coalesce($1, call_from), call_to = coalesce($2, call_to), max_attempts = case when $3 then $4::int else max_attempts end, wrap_seconds = coalesce($5, wrap_seconds)', [b.callFrom ?? null, b.callTo ?? null, b.maxAttempts !== undefined, b.maxAttempts ?? null, b.wrapSecs ?? null]); return { ok: true }
      })
    })
    app.patch<{ Body: { maxCalls?: number; perMinute?: number; maxSpend?: number; callingEnabled?: boolean } }>('/api/admin/company', { schema: { body: body([], { maxCalls: { type: 'integer', minimum: 1, maximum: 500 }, perMinute: { type: 'integer', minimum: 1, maximum: 60 }, maxSpend: { type: 'number', minimum: 0, maximum: 100000 }, callingEnabled: { type: 'boolean' } }, 1) } }, async req => {
      const b = req.body
      return change(me(req), 'limits_changed', b, async q => {
        const c = (await q('select calls_ceiling, spend_ceiling::float from tenants'))[0]
        if ((b.maxCalls ?? 0) > c.calls_ceiling) throw new Refused(`The highest allowed value is ${c.calls_ceiling} calls at the same time.`)
        if ((b.maxSpend ?? 0) > c.spend_ceiling) throw new Refused(`The highest allowed value is $${c.spend_ceiling} per day.`)
        await q('update tenants set max_calls = coalesce($1, max_calls), max_calls_per_minute = coalesce($2, max_calls_per_minute), max_spend_per_day = coalesce($3, max_spend_per_day), calling_enabled = coalesce($4, calling_enabled)', [b.maxCalls ?? null, b.perMinute ?? null, b.maxSpend ?? null, b.callingEnabled ?? null]); return { ok: true }
      })
    })
    app.post<{ Body: { numbers: string[] } }>('/api/admin/dnc', { bodyLimit: 1_048_576, schema: { body: body(['numbers'], { numbers: { type: 'array', minItems: 1, maxItems: 10000, items: str(30) } }) } }, async req => {
      const u = me(req), good = [...new Set(req.body.numbers.map(normalize).filter((n): n is string => !!n))]; if (!good.length) throw new Refused('There are no valid US numbers here.', 400)
      return change(u, 'dnc_added', { count: good.length }, async q => ({ added: (await q("insert into dnc_entries (tenant_id, phone, reason, created_by) select $1, n, 'added by an admin', $2 from unnest($3::text[]) n on conflict do nothing returning phone", [u.tenantId, u.id, good])).length, skipped: req.body.numbers.length - good.length }))
    })
    app.delete<{ Params: { e164: string } }>('/api/admin/dnc/:e164', { schema: { params: e164 } }, async req => change(me(req), 'dnc_removed', { phone: req.params.e164 }, q => one(q, 'delete from dnc_entries where phone = $1 returning phone', [req.params.e164], 'Number')))
  })
}
