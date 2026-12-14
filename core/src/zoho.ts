/** Zoho CRM, REST API v8. Facts checked against the official documentation on 14 December 2026; nothing here has met a real account yet. */
import { normalize } from './rules.ts'
import type { CallInfo } from './outbox.ts'

export interface ZohoApp { id: string; secret: string }
export const zohoApp = (): ZohoApp | null => process.env.ZOHO_CLIENT_ID && process.env.ZOHO_CLIENT_SECRET ? { id: process.env.ZOHO_CLIENT_ID, secret: process.env.ZOHO_CLIENT_SECRET } : null
/** Our secret is sent only to these addresses, whatever the redirect claims. */
const REGIONS: Record<string, { accounts: string; web: string }> = {
  us: { accounts: 'https://accounts.zoho.com', web: 'https://crm.zoho.com' }, eu: { accounts: 'https://accounts.zoho.eu', web: 'https://crm.zoho.eu' }, in: { accounts: 'https://accounts.zoho.in', web: 'https://crm.zoho.in' },
  au: { accounts: 'https://accounts.zoho.com.au', web: 'https://crm.zoho.com.au' }, jp: { accounts: 'https://accounts.zoho.jp', web: 'https://crm.zoho.jp' }, ca: { accounts: 'https://accounts.zohocloud.ca', web: 'https://crm.zohocloud.ca' },
}
const API = /^https:\/\/www\.zohoapis\.(com|eu|in|com\.au|jp|ca)$/
const SCOPES = 'ZohoCRM.modules.contacts.READ,ZohoCRM.modules.leads.READ,ZohoCRM.modules.leads.CREATE,ZohoCRM.modules.calls.CREATE,ZohoCRM.modules.calls.UPDATE,ZohoSearch.securesearch.READ'

/** Somebody has to connect the CRM again. */
export class Disconnected extends Error {}
type Get = typeof fetch
const call = (get: Get, url: string, init: RequestInit = {}) => get(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15_000) })

export const authUrl = (app: ZohoApp, redirect: string, state: string) => REGIONS.us.accounts + '/oauth/v2/auth?' + new URLSearchParams({ scope: SCOPES, client_id: app.id, response_type: 'code', access_type: 'offline', prompt: 'consent', redirect_uri: redirect, state })
async function token(get: Get, app: ZohoApp, accounts: string, p: Record<string, string>) {
  if (!Object.values(REGIONS).some(r => r.accounts === accounts)) throw new Error('unknown Zoho region')
  const r = await call(get, accounts + '/oauth/v2/token', { method: 'POST', body: new URLSearchParams({ client_id: app.id, client_secret: app.secret, ...p }) }), j = await r.json().catch(() => ({})) as { access_token?: string; refresh_token?: string; api_domain?: string; error?: string }
  if (j.error === 'invalid_code') throw new Disconnected('Zoho no longer accepts the connection.')
  if (!j.access_token || !API.test(j.api_domain ?? '')) throw new Error('Zoho sign-in: ' + (j.error ?? r.status))
  return { access: j.access_token, refresh: j.refresh_token, api: j.api_domain! }
}
export async function exchange(app: ZohoApp, code: string, location: string, redirect: string, get: Get = fetch) {
  const region = REGIONS[location] ?? REGIONS.us, t = await token(get, app, region.accounts, { grant_type: 'authorization_code', code, redirect_uri: redirect })
  if (!t.refresh) throw new Error('Zoho sent no permanent access'); return { refresh: t.refresh, ...region }
}
export const revoke = (accounts: string, refresh: string, get: Get = fetch) => Object.values(REGIONS).some(r => r.accounts === accounts) ? call(get, `${accounts}/oauth/v2/token/revoke?token=${encodeURIComponent(refresh)}`, { method: 'POST' }) : Promise.resolve()

type Rec = Record<string, unknown> & { id: string }
export interface Found { module: 'Contacts' | 'Leads'; id: string; name: string }
const digits = (e164: string) => e164.slice(2), pretty = (e: string) => `(${e.slice(2, 5)}) ${e.slice(5, 8)}-${e.slice(8)}`

