import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import cookie from '@fastify/cookie'
import { adminRoutes, inviteRoutes } from './admin.ts'
import { PlanLimit } from './billing/caps.ts'
import type { Payments } from './billing/payments.ts'
import { planRoutes } from './billing/plans.ts'
import { billingRoutes } from './billing/routes.ts'
import { signupRoutes } from './billing/signup.ts'
import { webhookRoutes } from './billing/webhook.ts'
import { boardRoutes } from './board.ts'
import { checkPassword, COOKIE, NOT_FOUND, same, sha256, SipLogins, token, turn } from './auth.ts'
import { deviceRoutes } from './devices.ts'
import { CallError, sipUser, type Calls, type CallView, type MonitorMode, type MonitorView } from './calls.ts'
import { coachRoutes } from './coach.ts'
import { hintRoutes } from './live/hints.ts'
import type { LiveLine } from './live/hear.ts'
import { suggestRoutes } from './live/suggest.ts'
import type { Suggest } from './insight.ts'
import type { Db } from './db.ts'
import { linkRoutes, publicApi } from './links.ts'
import { lineRoutes } from './line.ts'
import { soundRoutes } from './sounds.ts'
import { maySeeTask, taskRoutes, taskRows } from './tasks.ts'
import { textRoutes } from './text.ts'
import type { Speak } from './voice.ts'
import { Tickets, totpRoutes, Vault, verifySecond } from './totp.ts'
import { checks, watchEnv, type Status } from './watch.ts'
import { callPatch, contactRows, crmRoutes, mayHear, maySql, sees, type Patch, type Person } from './crm.ts'
import { ownerRoutes } from './owner.ts'
import { e911Routes } from './e911.ts'
import { publicDocumentRoutes, termsRoutes } from './terms.ts'
import { portingMail, portingRoutes } from './porting.ts'
import { tendlcMail, tendlcRoutes } from './tendlc.ts'
import { carrierOrderRoutes, carrierTick } from './carrierWork.ts'
import { leavingRoutes } from './leaving.ts'
import { captureRoutes, type Capture } from './capture.ts'
import { mailer, type Mailer } from './mail.ts'
import { usageRoutes } from './usage.ts'
import { reportRoutes } from './report.ts'
import { qualityRoutes } from './qualityReport.ts'
import { reportScheduleRoutes } from './reports.ts'
import type { Carrier } from './carrier.ts'
import { numberShopRoutes } from './numbers.ts'
import { resetRoutes } from './reset.ts'
import { roomRoutes } from './rooms.ts'
import { isOpen, type Hours } from './rules.ts'

declare module 'fastify' { interface FastifyInstance { /** BulkVS work: 911 records, the orders staff placed, numbers to give back. */ carrierTick(): Promise<{ e911: number; released: number }> } }
export interface WebConfig { origin: string; sipDomain: string; turnHost: string; turnSecret: string; recordingsDir: string; speak: Speak; vault: Vault; /** Null when Stripe is not set up. */ pay?: Payments | null; mail?: Mailer; /** Where disputes are reported. */ operatorMail?: string; /** Null when number buying is not set up. */ carrier?: Carrier | null; /** For tests. */ get?: typeof fetch; /** SIP capture for the operator; without it the routes are not there. */ capture?: Capture; /** Why live text is paused on a call, if it is. */ livePaused?: (callId: string) => string | null; /** The call's live text of the last few minutes, kept only in memory. */ liveRecent?: (callId: string) => LiveLine[]; /** Without it (no ANTHROPIC_API_KEY) the agent gets no suggested answers. */ suggest?: Suggest }
declare module 'fastify' { interface FastifyRequest { user?: Person; totp?: boolean; mustEnroll?: boolean; session?: string } }

const SESSION = 12 * 3600
/** What a person can reach while the company requires a second step they have not set up yet. */
const ENROLL = new Set(['/api/me', '/api/logout', '/api/phone-release', '/api/totp/begin', '/api/totp/confirm',
  // A call that is already running must still be possible to finish when the rule is switched on.
  '/api/events', '/api/wrap-up/done', '/api/calls/:id/hangup', '/api/calls/:id/recording', '/api/calls/:id/outcome', '/api/calls/:id/third/:what'])
