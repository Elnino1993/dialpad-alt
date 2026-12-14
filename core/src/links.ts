import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { same, sha256, token } from './auth.ts'
import { contactName, type Person } from './crm.ts'
import type { Db, Query } from './db.ts'
import { callInfo, webhookProblem } from './outbox.ts'
import { normalize } from './rules.ts'
import type { Vault } from './totp.ts'
import { authUrl, exchange, revoke, zohoApp } from './zoho.ts'

const EVENTS = ['call.started', 'call.finished', 'call.updated'], COOKIE = '__Host-sy-crm'
const uuid = { type: 'string', format: 'uuid' }, idParams = { type: 'object', properties: { id: uuid } }, str = (maxLength: number, minLength = 1) => ({ type: 'string', maxLength, minLength })
const body = (required: string[], properties: object) => ({ type: 'object', additionalProperties: false, required, properties, minProperties: 1 })
interface Cfg { origin: string; vault: Vault; recordingsDir: string; reload(tenantId: string): void; get?: typeof fetch }

/** Admin pages: keys, webhooks, CRM. */
export function linkRoutes(root: FastifyInstance, db: Db, cfg: Cfg) {
  const states = new Map<string, { user: Person; until: number }>(), redirect = cfg.origin + '/api/crm/zoho/callback'
  const audit = (q: Query, u: Person, action: string, detail: object) => q('insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,$3,$4)', [u.tenantId, u.id, action, JSON.stringify(detail)])
  root.register(async app => {
    app.addHook('preHandler', async (req, reply) => { if (req.user?.role !== 'admin') return reply.code(403).send({ code: 'role', message: 'Only admins can change company settings.' }) })
    const me = (r: { user?: Person }) => r.user!, bad = (reply: FastifyReply, message: string, code = 400) => reply.code(code).send({ code: 'request', message })
    app.get('/api/admin/links', async req => db.tenant(me(req).tenantId, async q => ({
      keys: await q('select id, name, hint, can_write "canWrite", created_at at, used_at "usedAt" from api_keys order by created_at desc'),
      webhooks: await q(`select w.id, w.url, w.events, w.active, w.problem, (select count(*)::int from outbox o where o.webhook_id = w.id and o.status = 'waiting') waiting, (select count(*)::int from outbox o where o.webhook_id = w.id and o.status = 'failed') failed from webhooks w order by created_at`),
      crm: (await q(`select provider, status, create_leads "createLeads", connected_at at, (select count(*)::int from outbox where webhook_id is null and status = 'waiting') waiting, (select count(*)::int from outbox where webhook_id is null and status = 'failed') failed, (select error from outbox where webhook_id is null and error is not null order by id desc limit 1) problem from crm`))[0] ?? null,
      zohoReady: !!zohoApp(), origin: cfg.origin,
    })))
    app.post<{ Body: { name: string; canWrite: boolean } }>('/api/admin/keys', { schema: { body: body(['name', 'canWrite'], { name: str(80), canWrite: { type: 'boolean' } }) } }, async req => {
      const u = me(req), key = 'sy_' + token(); await db.tenant(u.tenantId, async q => { await q('insert into api_keys (tenant_id, name, hint, hash, can_write, created_by) values ($1,$2,$3,$4,$5,$6)', [u.tenantId, req.body.name.trim(), key.slice(0, 7) + '…' + key.slice(-4), sha256(key), req.body.canWrite, u.id]); await audit(q, u, 'api_key_created', { name: req.body.name }) }); return { key }
    })
    app.delete<{ Params: { id: string } }>('/api/admin/keys/:id', { schema: { params: idParams } }, async (req, reply) => { const u = me(req), r = await db.tenant(u.tenantId, async q => { const x = (await q('delete from api_keys where id = $1 returning name', [req.params.id]))[0]; if (x) await audit(q, u, 'api_key_deleted', { name: x.name }); return x }); return r ? { ok: true } : bad(reply, 'Key not found.', 404) })

    const events = { type: 'array', minItems: 1, uniqueItems: true, items: { enum: EVENTS } }
    app.post<{ Body: { url: string; events: string[] } }>('/api/admin/webhooks', { schema: { body: body(['url', 'events'], { url: str(500), events }) } }, async (req, reply) => {
      const u = me(req), problem = webhookProblem(req.body.url); if (problem) return bad(reply, problem); const secret = 'whsec_' + randomBytes(24).toString('base64url')
      const r = await db.tenant(u.tenantId, async q => { if ((await q('select count(*)::int n from webhooks'))[0].n >= 10) return null; const x = (await q('insert into webhooks (tenant_id, url, secret, events) values ($1,$2,$3,$4) returning id', [u.tenantId, req.body.url, cfg.vault.seal(Buffer.from(secret)), req.body.events]))[0]; await audit(q, u, 'webhook_added', { url: new URL(req.body.url).host }); return x })
      return r ? { id: r.id, secret } : bad(reply, 'Ten webhooks are the most a company can have.', 409)
    })
    app.patch<{ Params: { id: string }; Body: { active?: boolean; events?: string[] } }>('/api/admin/webhooks/:id', { schema: { params: idParams, body: body([], { active: { type: 'boolean' }, events }) } }, async (req, reply) => { const u = me(req), r = await db.tenant(u.tenantId, async q => { const x = (await q('update webhooks set active = coalesce($2, active), events = coalesce($3, events), problem = null where id = $1 returning url', [req.params.id, req.body.active ?? null, req.body.events ?? null]))[0]; if (x) await audit(q, u, 'webhook_changed', { url: new URL(x.url).host }); return x }); return r ? { ok: true } : bad(reply, 'Webhook not found.', 404) })
    app.delete<{ Params: { id: string } }>('/api/admin/webhooks/:id', { schema: { params: idParams } }, async (req, reply) => { const u = me(req), r = await db.tenant(u.tenantId, async q => { const x = (await q('delete from webhooks where id = $1 returning url', [req.params.id]))[0]; if (x) await audit(q, u, 'webhook_deleted', { url: new URL(x.url).host }); return x }); return r ? { ok: true } : bad(reply, 'Webhook not found.', 404) })
    app.post<{ Params: { id: string } }>('/api/admin/webhooks/:id/test', { schema: { params: idParams } }, async (req, reply) => (await db.tenant(me(req).tenantId, q => q("insert into outbox (tenant_id, event, webhook_id) select tenant_id, 'test', id from webhooks where id = $1 and active returning id", [req.params.id]))).length ? { ok: true } : bad(reply, 'Switch this webhook on first.', 409))

    app.post('/api/crm/zoho/start', async (req, reply) => {
      const app = zohoApp(); if (!app) return bad(reply, 'The system operator has to register this server with Zoho first.', 409)
      for (const [k, v] of states) if (v.until < Date.now()) states.delete(k)
      const state = token(); states.set(state, { user: me(req), until: Date.now() + 600_000 })
      // Coming back from Zoho, the browser does not send the normal session cookie. This one proves that the same browser started it.
      return reply.setCookie(COOKIE, state, { path: '/', httpOnly: true, secure: true, sameSite: 'lax', maxAge: 600 }).send({ url: authUrl(app, redirect, state) })
    })
    app.patch<{ Body: { createLeads: boolean } }>('/api/crm', { schema: { body: body(['createLeads'], { createLeads: { type: 'boolean' } }) } }, async req => { const u = me(req); await db.tenant(u.tenantId, async q => { await q('update crm set create_leads = $1', [req.body.createLeads]); await audit(q, u, 'crm_changed', { leads: req.body.createLeads }) }); return { ok: true } })
    app.post('/api/crm/retry', async req => { await db.tenant(me(req).tenantId, q => q("update outbox set status = 'waiting', attempts = 0, next_at = now() where webhook_id is null and status = 'failed' and not exists (select 1 from outbox o where o.call_id = outbox.call_id and o.event = outbox.event and o.webhook_id is null and o.status = 'waiting')")); return { ok: true } })
    app.delete('/api/crm', async req => {
      const u = me(req), old = await db.tenant(u.tenantId, async q => { const x = (await q('delete from crm returning accounts, token'))[0]; if (x) { await q('update contacts set crm_id = null, crm_module = null, crm_checked_at = null where crm_checked_at is not null'); await q("update outbox set status = 'failed', error = 'disconnected' where webhook_id is null and status = 'waiting'"); await audit(q, u, 'crm_disconnected', {}) } return x })
      if (old) await revoke(old.accounts, cfg.vault.open(old.token).toString(), cfg.get).catch(e => console.error('crm: revoke', e.message)); cfg.reload(u.tenantId); return { ok: true }
    })
  })
  // Reached by a redirect from Zoho, so without a session. Listed in OPEN.
  root.get<{ Querystring: { code?: string; state?: string; location?: string; error?: string } }>('/api/crm/zoho/callback', { schema: { querystring: { type: 'object', properties: { code: str(500), state: str(100), location: str(10), error: str(100) } } } }, async (req, reply) => {
    const back = (r: string) => reply.clearCookie(COOKIE, { path: '/', secure: true }).redirect('/app.html#/admin/crm/' + r), { code, state = '', location = 'us' } = req.query, s = states.get(state), app = zohoApp(); states.delete(state)
    if (!code || !s || s.until < Date.now() || !app || !same(req.cookies[COOKIE] ?? '', state)) return back(req.query.error ? 'declined' : 'expired')
    try {
      const z = await exchange(app, code, location, redirect, cfg.get)
      await db.tenant(s.user.tenantId, async q => {
        if (!(await q("select 1 from users where id = $1 and active and role = 'admin'", [s.user.id])).length) throw new Error('no longer an admin')
        await q("insert into crm (tenant_id, provider, token, accounts, web, connected_by) values ($1,'zoho',$2,$3,$4,$5) on conflict (tenant_id) do update set token = excluded.token, accounts = excluded.accounts, web = excluded.web, connected_by = excluded.connected_by, connected_at = now(), status = 'on'", [s.user.tenantId, cfg.vault.seal(Buffer.from(z.refresh)), z.accounts, z.web, s.user.id])
        await q("update outbox set next_at = now() where webhook_id is null and status = 'waiting'"); await audit(q, s.user, 'crm_connected', { name: 'Zoho' })
      }); return back('connected')
    } catch (e) { console.error('crm:', (e as Error).message); return back('failed') }
  })
}

