import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import { PlanLimit, requireCapacity } from './billing/caps.ts'
import { CarrierRefused, type Attachment, type Carrier } from './carrier.ts'
import type { Person } from './crm.ts'
import type { Db, Row } from './db.ts'
import { PRODUCT } from './notices.ts'
import { operatorIs } from './owner.ts'

/** What a company reads about 911 at the carrier. The carrier's own words go only to the operator's journal. */
export const E911_TEXT = {
  invalid: 'The carrier could not find this address. Check the street, the city and the ZIP code, then save it again.',
  refused: 'The carrier did not take this number’s address. The operator has been told and will sort it out.',
}

/** The carrier's own words for the operator's journal: never the company's log. */
export const journal = (db: Db, tenant: string | null, action: string, detail: object) =>
  db.system('select carrier_journal($1,$2,$3)', [tenant, action, JSON.stringify(detail)]).catch(e => console.error('carrier journal:', action, e.message))
const said = (e: unknown) => (e as Error).message

/** The name a 911 dispatcher sees: the company's, plain letters, at most 20 characters as BulkVS takes it. */
export const callerName = (name: string) => name.normalize('NFKD').replace(/[^A-Za-z0-9 &.,'-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20).trim() || 'Business'

const busy911 = new Set<string>(), again911 = new Set<string>()
/** Sends a company's 911 addresses to the carrier: each address used by a waiting number is checked once, then each waiting BulkVS number gets its address, or loses it when it has none.
 * An unclear answer leaves it waiting for the hourly check; a refusal is shown to the company with a fixed text and to the operator with the carrier's words. */
export async function syncE911(db: Db, carrier: Carrier | null, tenant: string): Promise<{ sent: number; failed: number }> {
  const out = { sent: 0, failed: 0 }; if (!carrier) return out
  // One run per company at a time; a change during a run makes it run once more.
  if (busy911.has(tenant)) { again911.add(tenant); return out }
  busy911.add(tenant)
  try { do { again911.delete(tenant)
    // A refusal is tried again once a day, as when the account had no funds; the company's own fix (a new address) is not waited for.
    await db.tenant(tenant, q => q(`update numbers set e911_state = 'waiting' where e911_state = 'failed' and e911_reason = $1 and e911_at < now() - interval '1 day'`, [E911_TEXT.refused]))
    const addresses = await db.tenant(tenant, q => q(`select a.* from e911_addresses a where a.carrier_state = 'waiting' and exists (select from numbers n where n.e911_address_id = a.id and n.carrier = 'bulkvs' and n.e911_state = 'waiting')`))
    for (const a of addresses) {
      let check; try { check = await carrier.validateAddress({ street: a.line1, unit: a.line2 || undefined, city: a.city, state: a.state, zip: a.zip }) } catch (e) {
        console.error('911 address check:', tenant, said(e)); if (!(e instanceof CarrierRefused)) continue
        out.failed += (await db.tenant(tenant, q => q(`update numbers set e911_state = 'failed', e911_reason = $2, e911_at = now() where e911_address_id = $1 and e911_state = 'waiting' returning e164`, [a.id, E911_TEXT.refused]))).length
        await journal(db, tenant, 'e911_refused', { address: a.label, error: said(e) }); continue
      }
      // Only if the address is still what was checked: a change meanwhile makes it wait again.
      const same = 'id = $1 and line1 = $2 and line2 = $3 and city = $4 and state = $5 and zip = $6', was = [a.id, a.line1, a.line2, a.city, a.state, a.zip]
      if (check.valid) { await db.tenant(tenant, q => q(`update e911_addresses set carrier_state = 'valid', carrier_id = $7, carrier_reason = null where ${same}`, [...was, check.id])); continue }
      const n = await db.tenant(tenant, async q => {
        if (!(await q(`update e911_addresses set carrier_state = 'invalid', carrier_id = null, carrier_reason = $7 where ${same} returning id`, [...was, E911_TEXT.invalid])).length) return 0
        return (await q(`update numbers set e911_state = 'failed', e911_reason = $2, e911_at = now() where e911_address_id = $1 and e911_state = 'waiting' returning e164`, [a.id, E911_TEXT.invalid])).length
      })
      out.failed += n; await journal(db, tenant, 'e911_address_invalid', { address: a.label, error: check.reason })
    }
    const name = callerName((await db.tenant(tenant, q => q('select name from tenants')))[0]?.name ?? '')
    const numbers = await db.tenant(tenant, q => q(`select n.e164, n.e911_address_id addr, n.e911_sent_address sent, a.carrier_state, a.carrier_id, a.label from numbers n left join e911_addresses a on a.id = n.e911_address_id where n.carrier = 'bulkvs' and n.e911_state = 'waiting' order by n.e164`))
    for (const n of numbers) {
      try {
        if (!n.addr) {
          // No address any more: the carrier's record goes, so responders are not sent to an old place.
          if (n.sent) await carrier.removeE911(n.e164)
          await db.tenant(tenant, q => q(`update numbers set e911_state = null, e911_reason = null, e911_sent_address = null, e911_at = now() where e164 = $1 and e911_address_id is null and e911_state = 'waiting'`, [n.e164])); continue
        }
        if (n.carrier_state === 'invalid') { out.failed += (await db.tenant(tenant, q => q(`update numbers set e911_state = 'failed', e911_reason = $3, e911_at = now() where e164 = $1 and e911_address_id = $2 and e911_state = 'waiting' returning e164`, [n.e164, n.addr, E911_TEXT.invalid]))).length; continue }
        if (n.carrier_state !== 'valid') continue
        await carrier.setE911(n.e164, name, n.carrier_id)
        if ((await db.tenant(tenant, q => q(`update numbers set e911_state = 'sent', e911_reason = null, e911_sent_address = $2, e911_at = now() where e164 = $1 and e911_address_id = $2 and e911_state = 'waiting'
          and exists (select from e911_addresses a where a.id = $2 and a.carrier_id = $3) returning e164`, [n.e164, n.addr, n.carrier_id]))).length) out.sent++
      } catch (e) {
        console.error('911 record:', tenant, n.e164, said(e)); if (!(e instanceof CarrierRefused)) continue
        await db.tenant(tenant, q => q(`update numbers set e911_state = 'failed', e911_reason = $2, e911_at = now() where e164 = $1 and e911_address_id is not distinct from $3 and e911_state = 'waiting'`, [n.e164, E911_TEXT.refused, n.addr]))
        out.failed++; await journal(db, tenant, 'e911_refused', { number: n.e164, address: n.label ?? null, error: said(e) })
      }
    }
  } while (again911.has(tenant)) } finally { busy911.delete(tenant) }
  return out
}

/** Gives numbers that left us back to the carrier, or only this one. A failure stays queued and is tried again; the journal has it once a day, with the carrier's words. */
export async function releaseNumbers(db: Db, carrier: Carrier | null, only?: string): Promise<{ e164: string; outcome: string }[]> {
  if (!carrier) return []
  const out: { e164: string; outcome: string }[] = []
  for (const r of await db.system('select * from releases_due($1)', [only ?? null])) {
    const [outcome, error] = await carrier.releaseNumber(r.e164).then(x => [x, null], e => ['failed', said(e)])
    const o = await db.system('select release_result($1,$2,$3) o', [r.id, outcome, error]).then(x => x[0].o as string, e => { console.error('number release result:', r.e164, outcome, said(e)); return 'failed' })
    out.push({ e164: r.e164, outcome: o })
    if (error) console.error('number release:', r.e164, error)
  }
  return out
}

/** The letter of authorisation the company signed, as a one-page PDF for the carrier. Plain ASCII in Helvetica: nothing to install. */
export function loaPdf(lines: string[]): Buffer {
  const wrap = (s: string) => { const out: string[] = []; let line = ''; for (const w of s.split(/\s+/)) { if (line && (line + ' ' + w).length > 92) { out.push(line); line = w } else line = line ? line + ' ' + w : w } out.push(line); return out }
  const ascii = (s: string) => s.normalize('NFKD').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[^\x20-\x7e]/g, '?').replace(/([\\()])/g, '\\$1')
  const text = lines.flatMap(l => l ? wrap(l) : ['']).slice(0, 55).map((l, i) => `BT /F1 ${i === 0 ? 14 : 10} Tf 56 ${770 - i * 13} Td (${ascii(l)}) Tj ET`).join('\n')
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${Buffer.byteLength(text, 'latin1')} >>\nstream\n${text}\nendstream`]
  let pdf = '%PDF-1.4\n'; const at: number[] = []
  objects.forEach((o, i) => { at.push(Buffer.byteLength(pdf, 'latin1')); pdf += `${i + 1} 0 obj\n${o}\nendobj\n` })
  const xref = Buffer.byteLength(pdf, 'latin1')
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

const addressLine = (a: Record<string, string> = {}) => [a.street, a.unit, a.city, [a.state, a.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ')
const EXT: Record<string, string> = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg' }
/** What goes to the carrier with a number move: the signed letter and the company's latest bill. Throws when the bill is not on disk. */
export async function portFiles(r: Row, company: string, recordingsDir: string): Promise<Attachment[]> {
  const root = path.resolve(recordingsDir), f = r.bill_file && path.resolve(root, r.bill_file)
  if (!f || !f.startsWith(root + path.sep)) throw new Error('the bill is not on the server')
  const signed = new Date(r.loa_signed_at)
  const loa = loaPdf(['Letter of Authorization', '', `Company: ${company}`, `Numbers: ${(r.numbers as string[]).join(', ')}`, `Current carrier: ${r.carrier}, account number ${r.account_number}`, `Service address: ${addressLine(r.service_address)}`, `Authorized person: ${r.authorized_name}`, '',
    `I authorize ${PRODUCT} to act as my agent to move the numbers above from ${r.carrier || 'my current carrier'} to it. I am ${r.authorized_name} or may act for them, and the details above are true. Service with the current carrier for these numbers ends once they move.`, '',
    `Signed electronically by typing the name "${r.loa_name}" and ticking "I agree" on ${signed.toISOString().replace('T', ' ').slice(0, 19)} UTC, from the internet address ${r.loa_ip}.`])
  return [{ name: 'Letter_Of_Authorization.pdf', type: 'application/pdf', data: loa }, { name: `Bill.${EXT[r.bill_type] ?? 'pdf'}`, type: r.bill_type, data: await readFile(f) }]
}

export interface Follow { recordingsDir: string; reload(tenantId: string): void; portMail(tenantId: string, requestId: string): void; tendlcMail(tenantId: string, campaignId: string | null): void }
const MOVED = ['COMPLETE'], DATED = ['FOC', 'COMPLETE'], TROUBLE = ['EXCEPTION', 'CANCELLED', 'REJECTED', 'REQUESTED_SUPP']

/** The orders staff placed, as the carrier sees them now: a campaign approved, a move dated or done (its numbers then join the company, as staff add them), files not yet attached sent again.
 * A problem the carrier reports goes to the operator's journal when it changes; staff decide. */
export async function followOrders(db: Db, carrier: Carrier | null, f: Follow) {
  if (!carrier) return
  for (const k of await db.system('select * from carrier_orders_due()')) {
    try {
      if (k.kind === 'tendlc') {
        if (!k.tcr) continue // waits for staff to enter the campaign's id from BulkVS
        const ok = await carrier.campaignApproved(k.tcr)
        if (ok) { const o = (await db.system('select carrier_tendlc_approved($1) o', [k.id]))[0].o; if (o.outcome === 'ok') f.tendlcMail(o.tenant, o.campaign) }
        else await db.system('select carrier_order_seen($1,$2,null)', [k.id, ok === null ? 'not found' : 'waiting'])
        continue
      }
      if (!k.attached) {
        const r = (await db.tenant(k.company_id, q => q('select r.*, (select name from tenants) company from port_requests r where r.id = $1', [k.item_id])))[0]
        try { if (r) { await carrier.portAttach(k.order_id, 'Letter of authorization and the latest bill.', await portFiles(r, r.company, f.recordingsDir)); await db.system('select carrier_order_seen($1,null,true)', [k.id]) } }
        catch (e) { if (k.carrier_status !== 'files not sent') { await journal(db, k.company_id, 'port_attach_failed', { request: k.item_id, order: k.order_id, error: said(e) }); await db.system('select carrier_order_seen($1,$2,null)', [k.id, 'files not sent']) } }
      }
      const lines = await carrier.portStatus(k.order_id); if (!lines.length) continue
      const statuses = [...new Set(lines.map(l => l.status))].sort(), due = lines.map(l => l.due).filter((d): d is string => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().at(-1)
      const summary = statuses.join(', ') + (due ? ` ${due}` : '')
      if (statuses.some(s => TROUBLE.includes(s))) {
        if (summary !== k.carrier_status) await journal(db, k.company_id, 'port_carrier_problem', { request: k.item_id, order: k.order_id, numbers: lines.map(l => ({ number: l.e164, status: l.status, reason: l.reason ?? null })) })
        await db.system('select carrier_order_seen($1,$2,null)', [k.id, summary]); continue
      }
      await db.system('select carrier_order_seen($1,$2,null)', [k.id, summary])
      if (lines.every(l => MOVED.includes(l.status))) await moveDone(db, k, lines.map(l => l.e164), f)
      else if (due && lines.every(l => DATED.includes(l.status))) {
        const o = (await db.system('select carrier_port_moved($1,$2,$3,$4) o', [k.id, 'scheduled', due, 'The carrier set the date.']))[0].o; if (o.outcome === 'ok') f.portMail(o.tenant, o.request)
      }
    } catch (e) { console.error('carrier order:', k.kind, k.order_id, said(e)) }
  }
}

/** Done, and its numbers join the company within its plan, in one transaction; a number that is somewhere already, or over the plan, is listed in the journal for staff. */
async function moveDone(db: Db, k: Row, done: string[], f: Follow) {
  const skipped: { number: string; why: string }[] = []
  const o = await db.tenant(k.company_id, async q => {
    const o = (await q('select carrier_port_moved($1,$2,null,$3) o', [k.id, 'done', 'The carrier moved the numbers.']))[0].o
    if (o.outcome === 'ok') for (const n of o.numbers as string[]) {
      if (!done.includes(n)) { skipped.push({ number: n, why: 'The carrier did not list it as moved.' }); continue }
      await q('savepoint number')
      try { await requireCapacity(q, 'numbers'); await q('select carrier_port_number($1,$2)', [k.id, n]) } catch (e) {
        await q('rollback to savepoint number'); const x = e as Error & { code?: string }
        if (x instanceof PlanLimit) skipped.push({ number: n, why: x.message })
        else if (x.code === '23505') skipped.push({ number: n, why: (await q('select 1 from numbers where e164 = $1', [n])).length ? 'Already this company’s number.' : 'Belongs to another company. Not moved over.' })
        else throw e
      }
    }
    return o
  })
  if (o.outcome !== 'ok') return
  if (skipped.length) await journal(db, k.company_id, 'port_carrier_update', { request: k.item_id, order: k.order_id, notAdded: skipped })
  f.reload(o.tenant); f.portMail(o.tenant, o.request)
}

/** Every hour: 911 records still waiting, the orders staff placed, and numbers to give back. Nothing without a carrier. */
let ticking = false
export async function carrierTick(db: Db, carrier: Carrier | null, f: Follow) {
  if (!carrier || ticking) return { e911: 0, released: 0 }
  ticking = true; let sent = 0, released = 0
  // Each part on its own: one failing does not stop the others.
  try {
    try { for (const { e911_due: t } of await db.system('select e911_due($1)', [E911_TEXT.refused])) sent += (await syncE911(db, carrier, t).catch(e => { console.error('911 sending:', t, said(e)); return { sent: 0 } })).sent } catch (e) { console.error('911 sending:', said(e)) }
    await followOrders(db, carrier, f).catch(e => console.error('carrier orders:', said(e)))
    released = (await releaseNumbers(db, carrier).catch(e => { console.error('number release:', said(e)); return [] })).filter(r => r.outcome === 'released' || r.outcome === 'gone').length
  } finally { ticking = false }
  return { e911: sent, released }
}

const ORDER: Record<string, [string, number]> = { missing: ['Order not found, or it is not waiting for a check.', 404] }
/** Staff, after an unclear answer, say what they saw at BulkVS; and enter a campaign's id from BulkVS, so the hourly check can ask for its approval. */
export function carrierOrderRoutes(root: FastifyInstance, db: Db) {
  const staff = { preHandler: operatorIs('owner', 'support') }, me = (r: { user?: Person }) => r.user!.id, params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } }
  const no = (m: [string, number]) => Object.assign(new Error(m[0]), { statusCode: m[1] })
  root.post<{ Params: { id: string }; Body: { orderId?: string } }>('/api/owner/carrier-orders/:id/checked', { ...staff, schema: { params, body: { type: 'object', additionalProperties: false, properties: { orderId: { type: 'string', pattern: '^[A-Za-z0-9-]{0,40}$' } } } } }, async req => {
    if (!(await db.system('select desk_carrier_checked($1,$2,$3) ok', [me(req), req.params.id, req.body.orderId ?? null]))[0].ok) throw no(ORDER.missing); return { ok: true }
  })
  root.post<{ Params: { id: string }; Body: { tcr: string } }>('/api/owner/carrier-orders/:id/tcr', { ...staff, schema: { params, body: { type: 'object', additionalProperties: false, required: ['tcr'], properties: { tcr: { type: 'string', pattern: '^\\s*[A-Za-z0-9]{3,20}\\s*$' } } } } }, async req => {
    if (!(await db.system('select desk_carrier_tcr($1,$2,$3) ok', [me(req), req.params.id, req.body.tcr]))[0].ok) throw no(['Only a campaign sent to BulkVS takes its id.', 409]); return { ok: true }
  })
}
/** The orders of one item for staff, newest first; the fee only for the owner role. */
export const ordersOf = async (db: Db, by: string, tenant: string, kind: string, item?: string) => (await db.system('select * from desk_carrier_orders($1,$2)', [by, tenant]))
  .filter(o => o.kind === kind && (!item || o.item_id === item)).map(o => ({ id: o.id, item: o.item_id, orderId: o.order_id, state: o.state, tcr: o.tcr, feeCents: o.fee_cents, carrierStatus: o.carrier_status, attached: o.attached, createdAt: o.created_at, checkedAt: o.checked_at }))
