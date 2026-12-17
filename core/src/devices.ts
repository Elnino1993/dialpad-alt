import { createHash, randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { sha256, token } from './auth.ts'
import type { Person } from './crm.ts'
import type { Db } from './db.ts'
import type { Vault } from './totp.ts'
import { blfToken, isBlfToken } from './blf.ts'

/** The SIP login of a desk phone: "d" and its id without dashes. Browsers use "u" and the person's id. */
export const deskUser = (deviceId: string) => 'd' + deviceId.replace(/-/g, '')
export const deviceOf = (user: string) => /^d([0-9a-f]{32})$/.exec(user)?.[1].replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
export const MODELS = { yealink: 'Yealink T series', poly: 'Poly VVX and Edge E', grandstream: 'Grandstream GRP and GXP', other: 'Another SIP phone, set up by hand' } as const
export type Model = keyof typeof MODELS
export const PHONE_PORT = 5061
const mac = (s: string) => s.toLowerCase().replace(/[^0-9a-f]/g, '')
const xml = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
/** Values in Yealink's text files end at the line; nothing a person typed may start a new setting. */
const line = (s: string) => s.replace(/[\r\n]/g, ' ').trim()
const OFFSET: Record<string, string> = { 'America/New_York': '-5', 'America/Chicago': '-6', 'America/Denver': '-7', 'America/Phoenix': '-7', 'America/Los_Angeles': '-8', 'America/Anchorage': '-9', 'Pacific/Honolulu': '-10' }

export interface Phone { id: string; model: Model; label: string; password: string; tz: string; /** false: voice is encrypted when the phone can do it, not required. */ srtp?: boolean }
/**
 * The settings file a phone asks for. Only what the phone needs to sign in: the server, its login, encrypted signalling (TLS) and encrypted voice (SRTP), both required, the same as in the browser.
 * file is the name the phone requested; null means this phone does not ask for that file, so it gets nothing.
 */
export function settingsFile(p: Phone, domain: string, file: string): { body: string; type: string } | null {
  const user = deskUser(p.id), f = file.toLowerCase(), must = p.srtp !== false
  if (p.model === 'other') return null
  if (p.model === 'yealink') {
    if (!/^[0-9a-f]{12}\.cfg$/.test(f)) return null
    return { type: 'text/plain', body: ['#!version:1.0.0.1', 'account.1.enable = 1', `account.1.label = ${line(p.label)}`, `account.1.display_name = ${line(p.label)}`, `account.1.auth_name = ${user}`, `account.1.user_name = ${user}`, `account.1.password = ${p.password}`,
      `account.1.sip_server.1.address = ${domain}`, `account.1.sip_server.1.port = ${PHONE_PORT}`, 'account.1.sip_server.1.transport_type = 2', 'account.1.sip_server.1.expires = 300', `account.1.srtp_encryption = ${must ? 2 : 1}`, 'account.1.nat.nat_traversal = 0',
      // Transfers and conferences run in the app, so the phone's own buttons would only confuse the call.
      'transfer.dsskey_deal_type = 0', 'features.conference.with_previous_call = 0', 'static.security.trust_certificates = 1', `local_time.time_zone = ${OFFSET[p.tz] ?? '-5'}`, 'local_time.summer_time = 2', 'local_time.ntp_server1 = pool.ntp.org', ''].join('\n') }
  }
  if (p.model === 'poly') {
    // First the phone reads a master file named after itself or 000000000000, then the files that file lists.
    if (/^([0-9a-f]{12}|000000000000)\.cfg$/.test(f)) return { type: 'application/xml', body: `<?xml version="1.0" standalone="yes"?>\n<APPLICATION APP_FILE_PATH="" CONFIG_FILES="[PHONE_MAC_ADDRESS]-switchyard.cfg" MISC_FILES="" LOG_FILE_DIRECTORY="" OVERRIDES_DIRECTORY="" CONTACTS_DIRECTORY=""/>\n` }
    if (!/^[0-9a-f]{12}-switchyard\.cfg$/.test(f)) return null
    return { type: 'application/xml', body: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<PHONE_CONFIG><ALL reg.1.address="${user}" reg.1.auth.userId="${user}" reg.1.auth.password="${xml(p.password)}" reg.1.label="${xml(p.label)}" reg.1.displayName="${xml(p.label)}" reg.1.server.1.address="${xml(domain)}" reg.1.server.1.port="${PHONE_PORT}" reg.1.server.1.transport="TLS" reg.1.server.1.expires="300" sec.srtp.enable="1" sec.srtp.offer="1" sec.srtp.require="${must ? 1 : 0}" call.transfer.blindPreferred="0" tcpIpApp.sntp.address="pool.ntp.org" tcpIpApp.sntp.gmtOffset="${Number(OFFSET[p.tz] ?? '-5') * 3600}"/></PHONE_CONFIG>\n` }
  }
  if (!/^cfg[0-9a-f]{12}(\.xml)?$/.test(f)) return null
  // Grandstream numbers its settings: P271 account on, P47 server, P35 and P36 login, P34 password, P3 name, P130 transport (2 is TLS), P183 SRTP when offered.
  const values: [string, string][] = [['P271', '1'], ['P270', p.label], ['P47', `${domain}:${PHONE_PORT}`], ['P35', user], ['P36', user], ['P34', p.password], ['P3', p.label], ['P130', '2'], ['P183', must ? '2' : '1']]
  return { type: 'application/xml', body: `<?xml version="1.0" encoding="UTF-8"?>\n<gs_provision version="1">\n<config version="1">\n${values.map(([k, v]) => `<${k}>${xml(v)}</${k}>`).join('\n')}\n</config>\n</gs_provision>\n` }
}
/** What FreeSWITCH needs to check a desk phone's password without being told the password itself. */
export const a1 = (user: string, domain: string, password: string) => createHash('md5').update(`${user}:${domain}:${password}`).digest('hex')

/**
 * Addresses that keep sending wrong desk phone passwords: 30 in ten minutes, and the firewall closes the phone port to them for a day (ban.sh).
 * An address where a phone is signed in is an office, not an attacker: one old phone there must not lock out the others. Local addresses are never blocked.
 */
export function watchPhoneLogins(esl: { on(e: 'event', f: (x: Record<string, string>) => void): unknown }, ban: (ip: string) => void, now = () => Date.now()) {
  const fails = new Map<string, number[]>(), good = new Map<string, number>()
  esl.on('event', e => {
    if (e['profile-name'] !== 'phones') return
    if (e['Event-Subclass'] === 'sofia::register' && e['network-ip']) { good.set(e['network-ip'], now()); return }
    if (e['Event-Subclass'] !== 'sofia::register_failure') return
    const ip = e['network-ip'] ?? '', t = now(), l = (fails.get(ip) ?? []).filter(x => x > t - 600_000); l.push(t); fails.set(ip, l)
    const office = good.has(ip) && good.get(ip)! > t - 86_400_000
    if (l.length === 30 && !office && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && !/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) ban(ip)
    if (fails.size > 10_000) fails.clear(); if (good.size > 10_000) good.clear()
  })
}
/** FreeSWITCH asks for a desk phone's login: the right answer only for a phone of an active company. */
/** watching: for a SUBSCRIBE, the ids it asks for. Only the phone's own login or lamp ids of people of its own company pass (secret: DIRECTORY_SECRET). */
export async function deskDirectory(db: Db, vault: Vault, domain: string, user: string, asked: string, watch?: { secret: string; ids: string[] }) {
  const id = deviceOf(user), d = id && asked === domain ? (await db.system('select * from device_login($1)', [id]))[0] : undefined
  if (!d) return null
  if (watch) {
    const others = watch.ids.filter(x => x !== user)
    if (others.some(x => !isBlfToken(x)) || watch.ids.length === 0) return null
    const mine = others.length ? new Set((await db.tenant(d.tenant_id, q => q('select id from users where active'))).map(r => blfToken(watch.secret, d.tenant_id, r.id))) : new Set<string>()
    if (others.some(x => !mine.has(x))) return null
  }
  return `<document type="freeswitch/xml"><section name="directory"><domain name="${domain}"><user id="${user}"><params><param name="a1-hash" value="${a1(user, domain, vault.open(d.secret).toString())}"/></params><variables><variable name="user_context" value="phones"/></variables></user></domain></section></document>`
}
export function deviceRoutes(app: FastifyInstance, db: Db, cfg: { vault: Vault; domain: string; origin: string; registered(deviceId: string): boolean; dropped(deviceId: string): void }) {
  const me = (r: { user?: Person }) => r.user!, no = (message: string, statusCode = 409) => Object.assign(new Error(message), { statusCode })
  const secret = () => randomBytes(18).toString('base64url') // 24 characters: guessing it over the network is hopeless
  /** Phones of all makers ask for their file over HTTPS. Wrong keys and unknown phones get the same answer, so nothing can be learned by trying. */
  const asked = new Map<string, { n: number; until: number }>()
  app.get<{ Params: { key: string; file: string } }>('/prov/:key/:file', { schema: { params: { type: 'object', properties: { key: { type: 'string', pattern: '^[\\w-]{20,100}$' }, file: { type: 'string', maxLength: 40, pattern: '^[\\w.-]+$' } } } } }, async (req, reply) => {
    const now = Date.now(), a = asked.get(req.ip); if (asked.size > 50_000) asked.clear(); const n = a && a.until > now ? a.n + 1 : 1; asked.set(req.ip, { n, until: a && a.until > now ? a.until : now + 3600_000 })
    if (n > 300) return reply.code(429).header('cache-control', 'no-store').send('')
    const m = /[0-9a-f]{12}/i.exec(req.params.file)?.[0]?.toLowerCase(), common = /^0{12}\.cfg$/.test(req.params.file)
    const rows = m && !common ? await db.system('select * from device_prov($1,$2)', [sha256(req.params.key), m]) : common ? [{ model: 'poly' }] : []
    const d = rows[0], file = d && (common ? settingsFile({ id: '00000000-0000-0000-0000-000000000000', model: 'poly', label: '', password: '', tz: '' }, cfg.domain, req.params.file) : settingsFile({ id: d.id, model: d.model, label: [d.person, d.extension && `ext. ${d.extension}`].filter(Boolean).join(', ') || d.name || 'Desk phone', password: cfg.vault.open(d.secret).toString(), tz: d.tz, srtp: d.srtp }, cfg.domain, req.params.file))
    if (!file) return reply.code(404).header('cache-control', 'no-store').send('')
    return reply.header('cache-control', 'no-store').type(file.type).send(file.body)
  })
  app.register(async part => {
    part.addHook('preHandler', async (req, reply) => { if (req.user?.role !== 'admin') return reply.code(403).send({ code: 'role', message: 'Only admins can change company settings.' }) })
    const audit = (q: (s: string, p?: unknown[]) => Promise<unknown>, u: Person, action: string, detail: object) => q('insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,$3,$4)', [u.tenantId, u.id, action, JSON.stringify(detail)])
    part.get('/api/admin/devices', async req => db.tenant(me(req).tenantId, async q => {
      let k = (await q('select prov_key from tenants'))[0].prov_key as string | null
      if (!k) { const t = token(); await q('update tenants set prov_key = $1, prov_hash = $2', [cfg.vault.seal(Buffer.from(t)), sha256(t)]); k = cfg.vault.seal(Buffer.from(t)) }
      const key = cfg.vault.open(k).toString(), list = await q('select id, mac, model, name, user_id "userId", fetched_at "fetchedAt", created_at at from devices order by name, mac')
      return { url: `${cfg.origin}/prov/${key}/`, server: cfg.domain, port: PHONE_PORT, srtp: (await q('select phone_srtp s from tenants'))[0].s, devices: list.map(d => ({ ...d, login: deskUser(d.id), online: cfg.registered(d.id) })) }
    }))
    const body = { type: 'object', additionalProperties: false, minProperties: 1, properties: { mac: { type: 'string', maxLength: 20 }, model: { enum: Object.keys(MODELS) }, name: { type: 'string', maxLength: 80 }, userId: { anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }] } } }
    const person = async (q: (s: string, p?: unknown[]) => Promise<Record<string, unknown>[]>, id?: string | null) => { if (id && !(await q('select 1 from users where id = $1 and active', [id])).length) throw no('This person no longer works here.', 404) }
    part.post<{ Body: { mac: string; model: Model; name?: string; userId?: string | null } }>('/api/admin/devices', { schema: { body: { ...body, required: ['mac', 'model'] } } }, async req => {
      const u = me(req), b = req.body, m = mac(b.mac); if (m.length !== 12 || /^0+$|^f+$/.test(m)) throw no('Enter the MAC address from the label on the back of the phone, 12 letters and digits.', 400)
      return db.tenant(u.tenantId, async q => {
        await person(q, b.userId); if ((await q('select count(*)::int n from devices'))[0].n >= 500) throw no('A company can have 500 phones.')
        const r = (await q('insert into devices (tenant_id, mac, model, name, user_id, secret) values ($1,$2,$3,$4,$5,$6) on conflict (mac) do nothing returning id', [u.tenantId, m, b.model, b.name?.trim() ?? '', b.userId ?? null, cfg.vault.seal(Buffer.from(secret()))]))[0]
        if (!r) throw no('This phone is already registered, here or in another company. Remove it there first.'); await audit(q, u, 'device_added', { mac: m, model: b.model }); return r
      })
    })
    part.patch<{ Params: { id: string }; Body: { name?: string; userId?: string | null; model?: Model } }>('/api/admin/devices/:id', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } }, body } }, async req => {
      const u = me(req), b = req.body; await db.tenant(u.tenantId, async q => {
        await person(q, b.userId); const r = (await q('update devices set name = coalesce($2, name), user_id = case when $3 then $4::uuid else user_id end, model = coalesce($5, model) where id = $1 returning id', [req.params.id, b.name?.trim() ?? null, b.userId !== undefined, b.userId ?? null, b.model ?? null]))[0]; if (!r) throw no('Phone not found.', 404); await audit(q, u, 'device_changed', { id: req.params.id })
      }); if (b.userId !== undefined) cfg.dropped(req.params.id); return { ok: true }
    })
    /** A new password: the phone signs out and gets it the next time it fetches its settings, at the latest after a restart. */
    part.post<{ Params: { id: string } }>('/api/admin/devices/:id/password', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } }, async req => {
      const u = me(req); await db.tenant(u.tenantId, async q => { if (!(await q('update devices set secret = $2 where id = $1 returning id', [req.params.id, cfg.vault.seal(Buffer.from(secret()))])).length) throw no('Phone not found.', 404); await audit(q, u, 'device_password_changed', { id: req.params.id }) }); cfg.dropped(req.params.id); return { ok: true }
    })
    part.patch<{ Body: { srtp: boolean } }>('/api/admin/devices-security', { schema: { body: { type: 'object', additionalProperties: false, required: ['srtp'], properties: { srtp: { type: 'boolean' } } } } }, async req => {
      const u = me(req); await db.tenant(u.tenantId, async q => { await q('update tenants set phone_srtp = $1', [req.body.srtp]); await audit(q, u, 'phone_security_changed', { srtp: req.body.srtp }) }); return { ok: true }
    })
    /** For phones that are set up by hand. Shown on request only, and every look is written down. */
    part.get<{ Params: { id: string } }>('/api/admin/devices/:id/login', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } }, async req => {
      const u = me(req); return db.tenant(u.tenantId, async q => { const d = (await q('select secret from devices where id = $1', [req.params.id]))[0]; if (!d) throw no('Phone not found.', 404); await audit(q, u, 'device_login_shown', { id: req.params.id }); return { server: cfg.domain, port: PHONE_PORT, transport: 'TLS', user: deskUser(req.params.id), password: cfg.vault.open(d.secret as string).toString() } })
    })
    part.delete<{ Params: { id: string } }>('/api/admin/devices/:id', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } }, async req => {
      const u = me(req); await db.tenant(u.tenantId, async q => { const r = (await q('delete from devices where id = $1 returning mac', [req.params.id]))[0]; if (!r) throw no('Phone not found.', 404); await audit(q, u, 'device_removed', { mac: r.mac }) }); cfg.dropped(req.params.id); return { ok: true }
    })
  })
}
