/**
 * A pretend BulkVS REST API for the test stand: only the requests the core makes (core/src/carrier.ts), kept in memory, shaped as
 * BulkVS's public API description says (https://portal.bulkvs.com/api/v1.0/openapi). Numbers for sale: NPA-200-01XX at tier 0, and NPA-201-01XX at tier 1 for 305.
 * GET /_test/orders lists what was bought; POST /_test/next { status, body, type } makes the next order answer that instead. This folder is also FreeSWITCH's configuration for the pretend carrier; FreeSWITCH ignores this file.
 *   node bulkvs.mjs   (FAKE_BULKVS_PORT=12112, FAKE_BULKVS_USER=stand, FAKE_BULKVS_KEY=stand)
 */
import http from 'node:http'
import { pathToFileURL } from 'node:url'

const AREAS = ['212', '305', '312', '415', '786', '954']

export function fakeBulkvs(o = { user: 'stand', key: 'stand' }) {
  const place = a => ({ rate: a === '212' ? 'New York' : a === '312' ? 'Chicago' : a === '415' ? 'San Francisco' : 'Miami', state: a === '212' ? 'NY' : a === '312' ? 'IL' : a === '415' ? 'CA' : 'FL' })
  const stock = new Map([...AREAS.flatMap(a => Array.from({ length: 40 }, (_, i) => [`1${a}2000${100 + i}`, { ...place(a), tier: '0' }])), ...Array.from({ length: 10 }, (_, i) => [`13052010${100 + i}`, { ...place('305'), tier: '1' }])])
  let next = null
  const orders = [], expected = 'Basic ' + Buffer.from(`${o.user}:${o.key}`).toString('base64')
  return http.createServer((req, res) => {
    let raw = ''
    req.on('data', c => raw += c)
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x'), path = url.pathname.replace(/^\/api\/v1\.0/, ''), q = k => url.searchParams.get(k) ?? ''
      const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
      if (path === '/_test/orders') return json(200, orders)
      if (path === '/_test/next' && req.method === 'POST') { next = JSON.parse(raw); return json(200, { ok: true }) }
      if (req.headers.authorization !== expected) { res.writeHead(401, { 'www-authenticate': 'Basic realm="Restricted"', 'content-type': 'text/html' }); return res.end(' ') }
      if (req.method === 'GET' && path === '/exchanges') {
        const s = q('Search'); if (!/^[0-9]{1,6}$/.test(s)) return json(400, { Description: 'Search value must be 1 to 6 numeric digits' })
        const counts = new Map(); for (const tn of stock.keys()) { const p = tn.slice(1, 7); if (p.startsWith(s)) counts.set(p, (counts.get(p) ?? 0) + 1) }
        const npa = new Map(); for (const [p, n] of counts) npa.set(p.slice(0, 3), (npa.get(p.slice(0, 3)) ?? 0) + n)
        const data = [...[...npa].map(([p, n]) => ({ Prefix: p, Quantity: n, Type: 'NPA' })), ...[...counts].map(([p, n]) => ({ Prefix: p, Quantity: n, Type: 'NPANXX' }))].slice(0, Number(q('Limit')) || 500)
        return json(200, { Search: s, Total: data.length, Limit: Number(q('Limit')) || 500, Data: data })
      }
      if (req.method === 'GET' && path === '/orderTn') {
        if (!/^[0-9]{3}$/.test(q('Npa')) || !/^[0-9]{3}$/.test(q('Nxx'))) return json(400, { Description: 'Npa and Nxx are required' })
        const found = [...stock].filter(([tn]) => tn.slice(1, 7) === q('Npa') + q('Nxx')).slice(0, Number(q('Limit')) || 100).map(([tn, x]) => ({ TN: tn, 'Rate Center': x.rate, State: x.state, Tier: x.tier, 'Per Minute Rate': '0.0003', Mrc: '0.05', Nrc: '0.05' }))
        return found.length ? json(200, found) : json(404, { Description: 'No telephone numbers available' })
      }
      if (req.method === 'POST' && path === '/orderTn') {
        if (next) { const n = next; next = null; res.writeHead(n.status, { 'content-type': n.type ?? 'application/json' }); return res.end(typeof n.body === 'string' ? n.body : JSON.stringify(n.body)) }
        let b; try { b = JSON.parse(raw) } catch { return json(400, { Description: 'Malformed body' }) }
        const x = stock.get(b.TN)
        if (!x) return json(404, { TN: b.TN, Status: 'Failed', Code: '7501', Description: 'Telephone Number not available to Purchase' })
        if (q('Checkonly') === 'true') return json(202, { TN: b.TN, Status: 'Available' })
        stock.delete(b.TN); orders.push({ TN: b.TN, trunkGroup: b['Trunk Group'] ?? null, at: new Date().toISOString() })
        return json(200, { TN: b.TN, Status: 'Active', Routing: { 'Trunk Group': b['Trunk Group'] ?? '' }, 'TN Details': { 'Rate Center': x.rate, State: x.state, Tier: x.tier } })
      }
      json(404, { Description: 'Not here.' })
    })
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.FAKE_BULKVS_PORT || 12112)
  fakeBulkvs({ user: process.env.FAKE_BULKVS_USER || 'stand', key: process.env.FAKE_BULKVS_KEY || 'stand' }).listen(port, '127.0.0.1', () => console.log(`fake BulkVS API on 127.0.0.1:${port}`))
}
