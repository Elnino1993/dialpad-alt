import { createReadStream } from 'node:fs'
import { mkdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import type { FastifyInstance } from 'fastify'
import { sha256, token } from './auth.ts'
import { CLOSED, type Payments } from './billing/payments.ts'
import type { Carrier } from './carrier.ts'
import { releaseNumbers } from './carrierWork.ts'
import type { Person } from './crm.ts'
import type { Db, Query, Row } from './db.ts'
import type { Mailer } from './mail.ts'
import { PRODUCT, sendLater } from './notices.ts'
import { operatorIs } from './owner.ts'
import { DEFAULT_TEXT, speechFile } from './voice.ts'

const DAY = 86400_000, LINK_DAYS = 7
const uuid = { type: 'string', format: 'uuid' }, idParams = { type: 'object', properties: { id: uuid } }, tokenParams = { type: 'object', properties: { token: { type: 'string', pattern: '^[A-Za-z0-9_-]{20,100}$' }, id: uuid } }
const nameBody = { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string', minLength: 1, maxLength: 200 } } }
const no = (message: string, statusCode = 409) => Object.assign(new Error(message), { statusCode })
const inside = (root: string, p: string) => { const f = path.resolve(root, p); return f.startsWith(path.resolve(root) + path.sep) ? f : null }
const day = (d: Date) => d.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' })

/** One cell: always quoted. A text a spreadsheet would run as a formula starts with an apostrophe; phone numbers such as +13055550123 stay as they are. */
const cell = (v: unknown) => { let s = v == null ? '' : v instanceof Date ? v.toISOString() : String(v); if (/^[=@\t\r]/.test(s) || /^[+-]/.test(s) && !/^[+-][\d ().-]*$/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"' }
/** UTF-8 with a byte order mark, so a spreadsheet opens names with accents right. */
export const csv = (head: string[], rows: unknown[][]) => Buffer.from('﻿' + [head, ...rows].map(r => r.map(cell).join(',')).join('\r\n') + '\r\n')

/** A .zip with each file deflated, as Windows and macOS open without extra programs. No zip64: an archive of CSV text stays far below 4 GB. */
export function zip(files: { name: string; data: Buffer }[], at = new Date()): Buffer {
  const time = at.getHours() << 11 | at.getMinutes() << 5 | at.getSeconds() >> 1, date = (at.getFullYear() - 1980) << 9 | (at.getMonth() + 1) << 5 | at.getDate()
  const out: Buffer[] = [], dir: Buffer[] = []; let offset = 0
  for (const f of files) {
    const name = Buffer.from(f.name), body = deflateRawSync(f.data), crc = crc32(f.data)
    if (f.data.length > 0xfffffffe || offset + body.length > 0xfffffffe) throw new Error('The archive is too big.')
    const local = Buffer.alloc(30), central = Buffer.alloc(46)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8); local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12); local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(f.data.length, 22); local.writeUInt16LE(name.length, 26)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(8, 10); central.writeUInt16LE(time, 12); central.writeUInt16LE(date, 14); central.writeUInt32LE(crc, 16); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(f.data.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42)
    out.push(local, name, body); dir.push(central, name); offset += 30 + name.length + body.length
  }
  const cd = Buffer.concat(dir), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...out, cd, end])
}

