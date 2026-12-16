/**
 * A pretend BulkVS REST API for the test stand: only the requests the core makes (core/src/carrier.ts), kept in memory, shaped as
 * BulkVS's public API description says (https://portal.bulkvs.com/api/v1.0/openapi). Numbers for sale: NPA-200-01XX at tier 0 ($0.05 a month, nothing once), and NPA-201-01XX at tier 1 for 305.
 * Addresses whose street name has "Nowhere" in it are not found. Numbers ending in 0000 are not portable.
 * For tests and the stand:
 *   GET /_test/orders           what was bought
 *   GET /_test/state            911 records, port orders (with their files' names and sizes), campaigns, released numbers
 *   POST /_test/next            { status, body, type, path? } makes the next request to that path ("POST /orderTn" when left out) answer this instead
 *   POST /_test/port            { orderId, status, rdd?, reason? } sets the status of every number of a port order
 *   POST /_test/campaign        { orderId, tcr, approval } gives a campaign its TCR id and approval (Y or N)
 * This folder is also FreeSWITCH's configuration for the pretend carrier; FreeSWITCH ignores this file.
 *   node bulkvs.mjs   (FAKE_BULKVS_PORT=12112, FAKE_BULKVS_USER=stand, FAKE_BULKVS_KEY=stand)
 */
import http from 'node:http'
import { pathToFileURL } from 'node:url'

const AREAS = ['212', '305', '312', '415', '786', '954']

