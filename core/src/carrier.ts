/** Numbers for sale at the carrier. Written from BulkVS's public API description (portal.bulkvs.com/api/v1.0/openapi); not yet tried against a real account. */
export interface Available { e164: string; city?: string; state?: string }
export interface Carrier {
  /** Numbers for sale in one area code; empty when there are none. */
  searchNumbers(o: { areaCode: string; limit?: number }): Promise<Available[]>
  /** Throws CarrierRefused when the carrier said no for certain; any other error may mean the number was bought anyway. */
  buyNumber(e164: string): Promise<{ ok: true }>
}
/** The carrier answered and nothing was bought, so it may be asked again freely. */
export class CarrierRefused extends Error {}

const digits = (e164: string) => e164.replace(/^\+/, '') // BulkVS writes numbers as 11 digits: 13109060901
const plus = (tn: string) => (tn.length === 10 ? '+1' : '+') + tn

/** HTTP Basic with the API user and key from the BulkVS portal. `trunkGroup`, when set, routes the bought number to our SIP trunk; otherwise the account's default applies. */
export function bulkvs(o: { url: string; user: string; key: string; trunkGroup?: string; get?: typeof fetch }): Carrier {
  const http = o.get ?? fetch, auth = 'Basic ' + Buffer.from(`${o.user}:${o.key}`).toString('base64'), base = o.url.replace(/\/+$/, '')
  const call = async (method: string, path: string, body?: object) => {
    const r = await http(base + path, { method, headers: { authorization: auth, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000) })
    const text = await r.text(); let json: any = null; try { json = text ? JSON.parse(text) : null } catch { /* an HTML or empty answer */ }
    return { status: r.status, json, text }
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
        // Tier 0 only until BulkVS's prices for the other tiers are checked: their monthly cost may be above what the plan charges.
        for (const n of (Array.isArray(r.json) ? r.json : []) as Record<string, string>[]) if (/^1?[2-9][0-9]{9}$/.test(n.TN ?? '') && String(n.Tier) === '0') out.push({ e164: plus(n.TN), city: n['Rate Center'] || undefined, state: n.State || undefined })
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
  }
}

/** Null without API credentials: number buying is off. BULKVS_API_URL points it at the stand's pretend carrier. */
export function carrierFromEnv(env: Record<string, string | undefined> = process.env): Carrier | null {
  if (!env.BULKVS_API_USER || !env.BULKVS_API_KEY) return null
  return bulkvs({ url: env.BULKVS_API_URL || 'https://portal.bulkvs.com/api/v1.0', user: env.BULKVS_API_USER, key: env.BULKVS_API_KEY, trunkGroup: env.BULKVS_TRUNK_GROUP || undefined })
}
