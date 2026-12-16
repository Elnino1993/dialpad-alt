import type { FastifyInstance } from 'fastify'
import type { Db, Query, Row } from './db.ts'
import { normalize } from './rules.ts'
import { withQuality } from './quality.ts'
import { maySeeTask, taskRows } from './tasks.ts'

export interface Person { id: string; tenantId: string; name: string; email: string; role: string; /** Runs the whole service, not only this company. */ operator?: boolean; /** What part of the service: owner, support or billing. */ operatorRole?: string | null; /** A supervisor of some departments: the people they may see. */ team?: string[] | null }
/** Whose calls, reviews and tasks this person may see. null means everyone's. What belongs to nobody is open to all. */
export const sees = (u: { id: string; role: string; team?: string[] | null }): string[] | null => u.role === 'agent' ? [u.id] : u.role === 'supervisor' && u.team ? u.team : null
/** The same in SQL: $n is the result of sees(). */
export const maySql = (n: number) => `($${n}::uuid[] is null or coalesce(c.user_id, c.direct_user_id) is null or coalesce(c.user_id, c.direct_user_id) = any($${n}))`
export type Patch = { contacts?: Row[]; activities?: Row[]; callbacks?: Row[]; lists?: Row[]; users?: Row[]; queue?: object[]; parked?: object[]; tasks?: Row[]; reload?: boolean }
export interface Hub { /** The server can ask Claude (ANTHROPIC_API_KEY set). */ ai?: boolean; send(tenantId: string, patch: Patch): void; presence(tenantId: string): Promise<Row[]>; waiting(tenantId: string): object[]; parked(tenantId: string): object[] }

const DAYS = 14
export const OUTCOMES = ['Quote sent', 'Booked', 'Follow up', 'Left voicemail', 'No answer', 'Not interested', 'Wrong number', 'Do not call']
const NOT_REACHED = ['Left voicemail', 'No answer']

// A moving date has no time; noon UTC is the same calendar day everywhere in the US.
const CONTACT = `select c.id, c.name, c.phone, c.email, c.city, c.state, coalesce(c.tz, '') tz, c.move_from "from", c.move_to "to", coalesce(extract(epoch from c.move_date) * 1000 + 43200000, 0)::float "moveDate", c.size, c.stage, c.source,
  coalesce(c.owner_id::text, '') "ownerId", c.notes, exists (select 1 from dnc_entries d where d.phone = c.phone) dnc, exists (select 1 from blocked_callers l where l.phone = c.phone) blocked, (select w.web || '/crm/EntityInfo.do?module=' || c.crm_module || '&id=' || c.crm_id from crm w where c.crm_id is not null) "crmUrl" from contacts c`
const CALL = `select k.id, c.id "contactId", 'call' kind, k.direction dir, extract(epoch from k.started_at)::float * 1000 as at, coalesce(k.user_id, k.direct_user_id) "agentId", coalesce(k.department_id::text, '') "deptId", k.line,
  case when k.direction = 'out' and k.status = 'answered' and k.outcome = 'Left voicemail' then 'voicemail' else k.status end status, k.outcome disposition,
  case when k.answered_at is not null and k.ended_at is not null then extract(epoch from k.ended_at - k.answered_at)::float end secs,
  case when k.direction = 'in' and k.answered_at is not null then extract(epoch from k.answered_at - k.started_at)::float end "waitSecs", r.call_id is not null recorded, (not k.record and r.call_id is null) "notRecorded", k.transferred_from is not null transferred,
  x.status "textState", case when r.kind = 'voicemail' and x.body <> '' then left(x.body, 1000) end as text, y.summary, nullif(y.next_step, '') "nextStep", y.mood, y.score, k.rating, exists (select 1 from reviews w where w.call_id = k.id) reviewed
  from calls k join contacts c on c.phone = k.customer left join recordings r on r.call_id = k.id left join transcripts x on x.call_id = k.id left join insights y on y.call_id = k.id and y.status = 'done' where k.ended_at is not null`