/** What an admin can reach while the company is paused for not paying: enough to pay. */
const BILLING = new Set(['/api/me', '/api/logout', '/api/totp/begin', '/api/totp/confirm']), mayPay = (url = '') => BILLING.has(url) || /^\/api\/billing(\/|$)/.test(url)
/** Stripe signs its events instead of sending a session or our origin. */
const STRIPE = '/stripe/webhook'
/** The only addresses that work without signing in. */
const OPEN = new Set(['/api/login', '/api/login/code', '/api/health', '/api/invite/check', '/api/invite/accept', '/api/password/forgot', '/api/password/reset', '/api/crm/zoho/callback', '/api/board', '/prov/:key/:file', '/api/plans', '/api/documents', '/api/documents/:kind/:version', '/api/signup/start', '/api/signup/confirm', '/api/signup/checkout', '/api/exports/:token', '/api/exports/:token/recordings/:id', '/api/exports/:token/room-recordings/:id', STRIPE])
/** Other programs. They bring a key instead of a session and have no web page of ours as their origin. */
const isV1 = (url?: string) => !!url?.startsWith('/api/v1/')
const str = (maxLength: number) => ({ type: 'string', maxLength })
const body = (required: string[], properties: object) => ({ type: 'object', additionalProperties: false, required, properties })
const idParams = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } }

export function build(db: Db, calls: Calls, logins: SipLogins, cfg: WebConfig) {
  const app = Fastify({ bodyLimit: 16_384, trustProxy: '127.0.0.1', ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } })
  // away: break or end of shift. wrap: finishing the previous call, so no new calls until the outcome is saved.
  const streams = new Map<string, Set<FastifyReply>>(), who = new Map<string, Person>(), away = new Map<string, 'break' | 'offline'>(), wrap = new Map<string, number>(), shown = new Map<string, { presence: string; since: number }>(), tries = new Map<string, { n: number; until: number }>()
  const write = (id: string, event: string, data: unknown) => streams.get(id)?.forEach(r => r.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
  // One tab or computer per person carries the sound. Otherwise a call could be answered where there is no audio.
  const holder = new Map<string, string>(), tabs = new WeakMap<FastifyReply, string>()
  const hasTab = (id: string, tab?: string) => [...streams.get(id) ?? []].some(r => tabs.get(r) === tab)
  const hold = (id: string, tab: string) => { holder.set(id, tab); write(id, 'phone', { tab }); showPresence(who.get(id)) }
  /** The tab with the phone was closed: another open one takes over. A short pause, because reloading also looks like closing. */
  const handOver = (id: string, tab: string) => setTimeout(() => {
    if (holder.get(id) !== tab || hasTab(id, tab)) return
    holder.delete(id); showPresence(who.get(id)); const next = [...streams.get(id) ?? []].map(r => tabs.get(r)).find(Boolean); if (next) write(id, 'phone', { tab: null, next })
  }, 3000).unref()
  /** What an admin can change while people are signed in: the pause after a call, and whom a supervisor may see. */
  /** Working hours people set for themselves. Outside them department calls skip them, as if they were off shift. */
  const shifts = new Map<string, { hours: Hours; tz: string }>(), offShift = (id: string) => { const s = shifts.get(id); return !!s && !isOpen(s.hours, [], s.tz) }
  const pause = new Map<string, number>(), refresh = async (tenantId: string) => {
    const { secs, teams, hours } = await db.tenant(tenantId, async q => ({ hours: await q('select u.id, u.shift_hours h, coalesce(o.tz, (select tz from tenants)) tz from users u left join offices o on o.id = u.office_id where u.shift_hours is not null'), secs: (await q('select wrap_seconds s from tenants'))[0].s as number, teams: new Map((await q("select u.id, array(select b.user_id from department_members a join department_members b on b.department_id = a.department_id where a.user_id = u.id union select u.id) team from users u where u.role = 'supervisor' and u.team_only")).map(r => [r.id as string, r.team as string[]])) }))
    for (const [id, u] of who) if (u.tenantId === tenantId) shifts.delete(id); for (const h of hours) shifts.set(h.id, { hours: h.h, tz: h.tz })
    pause.set(tenantId, secs * 1000); for (const [id, u] of who) if (u.tenantId === tenantId) who.set(id, { ...u, team: teams.get(id) ?? null })
  }
  const reload = (t: string) => void refresh(t).catch(e => console.error('settings:', e.message)).finally(() => send(t, { reload: true }))
  const wrapping = (id: string) => (wrap.get(id) ?? 0) > Date.now()
  const app_ = (id: string) => !!streams.get(id)?.size && holder.has(id), reachable = (id: string) => calls.canRing(id, app_(id))
  const presenceOf = (id: string) => {
    const now = calls.current(id), presence = now?.mine || (now?.guest && now.state === 'active') || calls.monitorOf(id) || calls.inRoom(id) ? 'on-call' : !reachable(id) ? 'offline' : away.get(id) ?? (offShift(id) ? 'offline' : wrapping(id) ? 'wrap-up' : 'available'), old = shown.get(id)
    if (old?.presence !== presence) shown.set(id, { presence, since: Date.now() })
    return shown.get(id)!
  }
  const send = (tenantId: string, patch: Patch) => { for (const [id, u] of who) if (u.tenantId === tenantId && streams.get(id)?.size) write(id, 'patch', patch.activities || patch.tasks ? { ...patch, ...(patch.activities ? { activities: patch.activities.filter(a => mayHear(u, a)) } : {}), ...(patch.tasks ? { tasks: patch.tasks.map(t => maySeeTask(u, t) ? t : { id: t.id, gone: true }) } : {}) } : patch) }
  const showPresence = (u?: Person) => { if (u) send(u.tenantId, { users: [{ id: u.id, ...presenceOf(u.id) }] }) }
  calls.setApp(app_)
  calls.setOnline(id => reachable(id) && !away.has(id) && !offShift(id) && !wrapping(id))
  calls.setPresent(id => reachable(id) && !away.has(id) && !offShift(id))
  calls.on('desk', (tenantId: string, userId: string) => showPresence(who.get(userId) ?? { id: userId, tenantId, name: '', email: '', role: 'agent' }))
  // A shift begins and ends without anybody clicking, so the screens are told once a minute.
  const tick = setInterval(() => { for (const u of who.values()) if (streams.get(u.id)?.size && shifts.has(u.id)) showPresence(u) }, 60_000); tick.unref()
  calls.on('queue', (tenantId: string) => send(tenantId, { queue: calls.waiting(tenantId) }))
  calls.on('parked', (tenantId: string) => send(tenantId, { parked: calls.parkedOf(tenantId) }))
  // Whoever parks a call is not finished with a customer, so there is nothing to write down yet.
  calls.on('call', (id: string, c: CallView) => { if (c.state === 'ended' && c.mine && c.status !== 'parked' && streams.get(id)?.size) { const ms = pause.get(who.get(id)?.tenantId ?? '') ?? 180_000; wrap.set(id, Date.now() + ms); setTimeout(() => showPresence(who.get(id)), ms + 50).unref() } write(id, 'call', c); showPresence(who.get(id)) })
  /** Someone who starts listening, or opens the app during a call, gets its recent lines and learns whether live text is paused or off. */
  const catchUp = (id: string, callId: string) => {
    if (!calls.audience(callId).includes(id)) return
    for (const l of cfg.liveRecent?.(callId) ?? []) write(id, 'live', l)
    const reason = calls.liveCall(callId)?.liveOff ? 'off' : cfg.livePaused?.(callId); if (reason) write(id, 'live-paused', { callId, reason })
  }
  calls.on('monitor', (id: string, m: MonitorView | null) => { write(id, 'monitor', m); showPresence(who.get(id)); if (m?.ready) catchUp(id, m.callId) })
  // Live text: only the agent of the call and the supervisors listening to it, never the whole company.
  calls.on('live', (callId: string, event: string, data: unknown) => { for (const id of calls.audience(callId)) write(id, event, data) })
  // Hints for the agent and alarms for supervisors: only to people of the call's company.
  calls.on('live-to', (tenantId: string, ids: string[], event: string, data: unknown) => { for (const id of ids) if (who.get(id)?.tenantId === tenantId) write(id, event, data) })
  // Conference rooms: only to people of the room's company who are in it, own it or are admins; each sees it with their own rights.
  calls.on('room', (tenantId: string, view: (u: Person) => unknown) => { for (const [id, u] of who) if (u.tenantId === tenantId && streams.get(id)?.size) { const v = view(u); if (v) write(id, 'room', v) } })
  calls.on('presence', (tenantId: string, userId: string) => { const u = who.get(userId); if (u?.tenantId === tenantId) showPresence(u) })
  calls.on('saved', (tenantId: string, callId: string) => void db.tenant(tenantId, q => callPatch(q, callId)).then(p => send(tenantId, p)).catch(e => console.error('call update:', e.message)))
  app.register(cookie)
  app.setErrorHandler((e: Error & { statusCode?: number; validation?: unknown }, _req, reply) => {
    if (e instanceof CallError) return reply.code(409).send(e.refusal)
    if (e instanceof PlanLimit) return reply.code(403).send({ code: 'plan-limit', message: e.message })
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ code: 'request', message: e.validation ? 'Check the form and try again.' : e.message })
    console.error('request failed:', e.message)
    return reply.code(500).send({ code: 'server', message: 'Something broke on our side. Try again.' })
  })
  app.addHook('onRequest', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    if (req.method !== 'GET' && !isV1(req.routeOptions.url) && req.routeOptions.url !== STRIPE && req.headers.origin !== cfg.origin) return reply.code(403).send({ code: 'origin', message: 'Open the app from its own address.' })
  })
  app.addHook('preHandler', async (req: FastifyRequest, reply) => {
    if (OPEN.has(req.routeOptions.url ?? '') || isV1(req.routeOptions.url)) return
    const t = req.cookies[COOKIE], u = t && (await db.system('select * from session_lookup($1)', [sha256(t)]))[0]
    if (!u) return reply.code(401).send({ code: 'signin', message: 'Sign in again.' })
    req.session = t; req.totp = u.totp; req.mustEnroll = u.must_enroll
    req.user = { id: u.user_id, tenantId: u.tenant_id, name: u.name, email: u.email, role: u.role, operator: u.operator, operatorRole: u.operator_role, team: u.team }
    if (u.must_enroll && !ENROLL.has(req.routeOptions.url ?? '')) return reply.code(403).send({ code: 'enroll', message: 'Your company requires a second sign-in step. Reload the page to set it up.' })
    if (u.billing_suspended && !mayPay(req.routeOptions.url)) return reply.code(403).send({ code: 'billing', message: 'Your company’s payment is overdue. Open Billing to pay.' })
  })

  app.get('/api/health', async () => { await db.system('select 1'); return { ok: true } })
  app.post<{ Body: { email: string; password: string } }>('/api/login', { schema: { body: body(['email', 'password'], { email: str(200), password: str(200) }) } }, async (req, reply) => {
    const now = Date.now(), keys = ['ip:' + req.ip, 'mail:' + req.body.email.toLowerCase()]
    if (tries.size > 10_000) for (const [k, v] of tries) if (v.until < now) tries.delete(k)
    if (keys.some(k => { const t = tries.get(k); return t && t.until > now && t.n >= 8 })) return reply.code(429).send({ code: 'wait', message: 'Too many attempts. Try again in 15 minutes.' })
    // Counted before the slow check, so a burst of parallel guesses is limited too.
    for (const k of keys) { const t = tries.get(k); tries.set(k, { n: t && t.until > now ? t.n + 1 : 1, until: now + 900_000 }) }
    const u = (await db.system('select * from login_lookup($1)', [req.body.email]))[0]
    if (!await checkPassword(req.body.password, u?.password_hash)) return reply.code(401).send({ code: 'login', message: 'Email or password is wrong.' })
    if (u.closed) return reply.code(403).send({ code: 'closed', message: 'Your company’s account is closed. Please contact your phone service provider.' })
    if (u.suspended && !(u.billing_suspended && u.admin)) return reply.code(403).send({ code: 'paused', message: 'Your company’s access is paused. Please contact your phone service provider.' })
    // Wrong passwords stay counted until the whole sign-in succeeds.
    if (u.totp) return { second: tickets.issue(u.user_id, keys[1]) }
    keys.forEach(k => tries.delete(k)); return signIn(reply, u.user_id)
  })
  const tickets = new Tickets(), signIn = async (reply: FastifyReply, userId: string) => {
    const t = token()
    await db.system('select session_create($1,$2,$3)', [sha256(t), userId, new Date(Date.now() + SESSION * 1000)])
    return reply.setCookie(COOKIE, t, { path: '/', httpOnly: true, secure: true, sameSite: 'strict', maxAge: SESSION }).send({ ok: true })
  }
  app.post<{ Body: { second: string; code: string } }>('/api/login/code', { schema: { body: body(['second', 'code'], { second: str(100), code: str(20) }) } }, async (req, reply) => {
    const t = tickets.attempt(req.body.second); if (!t) return reply.code(401).send({ code: 'restart', message: 'Too many attempts or too much time. Start again with your password.' })
    const how = await verifySecond(db, cfg.vault, t.userId, req.body.code); if (!how) return reply.code(401).send({ code: 'login', message: 'This code is not right. Use the newest one from your app, or a recovery code.' })
    tickets.done(req.body.second); tries.delete('ip:' + req.ip); tries.delete(t.key); return signIn(reply, t.userId)
  })
  app.post('/api/logout', async (req, reply) => {
    await db.system('select session_delete($1)', [sha256(req.session!)])
    logins.revoke(sipUser(req.user!.id)); streams.get(req.user!.id)?.forEach(r => r.raw.end())
    return reply.clearCookie(COOKIE, { path: '/', secure: true }).send({ ok: true })
  })
  app.get('/api/me', async req => ({
    user: req.user, away: away.has(req.user!.id), totp: req.totp, mustEnroll: req.mustEnroll,
    numbers: await db.tenant(req.user!.tenantId, q => q('select n.e164, n.local_pool, d.name department from numbers n left join departments d on d.id = n.department_id where n.active and not n.rooms and (n.user_id is null or n.user_id = $1) order by n.local_pool, n.e164', [req.user!.id])),
  }))
  const tabBody = { body: body(['tab'], { tab: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }) }
  app.get('/api/logo', async (req, reply) => { const l = (await db.tenant(req.user!.tenantId, q => q('select logo from tenants')))[0].logo; return l ? reply.headers({ 'content-type': 'image/png', 'cache-control': 'private, max-age=86400', 'content-security-policy': "default-src 'none'" }).send(Buffer.from(l)) : reply.code(404).send({ code: 'logo', message: 'There is no logo.' }) })
  app.post<{ Body: { tab: string } }>('/api/phone-login', { schema: tabBody }, async (req, reply) => {
    const id = req.user!.id, u = sipUser(id), now = holder.get(id)
    if (now && now !== req.body.tab && hasTab(id, now) && calls.busy(id)) return reply.code(409).send({ code: 'elsewhere', message: 'You have a call in another tab or on another computer.' })
    hold(id, req.body.tab)
    return { uri: `sip:${u}@${cfg.sipDomain}`, password: logins.issue(u), server: `${cfg.origin.replace(/^http/, 'ws')}/sip`, ice: [{ urls: [`turn:${cfg.turnHost}:3478?transport=udp`, `turn:${cfg.turnHost}:3478?transport=tcp`], ...turn(cfg.turnSecret, u) }] }
  })
  // After the service restarted: the tab that still has a working phone says so.
  app.post<{ Body: { tab: string } }>('/api/phone-claim', { schema: tabBody }, async req => { if (!holder.has(req.user!.id)) hold(req.user!.id, req.body.tab); return { ok: true } })
  // Sent by a tab that is being closed. Without it the server would notice only after several lost heartbeats.
  app.post<{ Body: { tab: string } }>('/api/phone-release', { schema: tabBody }, async req => { for (const r of streams.get(req.user!.id) ?? []) if (tabs.get(r) === req.body.tab) r.raw.end(); return { ok: true } })
  app.get<{ Querystring: { tab?: string } }>('/api/events', { schema: { querystring: { type: 'object', properties: { tab: { type: 'string', pattern: '^[0-9a-f-]{36}$' } } } } }, (req, reply) => {
    const id = req.user!.id, set = streams.get(id) ?? new Set<FastifyReply>()
    if (set.size >= 5) return reply.code(429).send({ code: 'tabs', message: 'Close other tabs first.' })
    reply.hijack()
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
    if (req.query.tab) tabs.set(reply, req.query.tab)
    set.add(reply); streams.set(id, set); who.set(id, req.user!); if (!pause.has(req.user!.tenantId)) void refresh(req.user!.tenantId).catch(e => console.error('settings:', e.message)); showPresence(req.user)
    reply.raw.write(`event: phone\ndata: ${JSON.stringify({ tab: holder.get(id) ?? null })}\n\n`)
    reply.raw.write(`event: call\ndata: ${JSON.stringify(calls.current(id))}\n\n`)
    reply.raw.write(`event: monitor\ndata: ${JSON.stringify(calls.monitorOf(id))}\n\n`)
    for (const callId of new Set([calls.current(id)?.id, calls.monitorOf(id)?.callId])) if (callId) catchUp(id, callId)
    const beat = setInterval(() => reply.raw.write(': ok\n\n'), 10_000)
    reply.raw.on('close', () => { clearInterval(beat); set.delete(reply); showPresence(who.get(id)); if (req.query.tab && holder.get(id) === req.query.tab) handOver(id, req.query.tab) })
  })
  app.post<{ Body: { status: 'available' | 'break' | 'offline' } }>('/api/presence', { schema: { body: body(['status'], { status: { enum: ['available', 'break', 'offline'] } }) } }, async req => {
    if (req.body.status === 'available') away.delete(req.user!.id); else away.set(req.user!.id, req.body.status)
    showPresence(req.user); return { ok: true }
  })
  // Tells the person's other tabs as well, so a finished call does not stay on their screens.
  app.post('/api/wrap-up/done', async req => { wrap.delete(req.user!.id); write(req.user!.id, 'done', {}); showPresence(req.user); return { ok: true } })
  const links = { origin: cfg.origin, vault: cfg.vault, recordingsDir: cfg.recordingsDir, reload: (t: string) => send(t, { reload: true }), get: cfg.get }, contactsChanged = (t: string, ids: string[]) => void db.tenant(t, q => contactRows(q, ids)).then(contacts => send(t, { contacts })).catch(e => console.error('contacts:', e.message))
  linkRoutes(app, db, links); publicApi(app, db, links, contactsChanged); calls.on('contact', (t: string, id: string) => contactsChanged(t, [id]))
  taskRoutes(app, db, { send: (t, tasks) => send(t, { tasks }), reload: t => send(t, { reload: true }) }); calls.on('tasks', (t: string, ids: string[]) => void db.tenant(t, q => taskRows(q, 'where t.id = any($1)', [ids])).then(tasks => send(t, { tasks })).catch(e => console.error('tasks:', e.message)))
  coachRoutes(app, db, { reload: t => send(t, { reload: true }), saved: (t, id) => calls.emit('saved', t, id), liveOff: t => void calls.stopLiveText(t).catch(e => console.error('live text:', e.message)) })
  hintRoutes(app, db); roomRoutes(app, db, calls); suggestRoutes(app, db, calls, { suggest: cfg.suggest, recent: cfg.liveRecent })
  soundRoutes(app, db); textRoutes(app, db, t => send(t, { reload: true })); lineRoutes(app, db, cfg.speak, (u, ringOn) => void (ringOn ? calls.setRingOn(u.id, ringOn) : Promise.resolve()).then(() => refresh(u.tenantId)).then(() => showPresence(who.get(u.id))).catch(e => console.error('settings:', e.message))); inviteRoutes(app, db); totpRoutes(app, db, cfg.vault, 'Switchyard')
  const drop = (id: string) => { streams.get(id)?.forEach(r => r.raw.end()) }
  const mail = cfg.mail ?? mailer('log', '')
  const kick = (id: string) => { logins.revoke(sipUser(id)); drop(id) }
  /** A paused or closed company: everyone's phone and screens go, and so does live text on its calls. */
  const stopCompany = (t: string) => { for (const [id, u] of who) if (u.tenantId === t) kick(id); void calls.stopLiveText(t).catch(e => console.error('live text:', e.message)) }
  adminRoutes(app, db, { speak: cfg.speak, system: () => checks(watchEnv()), reload, reconnect: drop, kick, removed: id => calls.leaveRooms(id) }, mail, cfg.origin); resetRoutes(app, db, mail, cfg.origin, kick)
  usageRoutes(app, db); reportRoutes(app, db); qualityRoutes(app, db, (t, id) => calls.resend(t, id)); reportScheduleRoutes(app, db); deviceRoutes(app, db, { vault: cfg.vault, domain: cfg.sipDomain, origin: cfg.origin, registered: id => calls.deskOnline(id), dropped: id => void calls.deskChanged(id), token: calls.lamps && ((t, u) => calls.lamps!.token(t, u)) }); ownerRoutes(app, db, mail, cfg.origin, { reload, system: () => checks(watchEnv()), live: () => calls.liveCount(), paused: stopCompany, carrier: cfg.carrier ?? null })
  e911Routes(app, db, reload, cfg.carrier ?? null); termsRoutes(app, db, reload); publicDocumentRoutes(app, db)
  portingRoutes(app, db, { vault: cfg.vault, mail, origin: cfg.origin, recordingsDir: cfg.recordingsDir, reload, carrier: cfg.carrier ?? null })
  tendlcRoutes(app, db, { mail, origin: cfg.origin, carrier: cfg.carrier ?? null }); numberShopRoutes(app, db, cfg.carrier ?? null, reload); carrierOrderRoutes(app, db)
  // The hourly carrier work, run by main.ts (and by tests when they choose).
  const follow = { recordingsDir: cfg.recordingsDir, reload, portMail: portingMail(db, mail, cfg.origin), tendlcMail: tendlcMail(db, mail, cfg.origin) }
  app.decorate('carrierTick', () => carrierTick(db, cfg.carrier ?? null, follow))
  if (cfg.capture) captureRoutes(app, db, cfg.capture)
  leavingRoutes(app, db, { origin: cfg.origin, recordingsDir: cfg.recordingsDir, pay: cfg.pay ?? null, mail, reload, paused: stopCompany, hangUp: t => calls.endCompany(t) })
  planRoutes(app, db, cfg.pay ?? null, mail); billingRoutes(app, db, { origin: cfg.origin, pay: cfg.pay ?? null, mail, reload }); signupRoutes(app, db, { origin: cfg.origin, pay: cfg.pay ?? null, mail })
  // Its own scope: the signature is checked over the exact bytes Stripe sent, so JSON stays unparsed here.
  app.register(async scope => { scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, raw, done) => done(null, raw)); webhookRoutes(scope, db, cfg.pay ?? null, mail, cfg.origin, cfg.operatorMail) })
  crmRoutes(app, db, { ai: !!cfg.suggest, send, waiting: t => calls.waiting(t), parked: t => calls.parkedOf(t), presence: t => db.tenant(t, async q => (await q(`select u.id, u.name, u.email, u.office_id "officeId", coalesce(u.extension, '') extension, coalesce((select min(e164) from numbers n where n.user_id = u.id and n.active), '') number, initcap(u.role) as role, coalesce((select json_agg(m.department_id) from department_members m where m.user_id = u.id), '[]') "deptIds" from users u where u.active order by u.name`)).map(u => ({ ...u, ...presenceOf(u.id) }))) })
  app.post<{ Body: { to: string; from?: string; overrideReason?: string } }>('/api/calls', { schema: { body: body(['to'], { to: str(30), from: str(16), overrideReason: str(200) }) } }, async req => calls.dial(req.user!, req.body.to, req.body))
  app.post<{ Params: { id: string } }>('/api/calls/:id/hangup', { schema: { params: idParams } }, async req => { await calls.hangup(req.user!.id, req.params.id); return { ok: true } })
  app.post<{ Params: { id: string }; Body: { paused: boolean } }>('/api/calls/:id/recording', { schema: { params: idParams, body: body(['paused'], { paused: { type: 'boolean' } }) } }, async req => { await calls.pauseRecording(req.user!.id, req.params.id, req.body.paused); return { ok: true } })
  app.post<{ Params: { id: string }; Body: { userId?: string; deptId?: string } }>('/api/calls/:id/transfer', { schema: { params: idParams, body: { ...body([], { userId: { type: 'string', format: 'uuid' }, deptId: { type: 'string', format: 'uuid' } }), minProperties: 1, maxProperties: 1 } } }, async req => { await calls.transfer(req.user!.id, req.params.id, req.body); return { ok: true } })
  app.post<{ Params: { id: string }; Body: { userId?: string; phone?: string } }>('/api/calls/:id/third', { schema: { params: idParams, body: { ...body([], { userId: { type: 'string', format: 'uuid' }, phone: str(30) }), minProperties: 1, maxProperties: 1 } } }, async req => { await calls.consult(req.user!.id, req.params.id, req.body); return { ok: true } })
  app.post<{ Params: { id: string; what: 'back' | 'together' | 'hand-over' } }>('/api/calls/:id/third/:what', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, what: { enum: ['back', 'together', 'hand-over'] } } } } }, async req => { const u = req.user!.id, { id, what } = req.params; await (what === 'back' ? calls.consultBack(u, id) : what === 'together' ? calls.consultJoin(u, id) : calls.consultHandOver(u, id)); return { ok: true } })
  app.post<{ Params: { id: string } }>('/api/calls/:id/park', { schema: { params: idParams } }, async req => ({ slot: await calls.parkCall(req.user!.id, req.params.id) }))
  app.post<{ Params: { id: string } }>('/api/calls/:id/pick-up', { schema: { params: idParams } }, async req => { await calls.pickUp(req.user!, req.params.id); return { ok: true } })
  app.post<{ Body: { userId: string } }>('/api/colleague', { schema: { body: body(['userId'], { userId: { type: 'string', format: 'uuid' } }) } }, async req => calls.callColleague(req.user!, req.body.userId))
  boardRoutes(app, db, { presence: id => presenceOf(id), waiting: t => calls.waiting(t), parked: t => calls.parkedOf(t).length })
  app.post<{ Params: { id: string }; Body: { userId?: string; phone?: string } }>('/api/calls/:id/room', { schema: { params: idParams, body: { ...body([], { userId: { type: 'string', format: 'uuid' }, phone: str(30) }), minProperties: 1, maxProperties: 1 } } }, async req => { await calls.addToRoom(req.user!.id, req.params.id, req.body); return { ok: true } })
  app.post<{ Params: { id: string; key: string; what: 'remove' | 'mute' | 'unmute' } }>('/api/calls/:id/room/:key/:what', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, key: { type: 'string', pattern: '^[0-9a-f]{8}$' }, what: { enum: ['remove', 'mute', 'unmute'] } } } } }, async req => { await calls.roomMember(req.user!.id, req.params.id, req.params.key, req.params.what); return { ok: true } })
  app.post<{ Params: { id: string } }>('/api/calls/:id/voicemail-drop', { schema: { params: idParams } }, async req => { await calls.dropVoicemail(req.user!.id, req.params.id); return { ok: true } })
  app.post<{ Body: { agentId: string; mode: MonitorMode } }>('/api/monitor', { schema: { body: body(['agentId', 'mode'], { agentId: { type: 'string', format: 'uuid' }, mode: { enum: ['listen', 'whisper', 'join'] } }) } }, async (req, reply) => {
    if (req.user!.role === 'agent') return reply.code(403).send({ code: 'role', message: 'Only supervisors can listen to calls.' })
    if (!(sees(req.user!)?.includes(req.body.agentId) ?? true)) return reply.code(403).send({ code: 'role', message: 'This person is not in your departments.' })
    await calls.monitor(req.user!, req.body.agentId, req.body.mode); return { ok: true }
  })
  app.delete('/api/monitor', async req => { calls.stopMonitor(req.user!.id); return { ok: true } })
  app.get('/api/calls', async req => db.tenant(req.user!.tenantId, q => q(`select c.id, c.direction, c.customer, c.line, c.status, c.started_at, c.answered_at, c.ended_at, c.hangup_cause, c.outcome, c.note, c.cost_estimate::float, u.name as person, r.kind as recording
    from calls c left join users u on u.id = c.user_id left join recordings r on r.call_id = c.id where ${maySql(1)} order by c.started_at desc limit 100`, [sees(req.user!)])))
  /** A recording file in parts, as players ask for it; opening it from the start goes into the audit log. */
  const sendWav = async (req: FastifyRequest, reply: FastifyReply, rel: string | undefined, detail: object) => {
    const u = req.user!, root = path.resolve(cfg.recordingsDir), file = rel && path.resolve(root, rel), size = file?.startsWith(root + path.sep) ? (await stat(file).catch(() => null))?.size : 0
    if (!file || !size) return reply.code(404).send({ code: 'recording', message: 'This recording is not available.' })
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? ''), a = m ? +m[1] : 0, b = m?.[2] ? Math.min(+m[2], size - 1) : size - 1
    if (a > b) return reply.code(416).header('content-range', `bytes */${size}`).send()
    if (a === 0) await db.tenant(u.tenantId, q => q("insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,'recording_opened',$3)", [u.tenantId, u.id, JSON.stringify(detail)]))
    reply.headers({ 'content-type': 'audio/wav', 'accept-ranges': 'bytes', 'content-length': b - a + 1 })
    if (m) reply.code(206).header('content-range', `bytes ${a}-${b}/${size}`)
    return reply.send(createReadStream(file, { start: a, end: b }))
  }
  app.get<{ Params: { id: string } }>('/api/recordings/:id', { schema: { params: idParams } }, async (req, reply) => {
    const u = req.user!, r = (await db.tenant(u.tenantId, q => q(`select r.path from recordings r join calls c on c.id = r.call_id where r.call_id = $1 and ${maySql(2)}`, [req.params.id, sees(u)])))[0]
    return sendWav(req, reply, r?.path, { call: req.params.id })
  })
  // A room's meeting recordings: for the room's owner and the admins.
  app.get<{ Params: { id: string; rid: string } }>('/api/rooms/:id/recordings/:rid', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, rid: { type: 'string', format: 'uuid' } } } } }, async (req, reply) => {
    const u = req.user!, r = (await db.tenant(u.tenantId, q => q('select g.path from room_recordings g join conference_rooms r on r.id = g.room_id where g.id = $1 and r.id = $2 and ($3 or r.owner_id = $4)', [req.params.rid, req.params.id, u.role === 'admin', u.id])))[0]
    return sendWav(req, reply, r?.path, { room: req.params.id, recording: req.params.rid })
  })
  return app
}

