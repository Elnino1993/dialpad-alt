import type { FastifyInstance, FastifyReply } from 'fastify'
import { sees, type Person } from './crm.ts'
import type { Db, Query } from './db.ts'

const uuid = { type: 'string', format: 'uuid' }, idParams = { type: 'object', properties: { id: uuid } }, bool = { type: 'boolean' }
const body = (required: string[], properties: object, minProperties = 0) => ({ type: 'object', additionalProperties: false, required, properties, minProperties })
const card = { name: { type: 'string', minLength: 1, maxLength: 80 }, items: { type: 'array', minItems: 1, maxItems: 15, uniqueItems: true, items: { type: 'string', minLength: 2, maxLength: 200 } }, deptId: { anyOf: [uuid, { type: 'null' }] } }
interface CardBody { name: string; items: string[]; deptId: string | null }

/** Checklists, reviews and the settings of automatic summaries. */
export function coachRoutes(app: FastifyInstance, db: Db, hooks: { reload(tenantId: string): void; saved(tenantId: string, callId: string): void; liveOff(tenantId: string): void }) {
  const me = (r: { user?: Person }) => r.user!, no = (reply: FastifyReply, message = 'Only supervisors can do this.') => reply.code(403).send({ code: 'role', message }), gone = (reply: FastifyReply, what: string) => reply.code(404).send({ code: 'gone', message: `${what} not found.` })
  const audit = (q: Query, u: Person, action: string, detail: object) => q('insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,$3,$4)', [u.tenantId, u.id, action, JSON.stringify(detail)])

  // Agents see feedback on their own calls, supervisors on those of their people.
  app.get('/api/coaching', async req => db.tenant(me(req).tenantId, async q => ({
    cards: await q('select id, name, items, department_id "deptId" from scorecards order by created_at'),
    reviews: await q(`select r.call_id id, r.reviewer_id "reviewerId", r.card_name "cardName", r.checks, r.note, extract(epoch from r.at)::float * 1000 as at, r.seen_at is not null seen from reviews r join calls c on c.id = r.call_id where ($1::uuid[] is null or c.user_id = any($1)) and r.at > now() - interval '90 days' order by r.at desc`, [sees(me(req))]),
  })))
  app.post<{ Body: CardBody }>('/api/scorecards', { schema: { body: body(['name', 'items', 'deptId'], card) } }, async (req, reply) => {
    const u = me(req), b = req.body; if (u.role === 'agent') return no(reply)
    return db.tenant(u.tenantId, async q => {
      if (b.deptId && !(await q('select 1 from departments where id = $1', [b.deptId])).length) return gone(reply, 'Department')
      const r = (await q('insert into scorecards (tenant_id, name, items, department_id) values ($1,$2,$3,$4) returning id', [u.tenantId, b.name.trim(), JSON.stringify(b.items), b.deptId]))[0]; await audit(q, u, 'checklist_changed', { name: b.name }); return r
    })
  })
  app.put<{ Params: { id: string }; Body: CardBody }>('/api/scorecards/:id', { schema: { params: idParams, body: body(['name', 'items', 'deptId'], card) } }, async (req, reply) => {
    const u = me(req), b = req.body; if (u.role === 'agent') return no(reply)
    return db.tenant(u.tenantId, async q => {
      if (b.deptId && !(await q('select 1 from departments where id = $1', [b.deptId])).length) return gone(reply, 'Department')
      const r = (await q('update scorecards set name = $2, items = $3, department_id = $4 where id = $1 returning id', [req.params.id, b.name.trim(), JSON.stringify(b.items), b.deptId]))[0]; if (!r) return gone(reply, 'Checklist'); await audit(q, u, 'checklist_changed', { name: b.name }); return r
    })
  })
  app.delete<{ Params: { id: string } }>('/api/scorecards/:id', { schema: { params: idParams } }, async (req, reply) => {
    const u = me(req); if (u.role === 'agent') return no(reply)
    return db.tenant(u.tenantId, async q => { const r = (await q('delete from scorecards where id = $1 returning name', [req.params.id]))[0]; if (!r) return gone(reply, 'Checklist'); await audit(q, u, 'checklist_deleted', { name: r.name }); return { ok: true } })
  })
  app.post<{ Params: { id: string }; Body: { cardName: string; checks: { item: string; met: boolean }[]; note: string } }>('/api/calls/:id/review', { schema: { params: idParams, body: body(['cardName', 'checks', 'note'], { cardName: card.name, checks: { type: 'array', maxItems: 15, items: body(['item', 'met'], { item: { type: 'string', maxLength: 200 }, met: bool }) }, note: { type: 'string', maxLength: 2000 } }) } }, async (req, reply) => {
    const u = me(req), b = req.body; if (u.role === 'agent') return no(reply)
    const ok = await db.tenant(u.tenantId, async q => {
      const c = (await q('select user_id from calls where id = $1 and user_id is not null', [req.params.id]))[0]; if (!c || !(sees(u)?.includes(c.user_id) ?? true)) return false
      if (c.user_id === u.id) throw Object.assign(new Error('Ask someone else to review your own call.'), { statusCode: 409 })
      await q('insert into reviews (call_id, tenant_id, reviewer_id, card_name, checks, note) values ($1,$2,$3,$4,$5,$6) on conflict (call_id) do update set reviewer_id = excluded.reviewer_id, card_name = excluded.card_name, checks = excluded.checks, note = excluded.note, at = now(), seen_at = null', [req.params.id, u.tenantId, u.id, b.cardName, JSON.stringify(b.checks), b.note.trim()])
      return true
    })
    if (!ok) return gone(reply, 'Call'); hooks.saved(u.tenantId, req.params.id); return { ok: true }
  })
  app.post<{ Params: { id: string } }>('/api/calls/:id/review/seen', { schema: { params: idParams } }, async req => { const u = me(req); await db.tenant(u.tenantId, q => q('update reviews r set seen_at = now() from calls c where c.id = r.call_id and r.call_id = $1 and c.user_id = $2 and r.seen_at is null', [req.params.id, u.id])); return { ok: true } })

  const admins = 'Only admins can change company settings.'
  app.get('/api/admin/ai', async (req, reply) => me(req).role !== 'admin' ? no(reply, admins) : db.tenant(me(req).tenantId, async q => ({ ...(await q(`select ai_enabled enabled, ai_max_per_day::float "maxPerDay", live_text live, ai_ceiling::float ceiling, (select coalesce(sum(cost), 0)::float from insights where claimed_at > now() - interval '24 hours') + (select coalesce(sum(cost), 0)::float from ai_spend where at > now() - interval '24 hours') "spentToday",
    (select coalesce(sum(cost), 0)::float from insights where claimed_at > now() - interval '30 days') + (select coalesce(sum(cost), 0)::float from ai_spend where at > now() - interval '30 days') "spentMonth",
    (select count(*)::int from insights where status = 'done' and claimed_at > now() - interval '30 days') "doneMonth", (select count(*)::int from insights where status in ('waiting','running')) waiting, (select count(*)::int from insights where status = 'failed') failed from tenants`))[0], connected: !!process.env.ANTHROPIC_API_KEY, liveServer: process.env.LIVE_TEXT === '1' })))
  app.patch<{ Body: { enabled?: boolean; maxPerDay?: number; live?: boolean } }>('/api/admin/ai', { schema: { body: body([], { enabled: bool, maxPerDay: { type: 'number', minimum: 0, maximum: 10000 }, live: bool }, 1) } }, async (req, reply) => {
    const u = me(req), b = req.body; if (u.role !== 'admin') return no(reply, admins)
    await db.tenant(u.tenantId, async q => {
      const c = (await q('select ai_ceiling::float c from tenants'))[0].c; if ((b.maxPerDay ?? 0) > c) throw Object.assign(new Error(`The highest allowed value is $${c} per day.`), { statusCode: 409 })
      await q('update tenants set ai_enabled = coalesce($1, ai_enabled), ai_max_per_day = coalesce($2, ai_max_per_day), live_text = coalesce($3, live_text)', [b.enabled ?? null, b.maxPerDay ?? null, b.live ?? null]); await audit(q, u, 'ai_changed', b)
    }); if (b.live === false) hooks.liveOff(u.tenantId); hooks.reload(u.tenantId); return { ok: true }
  })
}
