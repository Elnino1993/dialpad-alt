import type { FastifyInstance } from 'fastify'
import { sha256, token } from './auth.ts'
import type { WaitingView } from './calls.ts'
import type { Person } from './crm.ts'
import type { Db } from './db.ts'

interface Hub { presence(userId: string): { presence: string; since: number }; waiting(tenantId: string): WaitingView[]; parked(tenantId: string): number }
const uuid = { type: 'string', format: 'uuid' }

/** The screen on the wall. Its link shows figures and the first names of the team, never a customer. */
export function boardRoutes(app: FastifyInstance, db: Db, hub: Hub) {
  const me = (r: { user?: Person }) => r.user!
  // Without a session: the key in the link is the credential. It is sent in a header, so it does not end up in logs. Listed in OPEN.
  app.get('/api/board', async (req, reply) => {
    const key = /^Bearer ([\w-]{20,100})$/.exec(req.headers.authorization ?? '')?.[1], b = key && (await db.system('select * from board_lookup($1)', [sha256(key)]))[0]
    if (!b) return reply.code(401).send({ code: 'board', message: 'This link no longer works. Ask an admin for a new one.' })
    const dept = b.department_id as string | null, queue = hub.waiting(b.tenant_id).filter(w => !dept || w.deptId === dept)
    return db.tenant(b.tenant_id, async q => {
      // The day starts at midnight of the office of the department, otherwise of the company.
      const head = (await q("select t.name company, d.name dept, coalesce(o.tz, t.tz) tz from tenants t left join departments d on d.id = $1 left join offices o on o.id = d.office_id", [dept]))[0]
      const n = (await q(`select count(*) filter (where status = 'answered')::int answered, count(*) filter (where status in ('missed','abandoned','voicemail','callback'))::int missed,
        coalesce(avg(extract(epoch from answered_at - started_at)) filter (where status = 'answered'), 0)::float wait, round(avg(rating), 1)::float rating, count(rating)::int rated
        from calls where direction = 'in' and transferred_from is null and ended_at is not null and started_at >= date_trunc('day', now() at time zone $2) at time zone $2 and ($1::uuid is null or department_id = $1)`, [dept, head.tz]))[0]
      const open = (await q('select count(*)::int n from callbacks where done_at is null and ($1::uuid is null or department_id = $1)', [dept]))[0].n
      const people = (await q('select u.id, u.name from users u where u.active and ($1::uuid is null or exists (select 1 from department_members m where m.user_id = u.id and m.department_id = $1)) order by u.name', [dept])).map(u => ({ name: shortName(u.name), ...hub.presence(u.id) }))
      return { title: head.dept ?? head.company, tz: head.tz, now: Date.now(), waiting: queue.length, longest: queue.length ? Math.min(...queue.map(w => w.since)) : null, parked: dept ? null : hub.parked(b.tenant_id), open, ...n, people }
    })
  })
  app.register(async part => {
    part.addHook('preHandler', async (req, reply) => { if (req.user?.role !== 'admin') return reply.code(403).send({ code: 'role', message: 'Only admins can change company settings.' }) })
    part.get('/api/admin/boards', async req => db.tenant(me(req).tenantId, q => q('select id, name, department_id "deptId", seen_at "seenAt" from boards order by name')))
    part.post<{ Body: { name: string; deptId: string | null } }>('/api/admin/boards', { schema: { body: { type: 'object', additionalProperties: false, required: ['name', 'deptId'], properties: { name: { type: 'string', minLength: 1, maxLength: 80, pattern: '\\S' }, deptId: { anyOf: [uuid, { type: 'null' }] } } } } }, async (req, reply) => {
      const u = me(req), key = token(), r = await db.tenant(u.tenantId, async q => {
        if (req.body.deptId && !(await q('select 1 from departments where id = $1', [req.body.deptId])).length) return 'This department no longer exists.'; if ((await q('select count(*)::int n from boards'))[0].n >= 20) return 'Twenty screens are the most a company can have.'
        await q('insert into boards (tenant_id, name, token_hash, department_id) values ($1,$2,$3,$4)', [u.tenantId, req.body.name.trim(), sha256(key), req.body.deptId]); await q("insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,'board_added',$3)", [u.tenantId, u.id, JSON.stringify({ name: req.body.name.trim() })]); return null
      }); return r ? reply.code(409).send({ code: 'request', message: r }) : { key }
    })
    part.delete<{ Params: { id: string } }>('/api/admin/boards/:id', { schema: { params: { type: 'object', properties: { id: uuid } } } }, async (req, reply) => {
      const u = me(req), r = await db.tenant(u.tenantId, async q => { const x = (await q('delete from boards where id = $1 returning name', [req.params.id]))[0]; if (x) await q("insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,'board_deleted',$3)", [u.tenantId, u.id, JSON.stringify({ name: x.name })]); return x })
      return r ? { ok: true } : reply.code(404).send({ code: 'request', message: 'Screen not found.' })
    })
  })
}
/** "Maya Torres" → "Maya T." Visitors can read a screen on a wall. */
export const shortName = (n: string) => { const [a, ...rest] = n.trim().split(/\s+/), z = rest.at(-1); return z ? `${a} ${z[0]}.` : a }
