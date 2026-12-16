/** The carrier's side of numbers, 911, porting and 10DLC. Written from BulkVS's public API description (portal.bulkvs.com/api/v1.0/openapi); not yet tried against a real account. */
export interface Available { e164: string; city?: string; state?: string; /** What the carrier charges us a month and once, in dollars. */ mrc: number; nrc: number }
export interface Street { street: string; unit?: string; city: string; state: string; zip: string }
export type AddressCheck = { valid: true; id: string } | { valid: false; reason: string }
export interface PortOrder { reference: string; numbers: string[]; accountNumber: string; pin?: string; name: string; contact: string; address: Street; /** YYYY-MM-DD, a weekday; otherwise the carrier picks. */ due?: string }
export interface PortLine { e164: string; status: string; due?: string; reason?: string }
export interface CampaignOrder { reference: string; legalName: string; entityType: string; ein: string; address: Street; contactName: string; contactPhone: string; contactEmail: string; website: string
  description: string; optIn: string; samples: string[]; help: string; optOutKeywords: string[] }
export interface Attachment { name: string; type: string; data: Buffer }

/** Every method throws CarrierRefused when the carrier answered and did not do it, and any other error when the answer was unclear (it may have been done). */
export interface Carrier {
  /** Numbers for sale in one area code; empty when there are none. */
  searchNumbers(o: { areaCode: string; limit?: number }): Promise<Available[]>
  buyNumber(e164: string): Promise<{ ok: true }>
  /** Gives a number back. 'gone' when the carrier does not have it on our account. */
  releaseNumber(e164: string): Promise<'released' | 'gone'>
  /** An address the carrier can send responders to, with its id; or why not. */
  validateAddress(a: Street): Promise<AddressCheck>
  setE911(e164: string, callerName: string, addressId: string): Promise<void>
  /** Not there is no error. */
  removeE911(e164: string): Promise<void>
  /** Whether the number can be moved to us. */
  portability(e164: string): Promise<{ portable: boolean }>
  portIn(o: PortOrder): Promise<{ orderId: string; due?: string }>
  portAttach(orderId: string, note: string, files: Attachment[]): Promise<void>
  portStatus(orderId: string): Promise<PortLine[]>
  registerCampaign(o: CampaignOrder): Promise<{ orderId: string; status: string; feeCents: number | null }>
  /** Approved, not yet, or null when the carrier has no campaign with this id. */
  campaignApproved(tcr: string): Promise<boolean | null>
}
/** The carrier answered and did not do it, so it may be asked again freely. The message is the carrier's own words: for the operator's journal, never for a company. */
export class CarrierRefused extends Error {}

const digits = (e164: string) => e164.replace(/^\+/, '') // BulkVS writes numbers as 11 digits: 13109060901
const plus = (tn: string) => (tn.length === 10 ? '+1' : '+') + tn
/** "704 N. King St." → number and name, as BulkVS asks for them. A street with no number at its start goes whole into the name. */
export const splitStreet = (s: string) => { const m = /^\s*(\d+[A-Za-z]?(?:-\d+)?)\s+(.+?)\s*$/.exec(s); return m ? { number: m[1], name: m[2] } : { number: '', name: s.trim() } }
const SUBSCRIBER: Record<string, string> = { private: 'Private Company', public: 'Public Company', nonprofit: 'Non-Profit', government: 'Government', sole_proprietor: 'Sole Proprietor' }
const dollars = (s: unknown) => { const x = typeof s === 'number' ? s : typeof s === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(s) ? Number(s) : NaN; return Number.isFinite(x) ? x : null }