/** For other programs: /api/v1 with "Authorization: Bearer sy_...". A key sees the whole company. */
export function publicApi(root: FastifyInstance, db: Db, cfg: Cfg, contactAdded: (tenantId: string, ids: string[]) => void) {
  root.register(async app => {
    const keys = new WeakMap<object, { id: string; tenantId: string; write: boolean }>(), used = new Map<string, { n: number; until: number }>()
    const fail = (reply: FastifyReply, code: number, kind: string, message: string) => reply.code(code).send({ code: kind, message })
    app.addHook('preHandler', async (req, reply) => {
      const m = /^Bearer (sy_[\w-]{43})$/.exec(req.headers.authorization ?? ''), k = m && (await db.system('select * from api_key_lookup($1)', [sha256(m[1])]))[0]; if (!k) return fail(reply, 401, 'key', 'The API key is missing or wrong.')
      const now = Date.now(), u = used.get(k.id); if (u && u.until > now) { if (++u.n > 120) return fail(reply.header('retry-after', Math.ceil((u.until - now) / 1000)), 429, 'rate', 'At most 120 requests per minute.') } else used.set(k.id, { n: 1, until: now + 60_000 })
      if (req.method !== 'GET' && !k.can_write) return fail(reply, 403, 'scope', 'This key can only read.'); keys.set(req, { id: k.id, tenantId: k.tenant_id, write: k.can_write })
    })
    const tenant = (r: object) => keys.get(r)!.tenantId
    app.get<{ Querystring: { since?: string; until?: string; phone?: string; cursor?: string; limit?: string } }>('/api/v1/calls', { schema: { querystring: { type: 'object', additionalProperties: false, properties: { since: { type: 'string', format: 'date-time' }, until: { type: 'string', format: 'date-time' }, phone: str(30), cursor: { ...str(80), pattern: '^[0-9TZ:.-]+_[0-9a-f-]{36}$' }, limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|100)$' } } } } }, async (req, reply) => {
      const p = req.query, phone = p.phone ? normalize(p.phone) : null, n = Number(p.limit ?? 50), [at, id] = p.cursor?.split('_') ?? []; if (p.phone && !phone) return fail(reply, 400, 'request', 'phone is not a US number.')
      const rows = await db.tenant(tenant(req), q => callInfo(q, `where k.ended_at is not null and ($1::timestamptz is null or k.started_at >= $1) and ($2::timestamptz is null or k.started_at < $2) and ($3::text is null or k.customer = $3) and ($4::timestamptz is null or (date_trunc('milliseconds', k.started_at), k.id) < ($4, $5::uuid)) order by date_trunc('milliseconds', k.started_at) desc, k.id desc limit $6`, [p.since ?? null, p.until ?? null, phone, at ?? null, id ?? null, n + 1], cfg.origin)), more = rows.length > n, data = rows.slice(0, n), end = data.at(-1)
      return { data, next: more && end ? `${end.startedAt}_${end.id}` : null }
    })
    app.get<{ Params: { id: string } }>('/api/v1/calls/:id', { schema: { params: idParams } }, async (req, reply) => {
      const r = await db.tenant(tenant(req), async q => { const c = (await callInfo(q, 'where k.id = $1', [req.params.id], cfg.origin))[0]; return c && { ...c, text: (await q("select lines from transcripts where call_id = $1 and status = 'done'", [req.params.id]))[0]?.lines ?? null } }); return r ?? fail(reply, 404, 'call', 'Call not found.')
    })
    app.get<{ Params: { id: string } }>('/api/v1/calls/:id/recording', { schema: { params: idParams } }, async (req, reply) => {
      const r = (await db.tenant(tenant(req), async q => { const x = await q('select path from recordings where call_id = $1', [req.params.id]); if (x.length) await q("insert into audit_log (tenant_id, action, detail) values ($1,'recording_opened',$2)", [tenant(req), JSON.stringify({ call: req.params.id, key: keys.get(req)!.id })]); return x }))[0]
      const dir = path.resolve(cfg.recordingsDir), file = r && path.resolve(dir, r.path), s = file?.startsWith(dir + path.sep) ? await stat(file).catch(() => null) : null; if (!s) return fail(reply, 404, 'recording', 'This recording is not available.')
      return reply.headers({ 'content-type': 'audio/wav', 'content-length': s.size }).send(createReadStream(file!))
    })
    app.get<{ Querystring: { phone: string } }>('/api/v1/contacts', { schema: { querystring: { type: 'object', additionalProperties: false, required: ['phone'], properties: { phone: str(30) } } } }, async (req, reply) => { const phone = normalize(req.query.phone); if (!phone) return fail(reply, 400, 'request', 'phone is not a US number.'); return { data: await db.tenant(tenant(req), q => q('select id, name, phone, email, stage, notes, exists (select 1 from dnc_entries d where d.phone = c.phone) "doNotCall" from contacts c where phone = $1', [phone])) } })
    app.post<{ Body: { contacts: { phone: string; name?: string; email?: string }[] } }>('/api/v1/contacts', { bodyLimit: 524_288, schema: { body: body(['contacts'], { contacts: { type: 'array', minItems: 1, maxItems: 500, items: { type: 'object', additionalProperties: false, required: ['phone'], properties: { phone: str(30), name: str(120, 0), email: str(200, 0) } } } }) } }, async req => {
      const t = tenant(req), good = [...new Map(req.body.contacts.map(c => ({ phone: normalize(c.phone), name: c.name?.trim() ?? '', email: c.email?.trim() ?? '' })).filter(c => c.phone).map(c => [c.phone!, { ...c, name: c.name || null, fallback: contactName(c.phone!) }])).values()]
      // Existing people keep what colleagues wrote; only empty fields and automatic names are filled in.
      const rows = await db.tenant(t, q => q(`insert into contacts (tenant_id, name, phone, email, source) select $1, coalesce(x.name, x.fallback), x.phone, x.email, 'API' from json_to_recordset($2) x(name text, fallback text, phone text, email text)
        on conflict (tenant_id, phone) do update set name = case when contacts.name ~ '^\\([0-9]{3}\\) [0-9]{3}-[0-9]{4}$' then excluded.name else contacts.name end, email = case when contacts.email = '' then excluded.email else contacts.email end returning id, phone, name`, [t, JSON.stringify(good)]))
      contactAdded(t, rows.map(r => r.id)); return { data: rows, skipped: req.body.contacts.length - rows.length }
    })
  })
}
