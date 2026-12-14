/** Sends news about calls to webhooks and to the CRM. A separate program: a slow or broken outside system can never hold up a call. */
import { createHmac } from 'node:crypto'
import dns from 'node:dns'
import https from 'node:https'
import net from 'node:net'
import { pathToFileURL } from 'node:url'
import { contactName } from './crm.ts'
import { connect, type Db, type Query, type Row } from './db.ts'
import { Vault } from './totp.ts'
import { Disconnected, Zoho, zohoApp, type Found, type ZohoApp } from './zoho.ts'

export interface CallInfo {
  id: string; direction: 'in' | 'out'; status: string; startedAt: string; endedAt: string | null; talkSeconds: number; line: string; link: string
  customer: { id: string; phone: string; name: string }; person: { name: string; email: string } | null; department: string | null
  outcome: string | null; note: string | null; summary: string | null; nextStep: string | null; score: number | null; rating: number | null; voicemail: string | null; recorded: boolean; hasText: boolean
}
const SELECT = `select k.id, k.direction, k.status, k.started_at, k.ended_at, k.line, coalesce(extract(epoch from k.ended_at - k.answered_at), 0)::float talk, c.id cid, c.phone, c.name, u.name person, u.email, d.name department, k.outcome, k.note, y.summary, nullif(y.next_step, '') next_step, y.score, k.rating, r.kind, x.status text, x.body
  from calls k join contacts c on c.phone = k.customer left join users u on u.id = k.user_id left join departments d on d.id = k.department_id left join recordings r on r.call_id = k.id left join transcripts x on x.call_id = k.id left join insights y on y.call_id = k.id and y.status = 'done'`
const info = (r: Row, origin: string): CallInfo => ({ id: r.id, direction: r.direction, status: r.ended_at ? r.status : 'active', startedAt: new Date(r.started_at).toISOString(), endedAt: r.ended_at && new Date(r.ended_at).toISOString(), talkSeconds: r.status === 'answered' ? Math.round(r.talk) : 0, line: r.line, link: `${origin}/app.html#/inbox/${r.cid}`,
  customer: { id: r.cid, phone: r.phone, name: r.name }, person: r.person ? { name: r.person, email: r.email } : null, department: r.department, outcome: r.outcome, note: r.note, summary: r.summary, nextStep: r.next_step, score: r.score, rating: r.rating, voicemail: r.kind === 'voicemail' && r.body ? r.body : null, recorded: !!r.kind, hasText: r.text === 'done' })
export const callInfo = async (q: Query, where: string, p: unknown[], origin: string) => (await q(SELECT + ' ' + where, p)).map(r => info(r, origin))