/** HTTP Basic with the API user and key from the BulkVS portal. `trunkGroup`, when set, routes bought and moved numbers to our SIP trunk; otherwise the account's default applies. */
export function bulkvs(o: { url: string; user: string; key: string; trunkGroup?: string; get?: typeof fetch }): Carrier {
  const http = o.get ?? fetch, auth = 'Basic ' + Buffer.from(`${o.user}:${o.key}`).toString('base64'), base = o.url.replace(/\/+$/, '')
  const call = async (method: string, path: string, body?: object) => {
    const r = await http(base + path, { method, headers: { authorization: auth, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000) })
    const text = await r.text(); let json: any = null; try { json = text ? JSON.parse(text) : null } catch { /* an HTML or empty answer */ }
    return { status: r.status, json, text }
  }
  const q = (k: string, v: string) => `${k}=${encodeURIComponent(v)}`
  /** 4xx: the carrier said no, with its own words when it gave them; anything else is unclear. The key is never in what is thrown. */
  const no = (r: { status: number; json: any; text: string }, what: string): never => {
    if (r.status === 401) throw new CarrierRefused('The carrier refused our API key.')
    if (r.status >= 400 && r.status < 500) throw new CarrierRefused(String(r.json?.Description || r.json?.Status || r.json?.message || r.text.slice(0, 300) || `${what}: ${r.status}`))
    throw new Error(`BulkVS ${what}: ${r.status} ${r.text.slice(0, 200)}`)
  }
  return {
    async searchNumbers({ areaCode, limit = 20 }) {
      if (!/^[2-9][0-9]{2}$/.test(areaCode)) return []
      // /orderTn needs an exchange as well, so the exchanges with stock come first, the fullest first.
      const ex = await call('GET', `/exchanges?Search=${areaCode}&Limit=100`)
      if (ex.status === 404) return []; if (ex.status !== 200) throw new Error(`BulkVS exchanges: ${ex.status}`)
      const nxx = ((ex.json?.Data ?? []) as { Prefix: string; Quantity: number; Type: string }[]).filter(x => x.Type === 'NPANXX' && x.Quantity > 0 && x.Prefix?.length === 6 && x.Prefix.startsWith(areaCode)).sort((a, b) => b.Quantity - a.Quantity)
      const out: Available[] = []
      for (const x of nxx.slice(0, 5)) {
        if (out.length >= limit) break
        const r = await call('GET', `/orderTn?Npa=${areaCode}&Nxx=${x.Prefix.slice(3)}&Limit=${limit - out.length}`)
        if (r.status === 404) continue; if (r.status !== 200) throw new Error(`BulkVS orderTn search: ${r.status}`)
        // Tier 0 only, the cheapest; and each with its prices, so the caller can leave out what costs more than the plan charges. A number without readable prices is left out.
        for (const n of (Array.isArray(r.json) ? r.json : []) as Record<string, string>[]) {
          const mrc = dollars(n.Mrc), nrc = dollars(n.Nrc)
          if (/^1?[2-9][0-9]{9}$/.test(n.TN ?? '') && String(n.Tier) === '0' && mrc !== null && nrc !== null) out.push({ e164: plus(n.TN), city: n['Rate Center'] || undefined, state: n.State || undefined, mrc, nrc })
        }
      }
      return out.slice(0, limit)
    },
    async buyNumber(e164) {
      const r = await call('POST', '/orderTn', { TN: digits(e164), ...(o.trunkGroup ? { 'Trunk Group': o.trunkGroup } : {}) })
      // Bought only when BulkVS says this very number is active; any other 200 (a page, a pending status) is not known to be bought or not.
      if (r.status === 200 && r.json?.Status === 'Active' && r.json?.TN === digits(e164)) return { ok: true }
      if (r.status === 200) throw new Error(`BulkVS orderTn: unexpected answer ${r.text.slice(0, 200)}`)
      // 400, 403 and 404 mean the order was not placed; 5xx and timeouts may have gone through.
      if ([400, 401, 403, 404].includes(r.status)) throw new CarrierRefused(r.json?.Description || (r.status === 403 ? 'The carrier account has no funds or this service is not enabled.' : r.status === 401 ? 'The carrier refused our API key.' : 'The carrier could not sell this number.'))
      throw new Error(`BulkVS orderTn: ${r.status} ${r.text.slice(0, 200)}`)
    },
    async releaseNumber(e164) {
      const r = await call('DELETE', '/tnRecord?' + q('Number', digits(e164)))
      if (r.status === 404) return 'gone'
      // The description says 200 carries "Success or Failure with Reason".
      if (r.status === 200 && r.json?.Status === 'Success') return 'released'
      if (r.status === 200) throw new CarrierRefused(String(r.json?.Status || 'The carrier did not say it released the number.'))
      return no(r, 'tnRecord delete') // 409: not in a state to disconnect, such as while it is moving
    },
    async validateAddress(a) {
      const s = splitStreet(a.street), r = await call('POST', '/validateAddress', { 'Street Number': s.number, 'Street Name': s.name, ...(a.unit ? { Location: a.unit } : {}), City: a.city, State: a.state, Zip: a.zip })
      if (r.status === 200 && r.json?.Status === 'GEOCODED' && r.json?.AddressID) return { valid: true, id: String(r.json.AddressID) }
      if (r.status === 200 && r.json?.Status) return { valid: false, reason: String(r.json.Status) }
      if (r.status === 404 || r.status === 400) return { valid: false, reason: String(r.json?.Description || 'Unable to Geocode, Please check Address') }
      return no(r, 'validateAddress')
    },
    async setE911(e164, callerName, addressId) {
      const r = await call('POST', '/e911Record', { TN: digits(e164), 'Caller Name': callerName, AddressID: addressId })
      if (r.status === 200 && (!r.json?.Status || r.json.Status === 'Success')) return
      if (r.status === 200) throw new Error(`BulkVS e911Record: unexpected answer ${r.text.slice(0, 200)}`)
      return no(r, 'e911Record')
    },
    async removeE911(e164) {
      const r = await call('DELETE', '/e911Record?' + q('Number', digits(e164)))
      if (r.status === 200 || r.status === 404) return
      return no(r, 'e911Record delete')
    },
    async portability(e164) {
      const r = await call('GET', '/validatePortability?' + q('Number', digits(e164)))
      if (r.status === 200 && typeof r.json?.Portable === 'boolean') return { portable: r.json.Portable }
      if (r.status === 404) return { portable: false } // "Telephone number is not portable"
      if (r.status === 200) throw new Error(`BulkVS validatePortability: unexpected answer ${r.text.slice(0, 200)}`)
      return no(r, 'validatePortability')
    },
    async portIn(p) {
      const s = splitStreet(p.address.street + (p.address.unit ? ' ' + p.address.unit : ''))
      const r = await call('PUT', '/portTn', {
        ReferenceId: p.reference, 'TN List': p.numbers.map(digits), BTN: digits(p.numbers[0]), 'Subscriber Type': 'Business', 'Account Number': p.accountNumber, ...(p.pin ? { Pin: p.pin } : {}),
        Name: p.name, Contact: p.contact, 'Street Number': s.number, 'Street Name': s.name, City: p.address.city, State: p.address.state, Zip: p.address.zip,
        ...(p.due ? { RDD: p.due } : {}), ...(o.trunkGroup ? { 'Trunk Group': o.trunkGroup } : {}),
        // The company signed our letter of authorisation; it goes to the order as a file, so BulkVS is not asked to sign one for us.
        'Sign Loa': false,
      })
      if (r.status === 200 && r.json?.OrderId) return { orderId: String(r.json.OrderId), due: r.json.RDD ? String(r.json.RDD).slice(0, 10) : undefined }
      if (r.status === 200) throw new Error(`BulkVS portTn: unexpected answer ${r.text.slice(0, 200)}`)
      return no(r, 'portTn')
    },
    async portAttach(orderId, note, files) {
      const r = await call('POST', '/portTn?' + q('OrderId', orderId), { Note: note, Attachments: files.map(f => ({ filename: f.name, content: f.data.toString('base64'), contentType: f.type })) })
      if (r.status === 200) return
      return no(r, 'portTn note')
    },
    async portStatus(orderId) {
      const r = await call('GET', '/portTn?' + q('OrderId', orderId))
      if (r.status !== 200) return no(r, 'portTn search')
      const list = r.json?.['TN List']; if (!Array.isArray(list)) throw new Error(`BulkVS portTn search: unexpected answer ${r.text.slice(0, 200)}`)
      return (list as Record<string, string>[]).filter(x => /^1?[2-9][0-9]{9}$/.test(x.TN ?? '')).map(x => ({ e164: plus(x.TN), status: String(x['LNP Status'] ?? '').toUpperCase(), due: x.RDD ? String(x.RDD).slice(0, 10) : undefined, reason: x.Reason || undefined }))
    },
    async registerCampaign(c) {
      const s = splitStreet(c.address.street + (c.address.unit ? ' ' + c.address.unit : ''))
      // BulkVS files the brand and the campaign together at The Campaign Registry. Fields we do not collect (privacy and terms links, the opt-in and opt-out confirmations) are left out.
      const r = await call('PUT', '/campaigns', {
        Tcr_Registered: false, ReferenceId: c.reference, Name: c.legalName, DBA: c.legalName, 'Subscriber Type': SUBSCRIBER[c.entityType] ?? c.entityType, TaxId: c.ein,
        'Street Number': s.number, 'Street Name': s.name, City: c.address.city, State: c.address.state, PostalCode: c.address.zip,
        Contact: c.contactName, Phone: digits(c.contactPhone).slice(-10), Email: c.contactEmail, Website: c.website,
        Description: c.description, Flow: c.optIn, Sample_Message: c.samples[0] ?? '', Help_Message: c.help,
        Notes: [c.samples.length > 1 && `More sample messages: ${c.samples.slice(1).join(' | ')}`, `Opt-out words: ${c.optOutKeywords.join(', ')}`].filter(Boolean).join('\n'),
      })
      if (r.status === 200 && r.json?.OrderId) { const fee = dollars(r.json.Fees); return { orderId: String(r.json.OrderId), status: String(r.json.Status ?? ''), feeCents: fee === null ? null : Math.round(fee * 100) } }
      if (r.status === 200) throw new Error(`BulkVS campaigns: unexpected answer ${r.text.slice(0, 200)}`)
      return no(r, 'campaigns')
    },
    async campaignApproved(tcr) {
      const r = await call('GET', '/campaigns?' + q('Tcr', tcr))
      if (r.status === 404) return null
      if (r.status !== 200 || !Array.isArray(r.json)) return no(r, 'campaigns search')
      const c = (r.json as Record<string, string>[]).find(x => String(x.Tcr).toUpperCase() === tcr.toUpperCase()); return c ? String(c.Approval).toUpperCase() === 'Y' : null
    },
  }
}

/** Null without API credentials: number buying, 911, porting and 10DLC stay with the operator, by hand. BULKVS_API_URL points it at the stand's pretend carrier. */
export function carrierFromEnv(env: Record<string, string | undefined> = process.env): Carrier | null {
  if (!env.BULKVS_API_USER || !env.BULKVS_API_KEY) return null
  return bulkvs({ url: env.BULKVS_API_URL || 'https://portal.bulkvs.com/api/v1.0', user: env.BULKVS_API_USER, key: env.BULKVS_API_KEY, trunkGroup: env.BULKVS_TRUNK_GROUP || undefined })
}