/** Everything the company wrote down, as CSV files: its customers' data, number moves (without the PIN), 911 addresses and text messaging registration. Times are UTC. Recordings are listed with links that work as long as the archive does. */
export async function exportFiles(q: Query, recordingLink: (callId: string) => string, roomLink: (id: string) => string) {
  const contacts = await q(`select c.name, c.phone, c.email, c.stage, c.source, c.city, c.state, u.name owner, c.notes, c.created_at from contacts c left join users u on u.id = c.owner_id order by c.created_at, c.id`)
  const calls = await q(`select k.started_at, k.direction, k.customer, k.line, u.name person, coalesce(extract(epoch from k.ended_at - k.answered_at)::int, 0) talk, k.status, k.outcome, k.note from calls k left join users u on u.id = k.user_id order by k.started_at, k.id`)
  const tasks = await q(`select t.title, t.due_at, t.done_at, o.name owner, c.name contact, c.phone, t.created_at from tasks t left join users o on o.id = t.owner_id left join contacts c on c.id = t.contact_id order by t.created_at, t.id`)
  const notes = await q(`select n.at, c.name contact, c.phone, u.name author, n.body from contact_notes n join contacts c on c.id = n.contact_id left join users u on u.id = n.user_id order by n.at, n.id`)
  const recordings = await q(`select r.call_id, k.started_at, k.direction, k.customer, u.name person, r.kind from recordings r join calls k on k.id = r.call_id left join users u on u.id = k.user_id order by k.started_at, r.call_id`)
  const meetings = await q(`select m.id, m.started_at, m.ended_at, r.name room from room_recordings m left join conference_rooms r on r.id = m.room_id order by m.started_at, m.id`)
  const place = (c: string) => `concat_ws(', ', nullif(${c}->>'street', ''), nullif(${c}->>'unit', ''), nullif(${c}->>'city', ''), nullif(trim(concat_ws(' ', ${c}->>'state', ${c}->>'zip')), ''))`
  // Number moves without the PIN or the bill; the 911 addresses; the text messaging registration.
  const ports = await q(`select created_at, status, array_to_string(numbers, ' ') numbers, carrier, account_number, authorized_name, ${place('service_address')} address, loa_name, loa_signed_at, foc_date::text foc, reason, notes from port_requests order by created_at, id`)
  const e911 = await q(`select label, line1, line2, city, state, zip, created_at from e911_addresses order by created_at, id`)
  const brands = await q(`select legal_name, ein, entity_type, vertical, website, ${place('address')} address, contact_name, contact_email, contact_phone, status, reason, updated_at from tendlc_brands`)
  const campaigns = await q(`select use_case, description, array_to_string(sample_messages, ' | ') samples, opt_in, array_to_string(opt_out_keywords, ' ') opt_out, help_message, array_to_string(numbers, ' ') numbers, status, reason, created_at from tendlc_campaigns order by created_at, id`)
  const row = (r: Row, keys: string[]) => keys.map(k => r[k])
  return [
    { name: 'contacts.csv', data: csv(['Name', 'Phone', 'Email', 'Stage', 'Source', 'City', 'State', 'Owner', 'Notes', 'Added'], contacts.map(r => row(r, ['name', 'phone', 'email', 'stage', 'source', 'city', 'state', 'owner', 'notes', 'created_at']))) },
    { name: 'calls.csv', data: csv(['Time', 'Direction', 'Customer number', 'Our number', 'Person', 'Talk seconds', 'Status', 'Outcome', 'Note'], calls.map(r => row(r, ['started_at', 'direction', 'customer', 'line', 'person', 'talk', 'status', 'outcome', 'note']))) },
    { name: 'tasks.csv', data: csv(['Task', 'Due', 'Done', 'Owner', 'Contact', 'Phone', 'Created'], tasks.map(r => row(r, ['title', 'due_at', 'done_at', 'owner', 'contact', 'phone', 'created_at']))) },
    { name: 'notes.csv', data: csv(['Time', 'Contact', 'Phone', 'Written by', 'Note'], notes.map(r => row(r, ['at', 'contact', 'phone', 'author', 'body']))) },
    { name: 'recordings.csv', data: csv(['Time', 'Direction', 'Customer number', 'Person', 'Kind', 'Link'], recordings.map(r => [...row(r, ['started_at', 'direction', 'customer', 'person', 'kind']), recordingLink(r.call_id)])) },
    { name: 'room-recordings.csv', data: csv(['Started', 'Ended', 'Room', 'Link'], meetings.map(r => [...row(r, ['started_at', 'ended_at', 'room']), roomLink(r.id)])) },
    { name: 'porting.csv', data: csv(['Created', 'Status', 'Numbers', 'Current carrier', 'Account number', 'Authorised name', 'Service address', 'Signed by', 'Signed', 'Move date', 'Reason', 'Notes'], ports.map(r => row(r, ['created_at', 'status', 'numbers', 'carrier', 'account_number', 'authorized_name', 'address', 'loa_name', 'loa_signed_at', 'foc', 'reason', 'notes']))) },
    { name: 'e911-addresses.csv', data: csv(['Label', 'Address', 'Address line 2', 'City', 'State', 'ZIP', 'Added'], e911.map(r => row(r, ['label', 'line1', 'line2', 'city', 'state', 'zip', 'created_at']))) },
    { name: 'text-brand.csv', data: csv(['Legal name', 'EIN', 'Type', 'Vertical', 'Website', 'Address', 'Contact', 'Contact email', 'Contact phone', 'Status', 'Reason', 'Changed'], brands.map(r => row(r, ['legal_name', 'ein', 'entity_type', 'vertical', 'website', 'address', 'contact_name', 'contact_email', 'contact_phone', 'status', 'reason', 'updated_at']))) },
    { name: 'text-campaigns.csv', data: csv(['Use case', 'Description', 'Sample messages', 'Opt-in', 'Opt-out keywords', 'HELP reply', 'Numbers', 'Status', 'Reason', 'Created'], campaigns.map(r => row(r, ['use_case', 'description', 'samples', 'opt_in', 'opt_out', 'help_message', 'numbers', 'status', 'reason', 'created_at']))) },
  ]
}

