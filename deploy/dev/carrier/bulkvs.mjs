/**
 * A pretend BulkVS REST API for the test stand: only the requests the core makes (core/src/carrier.ts), kept in memory, shaped as
 * BulkVS's public API description says (https://portal.bulkvs.com/api/v1.0/openapi). Numbers for sale are fictional: NPA-555-01XX.
 * GET /_test/orders lists what was bought. This folder is also FreeSWITCH's configuration for the pretend carrier; FreeSWITCH ignores this file.
 *   node bulkvs.mjs   (FAKE_BULKVS_PORT=12112, FAKE_BULKVS_USER=stand, FAKE_BULKVS_KEY=stand)
 */
import http from 'node:http'
import { pathToFileURL } from 'node:url'

const AREAS = ['212', '305', '312', '415', '786', '954']

export function fakeBulkvs(o = { user: 'stand', key: 'stand' }) {
  const stock = new Map(AREAS.flatMap(a => Array.from({ length: 40 }, (_, i) => [`1${a}5550${100 + i}`, { rate: a === '212' ? 'New York' : a === '312' ? 'Chicago' : a === '415' ? 'San Francisco' : 'Miami', state: a === '212' ? 'NY' : a === '312' ? 'IL' : a === '415' ? 'CA' : 'FL' }])))
  const orders = [], expected = 'Basic ' + Buffer.from(`${o.user}:${o.key}`).toString('base64')
  return http.createServer((req, res) => {
    let raw = ''
    req.on('data', c => raw += c)
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x'), path = url.pathname.replace(/^\/api\/v1\.0/, ''), q = k => url.searchParams.get(k) ?? ''
      const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
      if (path === '/_test/orders') return json(200, orders)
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
        const found = [...stock].filter(([tn]) => tn.slice(1, 7) === q('Npa') + q('Nxx')).slice(0, Number(q('Limit')) || 100).map(([tn, x]) => ({ TN: tn, 'Rate Center': x.rate, State: x.state, Tier: '0', 'Per Minute Rate': '0.0003', Mrc: '0.05', Nrc: '0.05' }))
        return found.length ? json(200, found) : json(404, { Description: 'No telephone numbers available' })
      }
      if (req.method === 'POST' && path === '/orderTn') {
        let b; try { b = JSON.parse(raw) } catch { return json(400, { Description: 'Malformed body' }) }
        const x = stock.get(b.TN)
        if (!x) return json(404, { TN: b.TN, Status: 'Failed', Code: '7501', Description: 'Telephone Number not available to Purchase' })
        if (q('Checkonly') === 'true') return json(202, { TN: b.TN, Status: 'Available' })
        stock.delete(b.TN); orders.push({ TN: b.TN, trunkGroup: b['Trunk Group'] ?? null, at: new Date().toISOString() })
        return json(200, { TN: b.TN, Status: 'Active', Routing: { 'Trunk Group': b['Trunk Group'] ?? '' }, 'TN Details': { 'Rate Center': x.rate, State: x.state, Tier: '0' } })
      }
      json(404, { Description: 'Not here.' })
    })
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.FAKE_BULKVS_PORT || 12112)
  fakeBulkvs({ user: process.env.FAKE_BULKVS_USER || 'stand', key: process.env.FAKE_BULKVS_KEY || 'stand' }).listen(port, '127.0.0.1', () => console.log(`fake BulkVS API on 127.0.0.1:${port}`))
}