const NOTE = `select n.id, n.contact_id "contactId", 'note' kind, 'out' dir, extract(epoch from n.at)::float * 1000 as at, n.user_id "agentId", '' "deptId", '' line, n.body as text from contact_notes n`
const CALLBACK = `select b.id, b.contact_id "contactId", extract(epoch from b.at)::float * 1000 as at, coalesce(b.department_id::text, '') "deptId", b.reason, b.owner_id "ownerId", b.attempts, b.done_at is not null done, false "textedBack" from callbacks b`
const LIST = `select l.id, l.name, l.script, coalesce(json_agg(i.contact_id order by i.position) filter (where i.contact_id is not null), '[]') "contactIds", coalesce(json_agg(i.contact_id order by i.position) filter (where i.done), '[]') done
  from call_lists l left join call_list_items i on i.list_id = l.id`
const LIST_END = ' group by l.id order by l.created_at desc'

/** Agents see their own calls and calls nobody took. Supervisors see their people or everyone, admins everything. */
export const mayHear = (u: Person, a: Row) => { const s = sees(u); return a.kind !== 'call' || !s || !a.agentId || s.includes(a.agentId) }

export const contactName = (phone: string) => phone === 'anonymous' ? 'Hidden number' : phone.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, '($1) $2-$3')
export const ensureContact = (q: Query, tenantId: string, phone: string) => q('insert into contacts (tenant_id, name, phone) values ($1,$2,$3) on conflict (tenant_id, phone) do nothing', [tenantId, contactName(phone), phone])

/** Runs in the same transaction that closes the call, so a missed customer can never be forgotten. */
export async function trackCallback(q: Query, c: { tenantId: string; dir: string; customer: string; status: string; callId: string; userId?: string }) {
  const contact = (await q('select id from contacts where phone = $1', [c.customer]))[0]?.id
  if (!contact) return
  if (c.dir === 'out') { if (c.status !== 'cancelled') await q('update callbacks set attempts = attempts + 1, owner_id = coalesce(owner_id, $2) where contact_id = $1 and done_at is null', [contact, c.userId ?? null]) }
  else if (c.status === 'answered') await q('update callbacks set done_at = now() where contact_id = $1 and done_at is null', [contact])
  else if (['missed', 'abandoned', 'voicemail', 'callback'].includes(c.status) && c.customer !== 'anonymous') await q(`insert into callbacks (tenant_id, contact_id, department_id, reason, owner_id) select $1, $2, department_id, $3, direct_user_id from calls where id = $4
    on conflict (tenant_id, contact_id) where done_at is null do update set reason = case when excluded.reason in ('voicemail', 'callback') then excluded.reason else callbacks.reason end, owner_id = coalesce(callbacks.owner_id, excluded.owner_id)`, [c.tenantId, contact, c.status, c.callId])
}
export const callRows = async (q: Query, ids: string[]) => withQuality(q, await q(CALL + ' and k.id = any($1)', [ids]))
export const contactRows = (q: Query, ids: string[]) => q(CONTACT + ' where c.id = any($1)', [ids])
/** Everything on screen that one finished call can change. */
export async function callPatch(q: Query, callId: string): Promise<Patch> {
  const activities = await withQuality(q, await q(CALL + ' and k.id = $1', [callId])), id = activities[0]?.contactId
  return id ? { activities, contacts: await q(CONTACT + ' where c.id = $1', [id]), callbacks: await q(CALLBACK + ' where b.contact_id = $1 order by b.at desc limit 5', [id]), tasks: await taskRows(q, 'where t.call_id = $1 or (t.contact_id = $2 and t.done_at is null)', [callId, id]) } : {}
}