// ---------- webhooks
const PRIVATE = new net.BlockList()
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]] as const) PRIVATE.addSubnet(a, n, 'ipv4')
/** Only ordinary internet addresses. Otherwise a webhook could be pointed at this server's own internals. IPv6 is accepted only from the public range. */
export const isPublic = (ip: string) => net.isIPv4(ip) ? !PRIVATE.check(ip, 'ipv4') : net.isIPv6(ip) && /^[23]/.test(ip) && !/^(2001:db8|2002|2001:0?:)/i.test(ip)
export function webhookProblem(url: string): string | null {
  let u: URL; try { u = new URL(url) } catch { return 'Enter a full address that starts with https://' }
  if (u.protocol !== 'https:') return 'The address must start with https://'; if (u.username || u.password) return 'Remove the name and password from the address.'; if (u.port) return 'Only the standard port 443 is allowed.'
  return net.isIP(u.hostname.replace(/[[\]]/g, '')) || !u.hostname.includes('.') || /\.(local|internal|localhost)$/i.test(u.hostname) ? 'Use a public domain name.' : null
}
export const sign = (secret: string, at: number, body: string) => `t=${at},v1=${createHmac('sha256', secret).update(`${at}.${body}`).digest('hex')}`
export type Post = (url: string, headers: Record<string, string>, body: string) => Promise<number>
/** The address is checked at the moment of connecting, so a domain cannot change where it points after it was approved. Redirects are not followed. */
export const post: Post = (url, headers, body) => new Promise((ok, no) => {
  const bad = webhookProblem(url); if (bad) return no(new Error(bad))
  const lookup = ((host: string, o: dns.LookupOptions, cb: (e: Error | null, a?: unknown, f?: number) => void) => dns.lookup(host, { all: true }, (e, list) => {
    const good = (list ?? []).filter(x => isPublic(x.address)); if (e || !good.length) return cb(e ?? new Error('This address is not on the public internet.')); if (o.all) cb(null, good); else cb(null, good[0].address, good[0].family) })) as net.LookupFunction
  const r = https.request(url, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body) }, lookup, timeout: 10_000, agent: false }, s => { s.resume(); s.on('error', () => {}); ok(s.statusCode ?? 0); setTimeout(() => s.destroy(), 2000).unref() })
  const hard = setTimeout(() => r.destroy(new Error('No answer in 15 seconds.')), 15_000); r.on('close', () => clearTimeout(hard)); r.on('timeout', () => r.destroy(new Error('No answer in 10 seconds.'))); r.on('error', no); r.end(body)
})

// ---------- one delivery
export interface Outside { origin: string; vault: Vault; app: ZohoApp | null; post: Post; zoho(link: { accounts: string; refresh: string }): Zoho; contactChanged(tenantId: string, contactId: string): Promise<unknown> }
const WAIT = [60, 300, 1800, 7200, 21_600, 86_400] // seconds; given up after about a day and a half
const clients = new Map<string, { refresh: string; z: Zoho }>()

