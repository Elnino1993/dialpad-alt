import type { FastifyInstance, FastifyReply } from 'fastify'
import { OUTCOMES, sees, type Person } from './crm.ts'
import type { Db, Query, Row } from './db.ts'
import type { Holiday } from './rules.ts'

/** The clock and the holidays that apply to a department or a person. Holidays without an office are for everyone. */
export async function clockOf(q: Query, officeId: string | null): Promise<{ tz: string; holidays: Holiday[] }> {
  return { tz: (await q('select coalesce((select tz from offices where id = $1), (select tz from tenants)) tz', [officeId]))[0].tz, holidays: (await q("select to_char(date, 'YYYY-MM-DD') date, yearly from holidays where office_id is null or office_id = $1", [officeId])) as Holiday[] }
}

const TASK = `select t.id, t.title, t.contact_id "contactId", t.call_id "callId", t.owner_id "ownerId", t.created_by "by", t.rule_id is not null auto, extract(epoch from t.due_at)::float * 1000 due, extract(epoch from t.created_at)::float * 1000 as at, t.done_at is not null done from tasks t`
export const taskRows = (q: Query, where: string, p: unknown[] = []) => q(`${TASK} ${where}`, p)
/** People see their own tasks, those they gave to someone, and those nobody has. Supervisors see those of their people. */
export const maySeeTask = (u: Person, t: Row) => { const s = sees(u); return !s || !t.ownerId || s.includes(t.ownerId) || t.by === u.id }

const uuid = { type: 'string', format: 'uuid' }, maybe = { anyOf: [uuid, { type: 'null' }] }, bool = { type: 'boolean' }, text = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength }), idParams = { type: 'object', properties: { id: uuid } }
const body = (required: string[], properties: object) => ({ type: 'object', additionalProperties: false, required, properties, minProperties: 1 }), due = { type: 'number', minimum: 1.7e12, maximum: 4e12 }
const ZONES = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu']
interface Rule { event: string; outcome?: string | null; below?: number | null; minutes?: number | null; deptId?: string | null; title: string; assign: string; userId?: string | null; dueHours: number; active?: boolean }