const str = (maxLength: number, minLength = 0) => ({ type: 'string', maxLength, minLength }), uuid = { type: 'string', format: 'uuid' }, bool = { type: 'boolean' }
const body = (required: string[], properties: object) => ({ type: 'object', additionalProperties: false, required, properties }), idParams = { type: 'object', properties: { id: uuid } }
const FIELDS: Record<string, string> = { name: 'name', email: 'email', city: 'city', state: 'state', tz: 'tz', from: 'move_from', to: 'move_to', moveDate: 'move_date', size: 'size', stage: 'stage', source: 'source', ownerId: 'owner_id', notes: 'notes' }
const TZ = ['', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu']

export function crmRoutes(app: FastifyInstance, db: Db, hub: Hub) {
  const me = (r: { user?: Person }) => r.user!
  app.get('/api/state', async req => {
    const u = me(req), users = await hub.presence(u.tenantId)
    return db.tenant(u.tenantId, async q => ({
      company: (await q('select name, md5(logo) logo, ai_enabled and live_text and $1 "liveAi" from tenants', [!!hub.ai]))[0], offices: await q('select id, name from offices order by name'), tasks: (await taskRows(q, "where t.done_at is null or t.done_at > now() - interval '7 days' order by t.due_at")).filter(x => maySeeTask(u, x)), me: u, users, queue: hub.waiting(u.tenantId), parked: hub.parked(u.tenantId), former: await q('select id, name from users where not active'),
      depts: await q(`select d.id, d.name, d.ring_seconds "ringSecs", case d.ring_mode when 'all' then 'Everyone at once' when 'idle' then 'Longest free first' when 'turn' then 'In turn' else 'Fixed order' end ring, 'Voicemail + callback' fallback, 'Always open' hours, true recording, '' greeting, false "textBack", coalesce(d.extension, '') extension, coalesce((select e164 from numbers n where n.department_id = d.id and n.active and not n.local_pool order by e164 limit 1), '') number,
        coalesce((select json_agg(m.user_id) from department_members m where m.department_id = d.id), '[]') "memberIds" from departments d order by d.name`),
      numbers: await q(`select n.e164 id, n.e164 number, '' city, case when n.e164 ~ '^\\+18(00|33|44|55|66|77|88)' then 'Toll-free' else 'Local' end as type, case n.carrier when 'bulkvs' then 'BulkVS' else 'Telnyx' end carrier,
        case when n.local_pool then 'Local presence pool' else coalesce(d.name, p.name, '') end assigned, n.user_id "ownerId", 'Not registered' sms, false e911, 'Active' state from numbers n left join departments d on d.id = n.department_id left join users p on p.id = n.user_id where n.active and not n.rooms order by n.local_pool, n.e164`),
      contacts: await q(CONTACT + ' order by c.created_at desc limit 5000'),
      activities: [...await withQuality(q, (await q(CALL + ` and k.started_at > now() - interval '${DAYS} days' order by k.started_at desc`)).filter(a => mayHear(u, a))), ...await q(NOTE + ` where n.at > now() - interval '${DAYS} days' order by n.at desc`)],
      callbacks: await q(CALLBACK + " where b.done_at is null or b.at > now() - interval '7 days' order by b.at desc"), lists: await q(LIST + LIST_END),
    }))
  })
  const contact = (q: Query, id: string) => q(CONTACT + ' where c.id = $1', [id])

  app.post<{ Body: { contacts: { name: string; phone: string }[] } }>('/api/contacts', { bodyLimit: 1_048_576, schema: { body: body(['contacts'], { contacts: { type: 'array', minItems: 1, maxItems: 5000, items: body(['name', 'phone'], { name: str(120, 1), phone: str(30) }) } }) } }, async req => {
    const u = me(req), good = req.body.contacts.map(c => ({ name: c.name.trim(), phone: normalize(c.phone) })).filter(c => c.name && c.phone)
    const added = await db.tenant(u.tenantId, async q => {
      const ids = (await q(`insert into contacts (tenant_id, name, phone, owner_id, source) select $1, x.name, x.phone, $2, 'Added by hand' from json_to_recordset($3) x(name text, phone text) on conflict (tenant_id, phone) do nothing returning id`, [u.tenantId, u.id, JSON.stringify(good)])).map(r => r.id)
      return ids.length ? q(CONTACT + ' where c.id = any($1)', [ids]) : []
    })
    if (added.length) hub.send(u.tenantId, { contacts: added })
    return { added: added.length, skipped: req.body.contacts.length - added.length, contacts: added }
  })
  app.patch<{ Params: { id: string }; Body: Record<string, unknown> }>('/api/contacts/:id', { schema: { params: idParams, body: { ...body([], { name: str(120, 1), email: str(200), city: str(80), state: str(40), tz: { enum: TZ }, from: str(120), to: str(120), moveDate: { type: 'number', minimum: 0, maximum: 4e12 }, size: str(60), stage: { enum: ['New', 'Quoted', 'Booked', 'Lost'] }, source: str(80), ownerId: { anyOf: [uuid, { const: '' }] }, notes: str(4000), dnc: bool, blocked: bool }), minProperties: 1 } } }, async (req, reply) => {
    const u = me(req), { dnc, blocked, ...rest } = req.body, id = req.params.id
    if (blocked === false && u.role === 'agent') return reply.code(403).send({ code: 'role', message: 'Only a supervisor can unblock a caller.' })
    if (dnc === false && u.role === 'agent') return reply.code(403).send({ code: 'role', message: 'Only a supervisor can remove a number from the do-not-call list.' })
    const rows = await db.tenant(u.tenantId, async q => {
      const keys = Object.keys(rest).filter(k => FIELDS[k])
      if (keys.length) await q(`update contacts set ${keys.map((k, i) => `${FIELDS[k]} = $${i + 2}`).join(', ')} where id = $1`, [id, ...keys.map(k => k === 'moveDate' ? (rest[k] ? new Date(rest[k] as number).toISOString().slice(0, 10) : null) : k === 'ownerId' || k === 'tz' ? rest[k] || null : rest[k])])
      const c = (await contact(q, id))[0]
      if (c && blocked !== undefined && c.blocked !== blocked && c.phone !== 'anonymous') {
        if (blocked) await q('insert into blocked_callers (tenant_id, phone, created_by) values ($1,$2,$3) on conflict do nothing', [u.tenantId, c.phone, u.id]); else await q('delete from blocked_callers where phone = $1', [c.phone])
        await q('insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,$3,$4)', [u.tenantId, u.id, blocked ? 'caller_blocked' : 'caller_unblocked', JSON.stringify({ phone: c.phone })])
      }
      if (c && dnc !== undefined && c.dnc !== dnc) {
        if (dnc) await q("insert into dnc_entries (tenant_id, phone, reason, created_by) values ($1,$2,'marked by hand',$3) on conflict do nothing", [u.tenantId, c.phone, u.id]); else await q('delete from dnc_entries where phone = $1', [c.phone])
        await q('insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,$3,$4)', [u.tenantId, u.id, dnc ? 'dnc_added' : 'dnc_removed', JSON.stringify({ phone: c.phone })])
      }
      return contact(q, id)
    })
    if (!rows.length) return reply.code(404).send({ code: 'contact', message: 'Contact not found.' })
    hub.send(u.tenantId, { contacts: rows }); return rows[0]
  })
  app.post<{ Params: { id: string }; Body: { text: string } }>('/api/contacts/:id/notes', { schema: { params: idParams, body: body(['text'], { text: str(4000, 1) }) } }, async (req, reply) => {
    const u = me(req), rows = await db.tenant(u.tenantId, async q => { if (!(await contact(q, req.params.id)).length) return []; const n = (await q('insert into contact_notes (tenant_id, contact_id, user_id, body) values ($1,$2,$3,$4) returning id', [u.tenantId, req.params.id, u.id, req.body.text]))[0].id; return q(NOTE + ' where n.id = $1', [n]) })
    if (!rows.length) return reply.code(404).send({ code: 'contact', message: 'Contact not found.' })
    hub.send(u.tenantId, { activities: rows }); return rows[0]
  })
  app.patch<{ Params: { id: string }; Body: { ownerId?: string; done?: boolean } }>('/api/callbacks/:id', { schema: { params: idParams, body: { ...body([], { ownerId: { anyOf: [uuid, { const: '' }] }, done: bool }), minProperties: 1 } } }, async (req, reply) => {
    const u = me(req), b = req.body
    const rows = await db.tenant(u.tenantId, async q => {
      if (b.ownerId !== undefined) await q('update callbacks set owner_id = $2 where id = $1', [req.params.id, b.ownerId || null])
      if (b.done) await q('update callbacks set done_at = coalesce(done_at, now()) where id = $1', [req.params.id])
      // The customer may have called again meanwhile; then that newer callback stays the open one.
      if (b.done === false) await q('update callbacks b set done_at = null where id = $1 and not exists (select 1 from callbacks o where o.contact_id = b.contact_id and o.done_at is null)', [req.params.id])
      return q(CALLBACK + ' where b.id = $1', [req.params.id])
    })
    if (!rows.length) return reply.code(404).send({ code: 'callback', message: 'Callback not found.' })
    hub.send(u.tenantId, { callbacks: rows }); return rows[0]
  })
  app.post<{ Body: { name: string; script: string; contactIds: string[] } }>('/api/lists', { bodyLimit: 1_048_576, schema: { body: body(['name', 'script', 'contactIds'], { name: str(120, 1), script: str(2000), contactIds: { type: 'array', minItems: 1, maxItems: 5000, uniqueItems: true, items: uuid } }) } }, async req => {
    const u = me(req), rows = await db.tenant(u.tenantId, async q => {
      const id = (await q('insert into call_lists (tenant_id, name, script) values ($1,$2,$3) returning id', [u.tenantId, req.body.name, req.body.script]))[0].id
      await q('insert into call_list_items (tenant_id, list_id, contact_id, position) select $1, $2, c.id, x.n from unnest($3::uuid[]) with ordinality x(id, n) join contacts c on c.id = x.id', [u.tenantId, id, req.body.contactIds])
      return q(LIST + ' where l.id = $1' + LIST_END, [id])
    })
    hub.send(u.tenantId, { lists: rows }); return rows[0]
  })
  app.post<{ Params: { id: string }; Body: { contactId: string } }>('/api/lists/:id/done', { schema: { params: idParams, body: body(['contactId'], { contactId: uuid }) } }, async req => {
    const u = me(req), rows = await db.tenant(u.tenantId, async q => { await q('update call_list_items set done = true where list_id = $1 and contact_id = $2', [req.params.id, req.body.contactId]); return q(LIST + ' where l.id = $1' + LIST_END, [req.params.id]) })
    hub.send(u.tenantId, { lists: rows }); return { ok: true }
  })
  app.post<{ Params: { id: string }; Body: { outcome: string; note?: string } }>('/api/calls/:id/outcome', { schema: { params: idParams, body: body(['outcome'], { outcome: { enum: OUTCOMES }, note: str(2000) }) } }, async (req, reply) => {
    const u = me(req), { outcome, note } = req.body
    const patch = await db.tenant(u.tenantId, async (q): Promise<Patch | null> => {
      const c = (await q('update calls set outcome = $2, note = $3 where id = $1 and user_id = $4 returning customer, status', [req.params.id, outcome, note ?? null, u.id]))[0]
      if (!c) return null
      const id = (await q('select id from contacts where phone = $1', [c.customer]))[0]?.id
      if (outcome === 'Do not call' && normalize(c.customer)) {
        await q("insert into dnc_entries (tenant_id, phone, reason, created_by) values ($1,$2,'customer asked on a call',$3) on conflict do nothing", [u.tenantId, c.customer, u.id])
        await q("insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,'dnc_added',$3)", [u.tenantId, u.id, JSON.stringify({ phone: c.customer, call: req.params.id })])
      }
      if (!id) return {}
      if (outcome === 'Booked') await q("update contacts set stage = 'Booked' where id = $1", [id])
      if (outcome === 'Quote sent') await q("update contacts set stage = 'Quoted' where id = $1 and stage = 'New'", [id])
      const notes = note?.trim() ? await q('insert into contact_notes (tenant_id, contact_id, user_id, body) values ($1,$2,$3,$4) returning id', [u.tenantId, id, u.id, note.trim()]) : []
      if (c.status === 'answered' && !NOT_REACHED.includes(outcome)) await q('update callbacks set done_at = now() where contact_id = $1 and done_at is null', [id])
      const lists = await q('update call_list_items set done = true where contact_id = $1 and not done returning list_id', [id]), p = await callPatch(q, req.params.id)
      return { ...p, activities: [...(p.activities ?? []), ...(notes.length ? await q(NOTE + ' where n.id = $1', [notes[0].id]) : [])], ...(lists.length ? { lists: await q(LIST + ' where l.id = any($1)' + LIST_END, [lists.map(l => l.list_id)]) } : {}) }
    })
    if (!patch) return reply.code(404).send({ code: 'call', message: 'Call not found.' })
    hub.send(u.tenantId, patch); return { ok: true }
  })
}