export function fakeBulkvs(o = { user: 'stand', key: 'stand' }) {
  const place = a => ({ rate: a === '212' ? 'New York' : a === '312' ? 'Chicago' : a === '415' ? 'San Francisco' : 'Miami', state: a === '212' ? 'NY' : a === '312' ? 'IL' : a === '415' ? 'CA' : 'FL' })
  const stock = new Map([...AREAS.flatMap(a => Array.from({ length: 40 }, (_, i) => [`1${a}2000${100 + i}`, { ...place(a), tier: '0', mrc: '0.05', nrc: '0.00' }])), ...Array.from({ length: 10 }, (_, i) => [`13052010${100 + i}`, { ...place('305'), tier: '1', mrc: '0.50', nrc: '1.00' }])])
  const next = new Map(), orders = [], owned = new Set(), released = [], addresses = new Map(), e911 = new Map(), ports = new Map(), campaigns = new Map(), expected = 'Basic ' + Buffer.from(`${o.user}:${o.key}`).toString('base64')
  let n = 0
  return http.createServer((req, res) => {
    let raw = ''
    req.on('data', c => raw += c)
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x'), path = url.pathname.replace(/^\/api\/v1\.0/, ''), q = k => url.searchParams.get(k) ?? ''
      const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
      const body = () => { try { return JSON.parse(raw) } catch { return null } }
      if (path === '/_test/orders') return json(200, orders)
      if (path === '/_test/state') return json(200, { e911: Object.fromEntries(e911), ports: Object.fromEntries([...ports].map(([k, p]) => [k, { ...p, files: p.files.map(f => ({ name: f.filename, type: f.contentType, size: Buffer.from(f.content, 'base64').length })) }])), campaigns: Object.fromEntries(campaigns), released, owned: [...owned] })
      if (path === '/_test/next' && req.method === 'POST') { const b = body(); next.set(b.path ?? 'POST /orderTn', b); return json(200, { ok: true }) }
      if (path === '/_test/port' && req.method === 'POST') { const b = body(), p = ports.get(b.orderId); if (!p) return json(404, {}); for (const l of p.lines) Object.assign(l, { 'LNP Status': b.status, RDD: b.rdd ?? l.RDD, Reason: b.reason }); if (b.status === 'COMPLETE') for (const l of p.lines) owned.add(l.TN); return json(200, { ok: true }) }
      if (path === '/_test/campaign' && req.method === 'POST') { const b = body(), c = [...campaigns.values()].find(x => x.OrderId === b.orderId); if (!c) return json(404, {}); Object.assign(c, { Tcr: b.tcr, Approval: b.approval }); return json(200, { ok: true }) }
      if (req.headers.authorization !== expected) { res.writeHead(401, { 'www-authenticate': 'Basic realm="Restricted"', 'content-type': 'text/html' }); return res.end(' ') }
      const planned = next.get(`${req.method} ${path}`)
      if (planned) { next.delete(`${req.method} ${path}`); res.writeHead(planned.status, { 'content-type': planned.type ?? 'application/json' }); return res.end(typeof planned.body === 'string' ? planned.body : JSON.stringify(planned.body)) }
      if (req.method === 'GET' && path === '/exchanges') {
        const s = q('Search'); if (!/^[0-9]{1,6}$/.test(s)) return json(400, { Description: 'Search value must be 1 to 6 numeric digits' })
        const counts = new Map(); for (const tn of stock.keys()) { const p = tn.slice(1, 7); if (p.startsWith(s)) counts.set(p, (counts.get(p) ?? 0) + 1) }
        const npa = new Map(); for (const [p, n] of counts) npa.set(p.slice(0, 3), (npa.get(p.slice(0, 3)) ?? 0) + n)
        const data = [...[...npa].map(([p, n]) => ({ Prefix: p, Quantity: n, Type: 'NPA' })), ...[...counts].map(([p, n]) => ({ Prefix: p, Quantity: n, Type: 'NPANXX' }))].slice(0, Number(q('Limit')) || 500)
        return json(200, { Search: s, Total: data.length, Limit: Number(q('Limit')) || 500, Data: data })
      }
      if (req.method === 'GET' && path === '/orderTn') {
        if (!/^[0-9]{3}$/.test(q('Npa')) || !/^[0-9]{3}$/.test(q('Nxx'))) return json(400, { Description: 'Npa and Nxx are required' })
        const found = [...stock].filter(([tn]) => tn.slice(1, 7) === q('Npa') + q('Nxx')).slice(0, Number(q('Limit')) || 100).map(([tn, x]) => ({ TN: tn, 'Rate Center': x.rate, State: x.state, Tier: x.tier, 'Per Minute Rate': '0.0003', Mrc: x.mrc, Nrc: x.nrc }))
        return found.length ? json(200, found) : json(404, { Description: 'No telephone numbers available' })
      }
      if (req.method === 'POST' && path === '/orderTn') {
        const b = body(); if (!b) return json(400, { Description: 'Malformed body' })
        const x = stock.get(b.TN)
        if (!x) return json(404, { TN: b.TN, Status: 'Failed', Code: '7501', Description: 'Telephone Number not available to Purchase' })
        if (q('Checkonly') === 'true') return json(202, { TN: b.TN, Status: 'Available' })
        stock.delete(b.TN); owned.add(b.TN); orders.push({ TN: b.TN, trunkGroup: b['Trunk Group'] ?? null, at: new Date().toISOString() })
        return json(200, { TN: b.TN, Status: 'Active', Routing: { 'Trunk Group': b['Trunk Group'] ?? '' }, 'TN Details': { 'Rate Center': x.rate, State: x.state, Tier: x.tier } })
      }
      if (req.method === 'DELETE' && path === '/tnRecord') {
        const tn = q('Number'); if (!/^1[0-9]{10}$/.test(tn)) return json(400, { Description: 'Telephone Number Missing, Invalid or Malformed' })
        if (!owned.delete(tn)) return json(404, { Description: 'Telephone number not found' })
        released.push(tn); e911.delete(tn); return json(200, { Status: 'Success', TN: tn })
      }
      if (req.method === 'POST' && path === '/validateAddress') {
        const b = body(); if (!b || !b['Street Name'] || !b.City || !b.State || !b.Zip) return json(400, { Description: 'Property missing, invalid or malformed' })
        if (/nowhere/i.test(b['Street Name'])) return json(200, { Status: 'INVALID ADDRESS' })
        const id = String(4742627671596471910n + BigInt(++n)); addresses.set(id, b)
        return json(200, { Status: 'GEOCODED', AddressID: id, 'Address Line 1': `${b['Street Number']} ${b['Street Name']}`.trim(), 'Address Line 2': b.Location ?? '', City: b.City, State: b.State, Zip: b.Zip })
      }
      if (req.method === 'POST' && path === '/e911Record') {
        const b = body(); if (!b || !/^1[0-9]{10}$/.test(b.TN ?? '') || !b['Caller Name'] || String(b['Caller Name']).length > 20) return json(400, { Description: 'Telephone number, caller name, or AddressID is missing, invalid, or malformed' })
        const a = addresses.get(b.AddressID); if (!a) return json(404, { Description: 'AddressID not found please ensure that you have run validateAddress' })
        if (!owned.has(b.TN)) return json(409, { Description: 'Unable to provision telephone number' })
        e911.set(b.TN, { 'Caller Name': b['Caller Name'], AddressID: b.AddressID }); return json(200, { Status: 'Success', TN: b.TN, 'Caller Name': b['Caller Name'], City: a.City, State: a.State, Zip: a.Zip })
      }
      if (req.method === 'DELETE' && path === '/e911Record') { return e911.delete(q('Number')) ? json(200, { Status: 'Success', TN: q('Number') }) : json(404, { Description: 'Telephone number not found' }) }
      if (req.method === 'GET' && path === '/validatePortability') {
        const tn = q('Number'); if (!/^1[0-9]{10}$/.test(tn)) return json(400, { Description: 'Telephone number or other property missing, invalid or malformed' })
        if (tn.endsWith('0000')) return json(404, { Description: 'Telephone number is not portable' })
        return json(200, { TN: tn, Portable: true, 'Losing Carrier': 'Another Carrier', Tier: '0', 'Rate Center': 'Miami', State: 'FL', 'Per Minute Rate': '0.0003', Mrc: '0.05', 'LNP Fee': '0.00' })
      }
      if (req.method === 'PUT' && path === '/portTn') {
        const b = body(); if (!b || !Array.isArray(b['TN List']) || !b['TN List'].length || !b['Account Number'] || !b.Name || !b.Zip) return json(400, { Description: 'Property missing, invalid or malformed' })
        const bad = b['TN List'].find(t => t.endsWith('0000')); if (bad) return json(404, { TN: bad, Code: '7402', Description: 'Numbers(s) not Portable' })
        const id = String(140543 + ++n); ports.set(id, { order: b, files: [], notes: [], lines: b['TN List'].map(t => ({ TN: t, 'LNP Status': 'SUBMITTED', RDD: b.RDD ? `${b.RDD} 11:30:00` : undefined })) })
        return json(200, { OrderId: id, CustOrderId: b.ReferenceId, RDD: b.RDD ? `${b.RDD} 11:30:00` : '' })
      }
      if (req.method === 'POST' && path === '/portTn') {
        const p = ports.get(q('OrderId')), b = body(); if (!p) return json(404, { Description: 'ID Not Found' }); if (!b) return json(400, { Description: 'Malformed body' })
        if (b.Note) p.notes.push(b.Note); p.files.push(...(b.Attachments ?? [])); return json(200, { Status: 'Success' })
      }
      if (req.method === 'GET' && path === '/portTn') {
        const id = q('OrderId'), p = ports.get(id); if (!p) return json(404, { Description: 'ID Not Found' })
        return json(200, { 'Order Details': { OrderId: id, ReferenceId: p.order.ReferenceId, 'Losing Carrier': 'Another Carrier', Tier: '0', 'Trunk Group': p.order['Trunk Group'] ?? '', BTN: p.order.BTN }, 'End User Info': { Name: p.order.Name, Contact: p.order.Contact, Zip: p.order.Zip }, 'TN List': p.lines })
      }
      if (req.method === 'PUT' && path === '/campaigns') {
        const b = body(); if (!b || !b.Name || !b.TaxId || !b.Description) return json(400, { Description: 'Property missing, invalid or malformed' })
        const id = String(140543 + ++n); campaigns.set(id, { OrderId: id, ReferenceId: b.ReferenceId, Brand: b.DBA || b.Name, Tcr: null, Approval: 'N', sent: b })
        return json(200, { OrderId: id, ReferenceId: b.ReferenceId, Status: 'PENDING', Tcr_Registered: false, Fees: '36.00' })
      }
      if (req.method === 'GET' && path === '/campaigns') {
        const t = q('Tcr').toUpperCase(), found = [...campaigns.values()].filter(c => c.Tcr && (!t || c.Tcr.toUpperCase() === t)).map(c => ({ Tcr: c.Tcr, Brand: c.Brand, Count: '0', Approval: c.Approval, 'Activation Date': '' }))
        return found.length ? json(200, found) : json(404, { Description: 'Campaign not found' })
      }
      json(404, { Description: 'Not here.' })
    })
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.FAKE_BULKVS_PORT || 12112)
  fakeBulkvs({ user: process.env.FAKE_BULKVS_USER || 'stand', key: process.env.FAKE_BULKVS_KEY || 'stand' }).listen(port, '127.0.0.1', () => console.log(`fake BulkVS API on 127.0.0.1:${port}`))
}