export async function deliverNext(db: Db, out: Outside): Promise<boolean> {
  const j = (await db.system('select * from outbox_claim()'))[0]; if (!j) return false
  const t = <T>(fn: (q: Query) => Promise<T>) => db.tenant(j.tenant_id, fn), finish = (status: string, error: string | null = null, wait = 0) => t(q => q("update outbox set status = $2, error = $3, next_at = now() + make_interval(secs => $4) where id = $1", [j.id, status, error, wait])).catch(e => {
    // Newer news of the same kind is already waiting for the same receiver and says everything this one did.
    if (e.code !== '23505') throw e; return t(q => q("update outbox set status = 'done', error = 'replaced' where id = $1", [j.id]))
  })
  try {
    if (j.event === 'call.started' && Date.now() - new Date(j.created_at).getTime() > 120_000) { await finish('done', 'too late'); return true }
    if (j.webhook_id) {
      const call = j.call_id ? (await t(q => callInfo(q, 'where k.id = $1', [j.call_id], out.origin)))[0] : null, at = Math.floor(Date.now() / 1000), body = JSON.stringify({ id: String(j.id), event: j.event, at: new Date().toISOString(), call })
      const code = await out.post(j.url, { 'content-type': 'application/json', 'user-agent': 'Switchyard-Webhook/1', 'x-switchyard-event': j.event, 'x-switchyard-signature': sign(out.vault.open(j.secret).toString(), at, body) }, body)
      if (code === 410) { await t(q => q("update webhooks set active = false, problem = 'The other side asked to stop (410).' where id = $1", [j.webhook_id])); await finish('failed', '410'); return true }
      if (code < 200 || code > 299) throw new Error('The other side answered ' + code)
      await t(q => q('update webhooks set problem = null where id = $1 and problem is not null', [j.webhook_id]))
    } else await toCrm(j, t, out)
    await finish('done')
  } catch (e) {
    const message = (e as Error).message.slice(0, 300)
    if (e instanceof Disconnected) { await t(q => q("update crm set status = 'broken'")); await finish('waiting', message, 60); return true } // goes out after somebody connects again
    const left = WAIT[j.attempts - 1]; await finish(left === undefined ? 'failed' : 'waiting', message, left ?? 0); if (j.webhook_id) await t(q => q('update webhooks set problem = $2 where id = $1', [j.webhook_id, message]))
    console.error('outbox:', j.event, j.webhook_id ? 'webhook' : 'crm', message)
  }
  return true
}
async function toCrm(j: Row, t: <T>(fn: (q: Query) => Promise<T>) => Promise<T>, out: Outside) {
  const x = await t(async q => ({ crm: (await q('select * from crm'))[0], call: (await callInfo(q, 'where k.id = $1', [j.call_id], out.origin))[0], extra: (await q('select k.crm_id, k.customer, c.crm_id person, c.crm_module module, c.crm_checked_at checked from calls k join contacts c on c.phone = k.customer where k.id = $1', [j.call_id]))[0] }))
  if (!x.crm || !x.call || !x.extra || ['failed', 'cancelled'].includes(x.call.status)) return
  const refresh = out.vault.open(x.crm.token).toString(); let c = clients.get(j.tenant_id); if (c?.refresh !== refresh) clients.set(j.tenant_id, c = { refresh, z: out.zoho({ accounts: x.crm.accounts, refresh }) })
  const phone = x.call.customer.phone, unnamed = x.call.customer.name === contactName(phone); let who: Found | null = x.extra.person ? { id: x.extra.person, module: x.extra.module, name: x.call.customer.name } : null
  if (!who && phone !== 'anonymous' && (!x.extra.checked || Date.now() - new Date(x.extra.checked).getTime() > 3600_000 || j.event === 'call.finished')) {
    who = await c.z.find(phone)
    // A lead is optional help; if the company's own required fields prevent it, the call is logged anyway.
    if (!who && x.crm.create_leads && j.event === 'call.finished') who = await c.z.createLead(x.call.customer.name, phone).catch(e => { if (e instanceof Disconnected) throw e; console.error('outbox: lead', e.message); return null })
    const named = who && unnamed && who.name ? who.name : null
    await t(q => q('update contacts set crm_id = $2, crm_module = $3, crm_checked_at = now(), name = coalesce($4, name) where id = $1', [x.call.customer.id, who?.id ?? null, who?.module ?? null, named])); if (who) await out.contactChanged(j.tenant_id, x.call.customer.id).catch(() => {}); if (named) x.call.customer.name = named
  }
  if (j.event === 'call.started') return
  const id = await c.z.log(x.call, who, x.extra.crm_id); if (id !== x.extra.crm_id) await t(q => q('update calls set crm_id = $2 where id = $1', [j.call_id, id]))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = (k: string) => process.env[k] ?? (console.error(`Missing ${k} in the environment`), process.exit(1)), app = zohoApp(), db = connect(env('DATABASE_URL')), auth = 'Basic ' + Buffer.from('freeswitch:' + env('DIRECTORY_SECRET')).toString('base64')
  const out: Outside = { origin: 'https://' + env('DOMAIN'), vault: new Vault(env('APP_SECRET')), app, post, zoho: link => { if (!app) throw new Error('ZOHO_CLIENT_ID is empty'); return new Zoho(app, link) },
    contactChanged: (tenantId, contactId) => fetch('http://127.0.0.1:8081/contact', { method: 'POST', headers: { 'content-type': 'application/json', authorization: auth }, body: JSON.stringify({ tenantId, contactId }), signal: AbortSignal.timeout(5000) }) }
  let on = true; for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => { on = false; setTimeout(() => process.exit(0), 1000) })
  const tidy = () => db.system('select outbox_tidy()').catch(e => console.error('outbox:', e.message)); void tidy(); setInterval(tidy, 3600_000).unref(); console.log('Outbox is running')
  await Promise.all([0, 1, 2, 3].map(async () => { while (on) if (!await deliverNext(db, out).catch(e => { console.error('outbox:', e.message); return false })) await new Promise(r => setTimeout(r, 1000)) }))
}