export function taskRoutes(app: FastifyInstance, db: Db, hooks: { send(tenantId: string, tasks: Row[]): void; reload(tenantId: string): void }) {
  const me = (r: { user?: Person }) => r.user!, bad = (reply: FastifyReply, message: string, code = 400) => reply.code(code).send({ code: 'request', message })
  const person = async (q: Query, id?: string | null) => !id || (await q('select 1 from users where id = $1 and active', [id])).length > 0
  app.post<{ Body: { title: string; due: number; ownerId?: string | null; contactId?: string | null } }>('/api/tasks', { schema: { body: body(['title', 'due'], { title: text(200), due, ownerId: maybe, contactId: maybe }) } }, async (req, reply) => {
    const u = me(req), b = req.body, r = await db.tenant(u.tenantId, async q => {
      if (!await person(q, b.ownerId) || (b.contactId && !(await q('select 1 from contacts where id = $1', [b.contactId])).length)) return null
      const id = (await q('insert into tasks (tenant_id, title, contact_id, owner_id, created_by, due_at) values ($1,$2,$3,$4,$5,$6) returning id', [u.tenantId, b.title.trim(), b.contactId ?? null, b.ownerId === undefined ? u.id : b.ownerId, u.id, new Date(b.due)]))[0].id; return taskRows(q, 'where t.id = $1', [id])
    })
    if (!r) return bad(reply, 'This person or customer no longer exists.', 404); hooks.send(u.tenantId, r); return r[0]
  })
  app.patch<{ Params: { id: string }; Body: { title?: string; due?: number; ownerId?: string | null; done?: boolean } }>('/api/tasks/:id', { schema: { params: idParams, body: body([], { title: text(200), due, ownerId: maybe, done: bool }) } }, async (req, reply) => {
    const u = me(req), b = req.body, r = await db.tenant(u.tenantId, async q => {
      const old = (await taskRows(q, 'where t.id = $1', [req.params.id]))[0]; if (!old || !maySeeTask(u, old) || !await person(q, b.ownerId)) return null
      await q(`update tasks set title = coalesce($2, title), due_at = coalesce($3, due_at), owner_id = case when $4 then $5::uuid else owner_id end, done_at = case when $6::boolean is null then done_at when $6 then coalesce(done_at, now()) end, done_by = case when $6::boolean is null then done_by when $6 then $7::uuid end where id = $1`,
        [req.params.id, b.title?.trim() ?? null, b.due ? new Date(b.due) : null, b.ownerId !== undefined, b.ownerId ?? null, b.done ?? null, u.id]); return taskRows(q, 'where t.id = $1', [req.params.id])
    })
    if (!r) return bad(reply, 'Task not found.', 404); hooks.send(u.tenantId, r); return r[0]
  })

  app.register(async part => {
    part.addHook('preHandler', async (req, reply) => { if (req.user?.role !== 'admin') return reply.code(403).send({ code: 'role', message: 'Only admins can change company settings.' }) })
    const change = async <T>(u: Person, action: string, detail: object, fn: (q: Query) => Promise<T>) => { const r = await db.tenant(u.tenantId, async q => { const x = await fn(q); if (x) await q('insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,$3,$4)', [u.tenantId, u.id, action, JSON.stringify(detail)]); return x }); if (r) hooks.reload(u.tenantId); return r }
    const office = body(['name', 'tz'], { name: text(80), tz: { enum: ZONES }, record: { type: 'boolean' } }), taken = (e: { code?: string }) => { if (e.code === '23505') throw Object.assign(new Error('There is already an office with this name.'), { statusCode: 409 }); throw e }
    part.post<{ Body: { name: string; tz: string; record?: boolean } }>('/api/admin/offices', { schema: { body: office } }, async req => { const u = me(req); return (await change(u, 'office_added', req.body, async q => (await q('insert into offices (tenant_id, name, tz, record) values ($1,$2,$3,coalesce($4, true)) returning id', [u.tenantId, req.body.name.trim(), req.body.tz, req.body.record ?? null]))[0]).catch(taken))! })
    part.put<{ Params: { id: string }; Body: { name: string; tz: string; record?: boolean } }>('/api/admin/offices/:id', { schema: { params: idParams, body: office } }, async (req, reply) => (await change(me(req), 'office_changed', req.body, async q => (await q('update offices set name = $2, tz = $3, record = coalesce($4, record) where id = $1 returning id', [req.params.id, req.body.name.trim(), req.body.tz, req.body.record ?? null]))[0]).catch(taken)) ?? bad(reply, 'Office not found.', 404))
    part.delete<{ Params: { id: string } }>('/api/admin/offices/:id', { schema: { params: idParams } }, async (req, reply) => await change(me(req), 'office_deleted', { id: req.params.id }, async q => (await q('delete from offices where id = $1 returning name', [req.params.id]))[0]) ?? bad(reply, 'Office not found.', 404))

    const num = (minimum: number, maximum: number) => ({ anyOf: [{ type: 'integer', minimum, maximum }, { type: 'null' }] })
    const rule = body(['event', 'title', 'assign', 'dueHours'], { event: { enum: ['missed', 'voicemail', 'outcome', 'unhappy', 'low_score', 'not_returned', 'low_rating'] }, outcome: { enum: [...OUTCOMES, null] }, below: num(1, 100), minutes: num(5, 2880), deptId: maybe, title: text(200), assign: { enum: ['agent', 'owner', 'person', 'nobody'] }, userId: maybe, dueHours: { type: 'integer', minimum: 0, maximum: 720 }, active: bool })
    /** Keeps only what belongs to the chosen event, and says what is missing. */
    const tidy = (b: Rule): { p: unknown[] } | { error: string } => {
      const outcome = b.event === 'outcome' ? b.outcome : null, below = b.event === 'low_score' ? b.below : null, minutes = b.event === 'not_returned' ? b.minutes : null, userId = b.assign === 'person' ? b.userId : null
      if (b.event === 'outcome' && !outcome) return { error: 'Choose an outcome.' }; if (b.event === 'low_score' && !below) return { error: 'Enter a score.' }; if (b.event === 'not_returned' && !minutes) return { error: 'Enter how long to wait.' }; if (b.assign === 'person' && !userId) return { error: 'Choose a person.' }
      return { p: [b.active ?? true, b.event, outcome, below, minutes, b.deptId ?? null, b.title.trim(), b.assign, userId, b.dueHours] }
    }
    const refs = async (q: Query, b: Rule) => await person(q, b.userId) && (!b.deptId || (await q('select 1 from departments where id = $1', [b.deptId])).length > 0)
    part.get('/api/admin/automations', async req => db.tenant(me(req).tenantId, q => q(`select a.id, a.active, a.event, a.outcome, a.below, a.minutes, a.department_id "deptId", a.title, a.assign, a.user_id "userId", a.due_hours "dueHours", (select count(*)::int from tasks t where t.rule_id = a.id and t.created_at > now() - interval '30 days') used from automations a order by a.created_at`)))
    part.post<{ Body: Rule }>('/api/admin/automations', { schema: { body: rule } }, async (req, reply) => { const u = me(req), t = tidy(req.body); if ('error' in t) return bad(reply, t.error); return await change(u, 'rule_added', { name: req.body.title }, async q => await refs(q, req.body) ? (await q('insert into automations (tenant_id, active, event, outcome, below, minutes, department_id, title, assign, user_id, due_hours) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id', [u.tenantId, ...t.p]))[0] : null) ?? bad(reply, 'The chosen person or department no longer exists.', 404) })
    part.put<{ Params: { id: string }; Body: Rule }>('/api/admin/automations/:id', { schema: { params: idParams, body: rule } }, async (req, reply) => { const t = tidy(req.body); if ('error' in t) return bad(reply, t.error); return await change(me(req), 'rule_changed', { name: req.body.title }, async q => await refs(q, req.body) ? (await q('update automations set active = $2, event = $3, outcome = $4, below = $5, minutes = $6, department_id = $7, title = $8, assign = $9, user_id = $10, due_hours = $11 where id = $1 returning id', [req.params.id, ...t.p]))[0] : null) ?? bad(reply, 'Rule, person or department not found.', 404) })
    part.delete<{ Params: { id: string } }>('/api/admin/automations/:id', { schema: { params: idParams } }, async (req, reply) => await change(me(req), 'rule_deleted', { id: req.params.id }, async q => (await q('delete from automations where id = $1 returning id', [req.params.id]))[0]) ?? bad(reply, 'Rule not found.', 404))
  })
}
/** Runs every minute. Tells the screens about what it created. */
export async function lateTasks(db: Db, created: (tenantId: string, ids: string[]) => void) {
  const by = new Map<string, string[]>(); for (const r of await db.system('select * from automate_late()')) by.set(r.tenant_id, [...by.get(r.tenant_id) ?? [], r.id]); for (const [t, ids] of by) created(t, ids); return by.size
}