export interface LeavingConfig { origin: string; recordingsDir: string; pay: Payments | null; mail: Mailer; /** Signs everyone of the company out and drops their phones. */ paused(tenantId: string): void; /** Ends the company's calls in progress. */ hangUp(tenantId: string): Promise<void>; reload(tenantId: string): void }
/** The company owner takes the data; an owner of the service closes or reopens a company. Nothing here deletes company data: the daily job does, 60 days after closing. */
export function leavingRoutes(app: FastifyInstance, db: Db, cfg: LeavingConfig) {
  const me = (r: { user?: Person }) => r.user!, root = path.resolve(cfg.recordingsDir)
  const audit = (q: Query, tenantId: string, userId: string | null, action: string, detail: object) => q('insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,$3,$4)', [tenantId, userId, action, JSON.stringify(detail)])
  const isOwner = async (u: Person) => u.role === 'admin' && !!(await db.tenant(u.tenantId, q => q('select 1 from users where id = $1 and owner and active', [u.id]))).length

  /** Builds the archive after the answer, then mails the owner the link. A failure marks the export failed and is logged. */
  const build = (u: Person, id: string) => sendLater('data export', async () => {
    try {
      const t = token(), link = `${cfg.origin}/api/exports/${t}`, rel = `exports/${u.tenantId}/${id}.zip`, file = path.join(root, rel)
      const { files, to } = await db.tenant(u.tenantId, async q => ({ files: await exportFiles(q, call => `${link}/recordings/${call}`, id => `${link}/room-recordings/${id}`), to: (await q('select u.email, u.name, (select name from tenants) company from users u where u.id = $1', [u.id]))[0] }))
      const data = zip(files); await mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); await writeFile(file, data, { flag: 'wx', mode: 0o600 })
      const until = new Date(Date.now() + LINK_DAYS * DAY)
      // The daily job may have marked it failed meanwhile: then it stays so, and the file goes.
      if (!(await db.tenant(u.tenantId, q => q("update data_exports set status = 'ready', file = $2, size = $3, token_hash = $4, expires_at = $5 where id = $1 and status = 'working' returning id", [id, rel, data.length, sha256(t), until]))).length) { await rm(file, { force: true }); return }
      if (to) await cfg.mail.send(to.email, `Your ${PRODUCT} data is ready`, `Hi ${to.name},\n\nThe data of ${to.company} is ready: contacts, calls, tasks, notes, number moves, 911 addresses and text messaging registration as CSV files in one .zip archive, and a list of recordings with a link to each.\n\nDownload it here:\n${link}\n\nThe link and the recording links work until ${day(until)}. Anyone with the link can download the data, so do not forward this mail.`)
    } catch (e) { await db.tenant(u.tenantId, q => q("update data_exports set status = 'failed' where id = $1 and status = 'working'", [id])).catch(() => {}); throw e }
  })

  app.register(async part => {
    part.addHook('preHandler', async (req, reply) => { if (req.user?.role !== 'admin') return reply.code(403).send({ code: 'role', message: 'Only the owner of the company can download its data.' }) })
    part.get('/api/admin/export', async req => {
      const u = me(req), list = await db.tenant(u.tenantId, q => q("select id, status, created_at at, expires_at until, size::float size from data_exports order by created_at desc limit 5"))
      return { mayExport: await isOwner(u), exports: list.map(x => ({ ...x, status: x.status === 'ready' && Date.parse(x.until) <= Date.now() ? 'expired' : x.status === 'working' && Date.parse(x.at) < Date.now() - 3600_000 ? 'failed' : x.status })) }
    })
    part.post('/api/admin/export', async req => {
      const u = me(req); if (!await isOwner(u)) throw no('Only the owner of the company can download its data.', 403)
      const id = await db.tenant(u.tenantId, async q => {
        await q('select pg_advisory_xact_lock(hashtext($1))', ['export:' + u.tenantId])
        if ((await q("select 1 from data_exports where status = 'working' and created_at > now() - interval '1 hour'")).length) throw no('An archive is being made. It arrives by mail in a few minutes.')
        const x = (await q('insert into data_exports (tenant_id, requested_by) values ($1,$2) returning id', [u.tenantId, u.id]))[0].id as string
        await audit(q, u.tenantId, u.id, 'data_export_requested', {}); return x
      })
      build(u, id); return { ok: true }
    })
  })

  // The links in the mail. The token is the right to them, for 7 days; every download is in the company's audit log.
  const found = async (t: string) => (await db.system('select * from export_find($1)', [sha256(t)]))[0] as { id: string; tenant_id: string; file: string } | undefined
  const gone = { code: 'export', message: 'This link has expired or does not exist. The owner can make a new archive in Admin.' }
  app.get<{ Params: { token: string } }>('/api/exports/:token', { schema: { params: tokenParams } }, async (req, reply) => {
    const e = await found(req.params.token), f = e && inside(root, e.file), s = f && await stat(f).catch(() => null); if (!e || !s) return reply.code(404).send(gone)
    await db.tenant(e.tenant_id, q => audit(q, e.tenant_id, null, 'data_export_downloaded', { id: e.id, ip: req.ip }))
    return reply.headers({ 'content-type': 'application/zip', 'content-length': s.size, 'content-disposition': 'attachment; filename="switchyard-data.zip"', 'x-content-type-options': 'nosniff' }).send(createReadStream(f))
  })
  app.get<{ Params: { token: string; id: string } }>('/api/exports/:token/recordings/:id', { schema: { params: tokenParams } }, async (req, reply) => {
    const e = await found(req.params.token); if (!e) return reply.code(404).send(gone)
    const r = (await db.tenant(e.tenant_id, async q => { const x = await q('select path from recordings where call_id = $1', [req.params.id]); if (x.length) await audit(q, e.tenant_id, null, 'recording_opened', { call: req.params.id, export: e.id }); return x }))[0]
    const f = r && inside(root, r.path), s = f && await stat(f).catch(() => null); if (!s) return reply.code(404).send({ code: 'recording', message: 'This recording is not available.' })
    return reply.headers({ 'content-type': 'audio/wav', 'content-length': s.size, 'content-disposition': `attachment; filename="${req.params.id}.wav"` }).send(createReadStream(f!))
  })

  // A room meeting's recording, on the same terms as a call recording.
  app.get<{ Params: { token: string; id: string } }>('/api/exports/:token/room-recordings/:id', { schema: { params: tokenParams } }, async (req, reply) => {
    const e = await found(req.params.token); if (!e) return reply.code(404).send(gone)
    const r = (await db.tenant(e.tenant_id, async q => { const x = await q('select path from room_recordings where id = $1', [req.params.id]); if (x.length) await audit(q, e.tenant_id, null, 'recording_opened', { room: req.params.id, export: e.id }); return x }))[0]
    const f = r && inside(root, r.path), s = f && await stat(f).catch(() => null); if (!s) return reply.code(404).send({ code: 'recording', message: 'This recording is not available.' })
    return reply.headers({ 'content-type': 'audio/wav', 'content-length': s.size, 'content-disposition': `attachment; filename="room-${req.params.id}.wav"` }).send(createReadStream(f!))
  })

  // Closing and reopening: owners of the service only, with the company's name typed exactly. Both land in the company's audit log and the operator journal.
  const owners = { preHandler: operatorIs('owner') }
  const CLOSE: Record<string, [string, number]> = { missing: ['Company not found.', 404], name: ['Type the company name exactly as it is shown.', 400], own: ['This is your own company. You would lock yourself out.', 409], staff: ['Staff of this service work in this company. Remove them from staff first.', 409], closed: ['This company is already closed.', 409], open: ['This company is not closed.', 409], late: ['Its deletion date has passed. It cannot be reopened.', 409] }
  const tell = (to: string | null | undefined, subject: string, text: string) => { if (to) sendLater('closing mail', () => cfg.mail.send(to, subject, text)) }
  app.post<{ Params: { id: string }; Body: { name: string } }>('/api/owner/companies/:id/close', { ...owners, schema: { params: idParams, body: nameBody } }, async (req, reply) => {
    const by = me(req).id, id = req.params.id, b = (await db.system('select * from desk_billing($1,$2)', [by, id]))[0] as { name: string; subscription: string | null; live: boolean; owner_email: string | null } | undefined
    if (!b) throw no(...CLOSE.missing)
    if (b.live && !cfg.pay) return reply.code(503).send({ code: 'billing-off', message: 'Payments are not set up on this server, so the subscription cannot be cancelled from here.' })
    const o = (await db.system('select desk_close($1,$2,$3) o', [by, id, req.body.name]))[0].o as string
    // Closed before, but Stripe did not cancel then: this is the second try.
    if (o !== 'ok' && !(o === 'closed' && b.live)) throw no(...CLOSE[o])
    cfg.paused(id); await cfg.hangUp(id)
    const until = new Date((await db.system('select delete_after from desk_closed($1) where id = $2', [by, id]))[0].delete_after)
    let cancelled = !b.live
    if (b.live) try { await cfg.pay!.cancelNow(b.subscription!, CLOSED); cancelled = true } catch (e) { console.error('closing, Stripe:', (e as Error).message) }
    // Told once, at the closing itself, whatever Stripe answers; the subscription is cancelled now or by the daily job. The numbers can still leave with the account number and the PIN.
    if (o === 'ok') {
      const a = (await db.tenant(id, q => q('select account_number, portout_pin is not null pin from tenants')))[0]
      const away = `Your account number with us is ${a.account_number}. ${a.pin ? 'To keep your phone numbers, ask another carrier to move them before that date: give it this account number and the port-out PIN the owner set.' : 'No port-out PIN was set, so to keep your phone numbers, contact your phone service provider before that date.'}`
      tell(b.owner_email, `Your ${PRODUCT} company is closed`, `${b.name} is closed. Nobody can sign in, and calls no longer go through. ${b.live ? (cancelled ? 'The subscription is cancelled and nothing more is charged.' : 'The subscription is being cancelled.') + '\n\n' : ''}All data of the company, recordings included, will be deleted on ${day(until)}. Until then it can be reopened: contact your phone service provider.\n\n${away}`)
    }
    if (!cancelled) return reply.code(502).send({ code: 'stripe', message: 'The company is closed and its calls have stopped, but Stripe did not cancel the subscription. Close it again to try once more; otherwise the daily job tries, and the company is not deleted until Stripe has cancelled.' })
    await db.system('select desk_close_billing($1,$2)', [by, id])
    return { ok: true, deleteAfter: until }
  })
  app.post<{ Params: { id: string }; Body: { name: string } }>('/api/owner/companies/:id/reopen', { ...owners, schema: { params: idParams, body: nameBody } }, async req => {
    const by = me(req).id, id = req.params.id, o = (await db.system('select desk_reopen($1,$2,$3) o', [by, id, req.body.name]))[0].o as string; if (o !== 'ok') throw no(...CLOSE[o])
    const b = (await db.system('select * from desk_billing($1,$2)', [by, id]))[0]
    tell(b?.owner_email, `Your ${PRODUCT} company is open again`, `${b?.name} is open again. Everyone can sign in, and nothing was deleted.${b?.plan_id ? '\n\nThe old subscription stays cancelled. Open Billing in ' + PRODUCT + ' and add a card to keep using it.' : ''}`)
    cfg.reload(id); return { ok: true }
  })
}