/** Answers FreeSWITCH and the watcher only. Listens on loopback and is never routed by the public web server. */
export function buildDirectory(logins: SipLogins, secret: string, status?: () => Promise<Status>, transcribed?: (tenantId: string, callId: string) => void, contact?: (tenantId: string, contactId: string) => void, /** Logins of desk phones. watching: the ids a SUBSCRIBE asks for. */ desk?: (user: string, domain: string, watching?: string[]) => Promise<string | null>) {
  const app = Fastify({ bodyLimit: 65_536 }), want = 'Basic ' + Buffer.from('freeswitch:' + secret).toString('base64')
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, b, done) => done(null, Object.fromEntries(new URLSearchParams(b as string))))
  app.post<{ Body: Record<string, string> }>('/directory', async (req, reply) => {
    if (!same(req.headers.authorization ?? '', want)) return reply.code(401).send(); const b = req.body, u = b.user ?? ''
    // With presence on the phones profile, FreeSWITCH lets any signed-in phone watch any id. Who may watch what is decided here, when it asks us to check the SUBSCRIBE's password:
    // a phone watches its own login or a lamp id of its company, a browser only itself. Anything else fails its sign-in.
    const watching = (b.sip_auth_method ?? '').toUpperCase() === 'SUBSCRIBE' ? [b.sip_to_user ?? '', ...(b.sip_request_user !== undefined ? [b.sip_request_user] : [])] : undefined
    if (u.startsWith('d') && desk) return reply.type('text/xml').send(await desk(u, b.domain ?? '', watching) ?? NOT_FOUND)
    return reply.type('text/xml').send(watching?.some(x => x !== u) ? NOT_FOUND : logins.directory(u, b.domain ?? ''))
  })
  app.post<{ Body: { tenantId: string; callId: string } }>('/transcribed', async (req, reply) => { if (!same(req.headers.authorization ?? '', want)) return reply.code(401).send(); transcribed?.(req.body.tenantId, req.body.callId); return { ok: true } })
  app.post<{ Body: { tenantId: string; contactId: string } }>('/contact', async (req, reply) => { if (!same(req.headers.authorization ?? '', want)) return reply.code(401).send(); contact?.(req.body.tenantId, req.body.contactId); return { ok: true } })
  app.get('/status', async () => status ? status() : {})
  return app
}