export class Zoho {
  private access?: { token: string; api: string; until: number }
  private app: ZohoApp; private link: { accounts: string; refresh: string }; private get: Get
  constructor(app: ZohoApp, link: { accounts: string; refresh: string }, get: Get = fetch) { this.app = app; this.link = link; this.get = get }
  private async api(method: string, path: string, data?: object): Promise<{ status: number; body: { data?: (Rec & { code?: string; message?: string; details?: { id?: string } })[]; code?: string; message?: string } }> {
    for (let again = false; ; again = true) {
      if (!this.access || this.access.until < Date.now()) { const t = await token(this.get, this.app, this.link.accounts, { grant_type: 'refresh_token', refresh_token: this.link.refresh }); this.access = { token: t.access, api: t.api, until: Date.now() + 50 * 60_000 } }
      const r = await call(this.get, `${this.access.api}/crm/v8/${path}`, { method, headers: { authorization: 'Zoho-oauthtoken ' + this.access.token, ...(data ? { 'content-type': 'application/json' } : {}) }, ...(data ? { body: JSON.stringify({ data: [data] }) } : {}) })
      const body = r.status === 204 ? {} : await r.json().catch(() => ({})) as Awaited<ReturnType<Zoho['api']>>['body']
      if (r.status === 401 && body.code === 'OAUTH_SCOPE_MISMATCH') throw new Disconnected('Zoho did not give all the rights that are needed.')
      if (r.status === 401 && !again) { this.access = undefined; continue } // expired earlier than promised
      if (r.status >= 400) throw new Error(`Zoho ${r.status}: ${body.code ?? ''} ${(body.message ?? '').slice(0, 200)}`)
      return { status: r.status, body }
    }
  }
  private async write(method: 'POST' | 'PUT', module: string, data: object) {
    const x = (await this.api(method, module, data)).body.data?.[0]; if (x?.code !== 'SUCCESS') throw new Error(`Zoho ${module}: ${x?.code ?? 'no answer'} ${x?.message ?? ''}`); return String(x.details?.id)
  }
  /** The documentation does not say which spelling of a number the search understands, so the usual ones are tried. The hit is checked, because similar numbers may come back too. */
  async find(e164: string): Promise<Found | null> {
    for (const module of ['Contacts', 'Leads'] as const) for (const phone of [digits(e164), e164, pretty(e164)]) {
      const hit = ((await this.api('GET', `${module}/search?phone=${encodeURIComponent(phone)}`)).body.data ?? []).find(r => ['Phone', 'Mobile', 'Home_Phone', 'Other_Phone', 'Asst_Phone'].some(k => typeof r[k] === 'string' && normalize((r[k] as string).trim()) === e164))
      if (hit) return { module, id: hit.id, name: String(hit.Full_Name ?? [hit.First_Name, hit.Last_Name].filter(Boolean).join(' ')).slice(0, 120) }
    }
    return null
  }
  async createLead(name: string, e164: string): Promise<Found> { return { module: 'Leads', name, id: await this.write('POST', 'Leads', { Last_Name: name.slice(0, 80), Phone: pretty(e164), Description: 'Created from a phone call.' }) } }
  /** Creates the call, or updates it when the outcome or the summary arrives later. */
  async log(c: CallInfo, who: Found | null, old: string | null): Promise<string> {
    const Description = describe(c)
    if (old) { await this.write('PUT', 'Calls', { id: old, Description }); return old }
    const missed = c.direction === 'in' && !c.talkSeconds, minutes = Math.max(1, Math.ceil(c.talkSeconds / 60)) // "HH:mm"; Zoho refuses zero. The exact length is in the description.
    return this.write('POST', 'Calls', {
      Subject: `${missed ? 'Missed call' : c.direction === 'in' ? 'Incoming call' : 'Outgoing call'}, ${c.customer.name}`.slice(0, 200), Call_Type: missed ? 'Missed' : c.direction === 'in' ? 'Inbound' : 'Outbound', Call_Start_Time: c.startedAt.replace(/\.\d+Z$/, '+00:00'),
      Call_Duration: missed ? '00:00' : `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`, ...(c.direction === 'out' ? { Outbound_Call_Status: 'Completed' } : {}), Description,
      ...(who?.module === 'Contacts' ? { Who_Id: { id: who.id } } : who ? { What_Id: { id: who.id }, $se_module: 'Leads' } : {}),
    })
  }
}
const length = (s: number) => s < 60 ? `${Math.round(s)} sec` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} sec`
export const describe = (c: CallInfo) => [`Phone: ${c.customer.phone}`, `Result: ${c.status}${c.talkSeconds ? `, ${length(c.talkSeconds)}` : ''}`, c.person && `Person: ${c.person.name}`, c.department && `Department: ${c.department}`, c.outcome && `Outcome: ${c.outcome}`, c.note && `Note: ${c.note}`, c.summary && `\nSummary: ${c.summary}`, c.nextStep && `Next step: ${c.nextStep}`, c.voicemail && `\nVoicemail: ${c.voicemail}`, `\nRecording and text: ${c.link}`].filter(Boolean).join('\n').slice(0, 30_000)