/** Removes what a company kept on disk: recordings, uploaded bills, data archives, the sounds made from its recordings and the speech of its texts (the database hands out only those no other company uses). Removing what is not there is no error; whatever is still there afterwards is an error. */
async function removeFiles(o: PurgeConfig, tenantId: string, sounds: string[], texts: string[]) {
  const root = path.resolve(o.recordingsDir), files: string[] = [], defaults = new Set<string>(Object.values(DEFAULT_TEXT))
  for (const rel of [tenantId, `porting/${tenantId}`, `exports/${tenantId}`]) { const f = inside(root, rel); if (f) files.push(f) }
  const spoken = texts.filter(x => !x.trim().startsWith('sound:') && !defaults.has(x))
  if (o.voicesDir) files.push(...sounds.map(s => path.join(o.voicesDir!, `sound-${s}.wav`)), ...spoken.map(x => speechFile(o.voicesDir!, x)))
  const left: string[] = []
  for (const f of files) { await rm(f, { recursive: true, force: true }).catch(() => {}); if (await stat(f).then(() => true, () => false)) left.push(f) }
  if (left.length) throw Object.assign(new Error(`${left.length} files could not be removed`), { left })
}

export interface PurgeConfig { recordingsDir: string; /** Where spoken texts and sounds are kept (VOICES_DIR). */ voicesDir?: string; /** To cancel a subscription Stripe did not cancel at closing. */ pay?: Payments | null; /** To give a deleted company's numbers back; without it they are given back by hand. */ carrier?: Carrier | null }
/** Once a day, by the database clock: cancels what Stripe still bills for closed companies, deletes companies closed more than 60 days ago (rows in one transaction each, then files),
 * and removes data archives whose 7 days are over or that were never finished. Running it again changes nothing. What it cannot do goes to the operator journal. */
export async function purgeClosed(db: Db, o: PurgeConfig): Promise<{ deleted: string[]; expired: number }> {
  const deleted: string[] = [], root = path.resolve(o.recordingsDir), note = (id: string, action: string, detail: object) => db.system('select purge_journal($1,$2,$3)', [id, action, JSON.stringify(detail)]).then(() => true, e => { console.error('deletion journal:', e.message); return false }); let expired = 0
  for (const x of await db.system('select * from exports_expired()')) {
    const f = x.file && inside(root, x.file)
    try { if (f) await rm(f, { force: true }); await db.tenant(x.tenant_id, q => q("update data_exports set status = 'expired', file = null where id = $1", [x.id])); expired++ } catch (e) { console.error('data export not removed:', x.id, (e as Error).message) }
  }
  for (const x of await db.system('select * from exports_stuck()')) {
    try { const f = inside(root, `exports/${x.tenant_id}/${x.id}.zip`); if (f) await rm(f, { force: true }); await db.tenant(x.tenant_id, q => q("update data_exports set status = 'failed' where id = $1 and status = 'working'", [x.id])) } catch (e) { console.error('data export not cleared:', x.id, (e as Error).message) }
  }
  for (const x of await db.system('select * from closed_subscriptions()')) {
    if (!o.pay) { console.error('closed company still has a subscription, and Stripe is not set up here:', x.id); continue }
    try { await o.pay.cancelNow(x.subscription, CLOSED); await db.system('select billing_closed($1)', [x.id]) } catch (e) { console.error('closed company, Stripe:', x.id, (e as Error).message) }
  }
  for (const { purge_due: id } of await db.system('select purge_due()')) {
    let r: Row | undefined
    try { r = (await db.system('select * from purge_company($1)', [id]))[0] } catch (e) { console.error('company not deleted:', id, (e as Error).message); await note(id, 'company_purge_refused', { reason: (e as Error).message }); continue }
    if (!r) continue
    deleted.push(r.name); console.log('company deleted 60 days after closing:', r.name, id)
    await removeFiles(o, id, r.sounds ?? [], r.texts ?? []).catch(e => console.error('files of a deleted company:', id, e.message))
  }
  // Again for a week: a file that could not be removed yesterday goes today. The first run after day 6 is the last: what is left is reported once, and the company is settled.
  for (const r of await db.system('select * from purge_recent()')) {
    const e = await removeFiles(o, r.id, r.sounds ?? [], r.texts ?? []).then(() => null, (e: Error & { left?: string[] }) => e)
    if (e) console.error('files of a deleted company:', r.id, e.message)
    if (r.last && (!e || await note(r.id, 'company_files_left', { files: e.left?.map(f => path.relative(root, f)) ?? [], reason: e.message }))) await db.system('select purge_settled($1)', [r.id]).catch(x => console.error('deletion settled:', x.message))
  }
  // A deleted company's BulkVS numbers were queued as its rows went; they go back to the carrier now. What fails is tried again every hour and stays in the journal.
  await releaseNumbers(db, o.carrier ?? null).catch(e => console.error('number release:', e.message))
  return { deleted, expired }
}
