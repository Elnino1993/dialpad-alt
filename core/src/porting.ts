import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { COOKIE, same, sha256 } from './auth.ts'
import { PlanLimit, requireCapacity } from './billing/caps.ts'
import { contactName, type Person } from './crm.ts'
import type { Db, Query, Row } from './db.ts'
import type { Mailer } from './mail.ts'
import { PRODUCT, sendLater } from './notices.ts'
import { operatorIs } from './owner.ts'
import { destination, normalize } from './rules.ts'
import type { Vault } from './totp.ts'
import { CarrierRefused, type Carrier, type Street } from './carrier.ts'
import { journal, ordersOf, portFiles } from './carrierWork.ts'

export const BILL_MAX = 10 * 1024 * 1024
/** What a bill may be, told by its first bytes; the type the browser declares must say the same. */
const KINDS: Record<string, [string, (b: Buffer) => boolean]> = {
  'application/pdf': ['pdf', b => b.toString('latin1', 0, 5) === '%PDF-'],
  'image/png': ['png', b => b.toString('hex', 0, 8) === '89504e470d0a1a0a'],
  'image/jpeg': ['jpg', b => b.toString('hex', 0, 3) === 'ffd8ff'],
}
export const billKind = (declared: string, b: Buffer) => { const k = KINDS[declared]; return k && b.length >= 8 && k[1](b) ? k[0] : null }
const STATUS: Record<string, string> = { draft: 'Draft', submitted: 'Received', sent: 'Sent to your current carrier', scheduled: 'Date set', done: 'Done', rejected: 'Rejected', cancelled: 'Cancelled' }
const STATES = ['draft', 'submitted', 'sent', 'scheduled', 'done', 'rejected', 'cancelled']

class Refused extends Error { statusCode: number; constructor(message: string, statusCode = 409) { super(message); this.statusCode = statusCode } }
const str = (maxLength: number, minLength = 0) => ({ type: 'string', maxLength, minLength }), uuid = { type: 'string', format: 'uuid' }, idParams = { type: 'object', properties: { id: uuid } }
const body = (required: string[], properties: object) => ({ type: 'object', additionalProperties: false, required, properties })
const address = body(['street', 'unit', 'city', 'state', 'zip'], { street: str(120), unit: str(40), city: str(60), state: { type: 'string', pattern: '^([A-Z]{2})?$' }, zip: { type: 'string', pattern: '^([0-9]{5}(-[0-9]{4})?)?$' } })
const form = body([], { numbers: { type: 'array', maxItems: 100, items: str(30) }, carrier: str(80), accountNumber: str(40), pin: { type: 'string', pattern: '^[A-Za-z0-9]{0,20}$' }, authorizedName: str(120), address, notes: str(1000) })
interface Form { numbers?: string[]; carrier?: string; accountNumber?: string; pin?: string; authorizedName?: string; address?: Record<string, string>; notes?: string }
interface Address { street: string; unit: string; city: string; state: string; zip: string }
/** A typed name matches when it is the same apart from case and spaces. */
const sameName = (a: string, b: string) => { const n = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase(); return !!n(a) && n(a) === n(b) }
/** The address in one order of fields, trimmed, so the same address compares equal. */
const tidy = (a: Record<string, string> = {}) => Object.fromEntries(['street', 'unit', 'city', 'state', 'zip'].map(k => [k, (a[k] ?? '').trim()]))
const inside = (root: string, p: string) => { const f = path.resolve(root, p); return f.startsWith(path.resolve(root) + path.sep) ? f : null }
const day = (d: string) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' })

/** The fields both sides see. Never the PIN, and never where the bill lies on disk. */
const shape = (r: Row) => ({ id: r.id, numbers: r.numbers, carrier: r.carrier, accountNumber: r.account_number, authorizedName: r.authorized_name, address: r.service_address, loaName: r.loa_name, loaSignedAt: r.loa_signed_at, loaIp: r.loa_ip,
  billType: r.bill_type, hasBill: r.has_bill, hasPin: r.has_pin, status: r.status, focDate: r.foc_date, reason: r.reason, notes: r.notes, createdAt: r.created_at, updatedAt: r.updated_at })
const COLS = `id, numbers, carrier, account_number, authorized_name, service_address, loa_name, loa_signed_at, loa_ip, bill_type, status, to_char(foc_date, 'YYYY-MM-DD') foc_date, reason, notes, created_at, updated_at, pin_encrypted is not null has_pin, bill_file is not null has_bill`

export interface PortingConfig { vault: Vault; mail: Mailer; origin: string; recordingsDir: string; /** Everyone in the company fetches fresh data. */ reload(tenantId: string): void; /** Null when BulkVS is not set up: staff send moves by hand. */ carrier?: Carrier | null }

/** To the company's owner and to whoever made and sent the request. After the answer; a failure is logged. */
export const portingMail = (db: Db, mail: Mailer, origin: string) => (tenantId: string, id: string) => sendLater('porting mail', async () => {
  const found = await db.tenant(tenantId, async q => {
    const r = (await q(`select r.numbers, r.status, to_char(r.foc_date, 'YYYY-MM-DD') foc, r.reason, r.created_by, (select e.note from port_events e where e.request_id = r.id order by e.id desc limit 1) note,
      (select e.by_user from port_events e where e.request_id = r.id and e.status = 'submitted' order by e.id desc limit 1) sender from port_requests r where r.id = $1`, [id]))[0]
    return r && { r, to: await q('select email, name from users where active and (owner or id = any($1))', [[r.created_by, r.sender].filter(Boolean)]) }
  })
  if (!found) return; const { r } = found
  const what = r.status === 'scheduled' ? `The move is set for ${day(r.foc)}. Calls start coming to ${PRODUCT} on that day.` : r.status === 'done' ? `The numbers are with ${PRODUCT} now.` : r.status === 'rejected' ? `The request was rejected. The reason: ${r.reason}` : r.status === 'submitted' ? 'We received the request and will check it.' : r.status === 'sent' ? 'We sent the request to your current carrier. It usually answers within a few business days.' : r.status === 'cancelled' ? 'The request was cancelled. Nothing will move.' : ''
  for (const u of found.to) await mail.send(u.email, `Moving your numbers: ${STATUS[r.status].toLowerCase()}`, `Hi ${u.name},\n\n${what}${r.note ? `\n\nNote from us: ${r.note}` : ''}\n\nNumbers: ${(r.numbers as string[]).map(contactName).join(', ')}\n\nFollow the request:\n${origin}/app.html#/admin/porting\n\nYou get this mail because you are the owner of the company or sent this request.`).catch(e => console.error('porting mail:', e.message))
})
/** Whether the carrier takes a number over, asked once an hour at most per number. */
const PORTABLE_MS = 3600_000, PORTABLE_PER_HOUR = 300
/** Moving numbers to us, both sides: the company's admins fill and send a request; staff of the service (owner, support) work the queue. Leaving: the account number and the port-out PIN. */
export function portingRoutes(root: FastifyInstance, db: Db, cfg: PortingConfig) {
  const me = (r: { user?: Person }) => r.user!, folder = path.resolve(cfg.recordingsDir)
  const audit = (q: Query, u: Person, action: string, detail: object) => q('insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,$3,$4)', [u.tenantId, u.id, action, JSON.stringify(detail)])
  const seal = (pin?: string) => pin ? cfg.vault.seal(Buffer.from(pin)) : null
  const sendBill = async (reply: FastifyReply, file: string | undefined, type: string) => {
    const f = file && inside(folder, file), size = f ? (await stat(f).catch(() => null))?.size : 0
    if (!f || !size) return reply.code(404).send({ code: 'bill', message: 'The bill is not available.' })
    reply.headers({ 'content-type': type, 'content-length': size, 'content-disposition': `attachment; filename="bill.${KINDS[type]?.[0] ?? 'bin'}"`, 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" })
    return reply.send(createReadStream(f))
  }

  const tell = portingMail(db, cfg.mail, cfg.origin), portable = new Map<string, [boolean, number]>(), asked = new Map<string, number[]>()
  /** Numbers the carrier says cannot move to us are refused before they are saved; when it does not answer, they are taken and staff find out later. */
  const movable = async (tenant: string, list?: string[]) => {
    const c = cfg.carrier; if (!c || !list?.length) return
    const now = Date.now(); for (const [n, [, until]] of portable) if (until < now) portable.delete(n)
    // At most 300 numbers a company an hour are asked about: the API account is shared by every company. Beyond that a number is taken, as when the carrier does not answer.
    const recent = (asked.get(tenant) ?? []).filter(t => t > now - 3600_000), room = Math.max(0, PORTABLE_PER_HOUR - recent.length)
    const ask = [...new Set(list.map(n => normalize(n)).filter((n): n is string => !!n && destination(n) === 'ok'))].filter(n => !portable.has(n)).slice(0, room)
    asked.set(tenant, [...recent, ...ask.map(() => now)])
    for (let i = 0; i < ask.length; i += 10) await Promise.all(ask.slice(i, i + 10).map(n => c.portability(n).then(r => { portable.set(n, [r.portable, now + PORTABLE_MS]) }, e => console.error('portability:', n, e.message))))
    const no = list.map(n => normalize(n)).filter((n): n is string => !!n && portable.get(n)?.[0] === false && (portable.get(n)?.[1] ?? 0) >= now)
    if (no.length) throw new Refused(`These numbers cannot be moved to us: ${[...new Set(no)].slice(0, 5).map(contactName).join(', ')}. Ask your current carrier about them, or leave them out.`, 400)
  }

  // The company's side: admins only.
  root.register(async app => {
    app.addHook('preHandler', async (req, reply: FastifyReply) => { if (req.user?.role !== 'admin') return reply.code(403).send({ code: 'role', message: 'Only admins can move numbers.' }) })
    const change = async <T>(u: Person, action: string, detail: object, fn: (q: Query) => Promise<T>) => db.tenant(u.tenantId, async q => { const x = await fn(q); await audit(q, u, action, detail); return x })
    const draft = async (q: Query, id: string) => { const r = (await q('select * from port_requests where id = $1 for update', [id]))[0]; if (!r) throw new Refused('Request not found.', 404); if (r.status !== 'draft') throw new Refused('The request was sent. It cannot be changed now; cancel it and make a new one.'); return r }
    const numbers = async (q: Query, list: string[]) => {
      const good = list.map(n => normalize(n)), bad = list.filter((_, i) => !good[i] || destination(good[i]!) !== 'ok'); if (bad.length) throw new Refused(`These are not US phone numbers: ${bad.slice(0, 5).join(', ')}`, 400)
      const all = [...new Set(good as string[])].sort(), ours = (await q('select e164 from numbers where e164 = any($1)', [all])).map(n => n.e164 as string); if (ours.length) throw new Refused(`Already yours here: ${ours.map(contactName).join(', ')}`)
      return all
    }
    /** Sets what the form sends, compared with the stored draft. A real change to anything but the notes takes the signature away, as the letter no longer says what was signed; the same values sent again keep it. */
    const fill = async (q: Query, r: Row, b: Form) => {
      const sets: string[] = [], p: unknown[] = [r.id], put = (col: string, v: unknown) => { p.push(v); sets.push(`${col} = $${p.length}`) }
      const text = (col: string, v?: string) => { if (v !== undefined && v.trim() !== r[col]) put(col, v.trim()) }
      if (b.numbers) { const n = await numbers(q, b.numbers); if (JSON.stringify(n) !== JSON.stringify(r.numbers)) put('numbers', n) }
      text('carrier', b.carrier); text('account_number', b.accountNumber); text('authorized_name', b.authorizedName)
      if (b.pin !== undefined && b.pin !== (r.pin_encrypted ? cfg.vault.open(r.pin_encrypted).toString() : '')) put('pin_encrypted', seal(b.pin))
      if (b.address && JSON.stringify(tidy(b.address)) !== JSON.stringify(tidy(r.service_address))) put('service_address', JSON.stringify(tidy(b.address)))
      const changed = sets.length; text('notes', b.notes); if (changed) sets.push('loa_name = null, loa_signed_at = null, loa_ip = null')
      if (sets.length) await q(`update port_requests set ${sets.join(', ')} where id = $1`, p)
    }
    const read = async (q: Query, id: string) => {
      const r = (await q(`select ${COLS} from port_requests where id = $1`, [id]))[0]; if (!r) throw new Refused('Request not found.', 404)
      const events = await q(`select e.status, e.note, e.at, case when e.by_operator then '${PRODUCT}' else coalesce(u.name, 'Removed person') end who from port_events e left join users u on u.id = e.by_user where e.request_id = $1 order by e.id`, [id])
      return { ...shape(r), events }
    }
    const step = async (q: Query, u: Person, id: string, status: string) => q('insert into port_events (tenant_id, request_id, status, by_user) values ($1,$2,$3,$4)', [u.tenantId, id, status, u.id])

    app.get('/api/admin/porting', async req => (await db.tenant(me(req).tenantId, q => q(`select ${COLS} from port_requests order by created_at desc`))).map(shape))
    app.get<{ Params: { id: string } }>('/api/admin/porting/:id', { schema: { params: idParams } }, async req => db.tenant(me(req).tenantId, q => read(q, req.params.id)))
    app.post<{ Body: Form }>('/api/admin/porting', { schema: { body: form } }, async req => {
      const u = me(req); await movable(u.tenantId, req.body.numbers); return change(u, 'port_request_created', {}, async q => {
        const r = (await q('insert into port_requests (tenant_id, created_by) values ($1,$2) returning *', [u.tenantId, u.id]))[0], id = r.id as string; await fill(q, r, req.body); await step(q, u, id, 'draft'); return { id }
      })
    })
    app.patch<{ Params: { id: string }; Body: Form }>('/api/admin/porting/:id', { schema: { params: idParams, body: { ...form, minProperties: 1 } } }, async req => {
      const u = me(req); if (req.body.numbers) { await db.tenant(u.tenantId, q => draft(q, req.params.id)); await movable(u.tenantId, req.body.numbers) } return change(u, 'port_request_changed', { request: req.params.id }, async q => { await fill(q, await draft(q, req.params.id), req.body); return { ok: true } })
    })
    // The letter of authorisation: the authorised person's name typed again and a tick. The time and address it came from are kept.
    app.post<{ Params: { id: string }; Body: { name: string; agree: boolean } }>('/api/admin/porting/:id/sign', { schema: { params: idParams, body: body(['name', 'agree'], { name: str(120, 1), agree: { const: true } }) } }, async req => {
      const u = me(req); return change(u, 'port_request_signed', { request: req.params.id }, async q => {
        const r = await draft(q, req.params.id); if (!sameName(req.body.name, r.authorized_name)) throw new Refused('Type the name of the authorised person exactly as it is on the request.')
        await q('update port_requests set loa_name = $2, loa_signed_at = now(), loa_ip = $3 where id = $1', [r.id, req.body.name.trim().replace(/\s+/g, ' '), req.ip]); return { ok: true }
      })
    })
    // The latest bill from the current carrier: the raw file as the body, at most 10 MB. Stored under a random name, never the one it had on the computer.
    app.register(async part => {
      // Before the body is read: nobody but a signed-in admin makes the server take in 10 MB. The usual session check still runs after.
      part.addHook('onRequest', async (req, reply) => {
        const t = req.cookies[COOKIE], u = t && (await db.system('select role from session_lookup($1)', [sha256(t)]))[0]
        if (!u) return reply.code(401).send({ code: 'signin', message: 'Sign in again.' })
        if (u.role !== 'admin') return reply.code(403).send({ code: 'role', message: 'Only admins can move numbers.' })
      })
      part.addContentTypeParser(Object.keys(KINDS), { parseAs: 'buffer', bodyLimit: BILL_MAX }, (_r, b, done) => done(null, b))
      part.setErrorHandler((e: Error & { code?: string }) => {
        if (e.code === 'FST_ERR_CTP_BODY_TOO_LARGE') throw new Refused('The file is larger than 10 MB.', 413)
        if (e.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') throw new Refused('Upload a PDF, PNG or JPG file.', 415)
        throw e
      })
      part.post<{ Params: { id: string }; Body: Buffer }>('/api/admin/porting/:id/bill', { bodyLimit: BILL_MAX, schema: { params: idParams } }, async req => {
        const u = me(req), type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase(), ext = Buffer.isBuffer(req.body) ? billKind(type, req.body) : null
        if (!ext) throw new Refused('This file is not a PDF, PNG or JPG. Upload the bill as one of these.', 400)
        await db.tenant(u.tenantId, q => draft(q, req.params.id))
        const rel = `porting/${u.tenantId}/${randomBytes(16).toString('hex')}.${ext}`, file = path.join(folder, rel)
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); await writeFile(file, req.body, { flag: 'wx', mode: 0o600 })
        // Checked again in the same transaction as the change; a request sent in between leaves the new file unused, so it goes.
        let old: string | null
        try { old = await change(u, 'port_bill_uploaded', { request: req.params.id, type }, async q => { const r = await draft(q, req.params.id); await q('update port_requests set bill_file = $2, bill_type = $3 where id = $1', [req.params.id, rel, type]); return r.bill_file as string | null }) } catch (e) { await unlink(file).catch(() => {}); throw e }
        // The admin replaced their own upload: the earlier file goes.
        const gone = old && inside(folder, old); if (gone) await unlink(gone).catch(e => console.error('old bill:', e.message))
        return { ok: true }
      })
    })
    app.get<{ Params: { id: string } }>('/api/admin/porting/:id/bill', { schema: { params: idParams } }, async (req, reply) => {
      const r = (await db.tenant(me(req).tenantId, q => q('select bill_file, bill_type from port_requests where id = $1', [req.params.id])))[0]; return sendBill(reply, r?.bill_file, r?.bill_type)
    })
    app.post<{ Params: { id: string } }>('/api/admin/porting/:id/submit', { schema: { params: idParams } }, async req => {
      const u = me(req), id = req.params.id
      await change(u, 'port_request_submitted', { request: id }, async q => {
        const r = await draft(q, id), a = r.service_address as Partial<Address>
        const missing = [!r.numbers.length && 'the numbers', !r.carrier && 'the current carrier', !r.account_number && 'the account number', !r.authorized_name && 'the authorised name', !(a.street && a.city && a.state && a.zip) && 'the service address', !r.loa_signed_at && 'the signature', !r.bill_file && 'the bill'].filter(Boolean)
        if (missing.length) throw new Refused(`Add ${missing.join(', ')} first.`)
        await q("update port_requests set status = 'submitted' where id = $1", [id]); await step(q, u, id, 'submitted')
      })
      tell(u.tenantId, id); return { ok: true }
    })
    app.post<{ Params: { id: string } }>('/api/admin/porting/:id/cancel', { schema: { params: idParams } }, async req => {
      const u = me(req), id = req.params.id
      await change(u, 'port_request_cancelled', { request: id }, async q => {
        const r = (await q('select status from port_requests where id = $1 for update', [id]))[0]; if (!r) throw new Refused('Request not found.', 404)
        // Locked first, so staff sending it to BulkVS at this moment either finish before (and this refuses) or wait.
        if (!['draft', 'submitted'].includes(r.status) || (await q('select carrier_order_open($1,$2) o', ['port', id]))[0].o) throw new Refused('This request is already with the carrier or finished. Ask support to stop it.')
        await q("update port_requests set status = 'cancelled' where id = $1", [id]); await step(q, u, id, 'cancelled')
      })
      tell(u.tenantId, id); return { ok: true }
    })

    // Leaving: what another carrier asks for to take the numbers. The PIN is set by the owner, kept sealed and never shown again.
    const owner = async (q: Query, u: Person) => !!(await q('select 1 from users where id = $1 and owner and active', [u.id])).length
    app.get('/api/admin/port-out', async req => db.tenant(me(req).tenantId, async q => { const t = (await q('select account_number, portout_pin is not null pin from tenants'))[0]; return { account: t.account_number, pinSet: t.pin, mayChange: await owner(q, me(req)) } }))
    app.patch<{ Body: { pin: string } }>('/api/admin/port-out', { schema: { body: body(['pin'], { pin: { type: 'string', pattern: '^[0-9]{4,10}$' } }) } }, async req => {
      const u = me(req); return change(u, 'port_out_pin_changed', {}, async q => { if (!await owner(q, u)) throw new Refused('Only the owner of the company can set the PIN.', 403); await q('update tenants set portout_pin = $1', [seal(req.body.pin)]); return { ok: true } })
    })
  })

  // Staff of the service: the queue. Owner and support; billing never. The database checks the role once more and writes the looks at PINs and bills to both journals.
  const staff = { preHandler: operatorIs('owner', 'support') }
  root.get<{ Querystring: { status?: string } }>('/api/owner/porting', { ...staff, schema: { querystring: { type: 'object', additionalProperties: false, properties: { status: { enum: STATES.filter(s => s !== 'draft') } } } } }, async req => {
    const by = me(req).id, closed = new Set((await db.system('select id from desk_closed($1)', [by])).map(r => r.id)); return (await db.system('select * from desk_ports($1,$2)', [by, req.query.status ?? null])).map(r => ({ id: r.id, tenantId: r.tenant_id, company: r.company, closed: closed.has(r.tenant_id), numbers: r.numbers, carrier: r.carrier, status: r.status, focDate: r.foc_date, createdAt: r.created_at, updatedAt: r.updated_at, submittedAt: r.submitted_at }))
  })
  root.get<{ Params: { id: string } }>('/api/owner/porting/:id', { ...staff, schema: { params: idParams } }, async req => {
    const r = (await db.system('select * from desk_port($1,$2)', [me(req).id, req.params.id]))[0]; if (!r) throw new Refused('Request not found.', 404)
    return { ...shape(r), tenantId: r.tenant_id, company: r.company, events: r.events, carrierOn: !!cfg.carrier, orders: await ordersOf(db, me(req).id, r.tenant_id, 'port', r.id) }
  })
  // Staff send a received request to BulkVS: the order, then the signed letter and the bill attached to it. The request is then 'sent', and the server follows the order every hour.
  // The company reads fixed texts only; the carrier's words go to the journal.
  const CARRIER: Record<string, [string, number]> = { missing: ['Request not found.', 404], closed: ['This company is closed. Nothing more can change.', 409], status: ['Only a received request goes to the carrier.', 409], open: ['This request is with the carrier already.', 409] }
  root.post<{ Params: { id: string }; Body: { due?: string } }>('/api/owner/porting/:id/carrier', { ...staff, schema: { params: idParams, body: body([], { due: { type: 'string', format: 'date' } }) } }, async (req, reply) => {
    const c = cfg.carrier; if (!c) return reply.code(503).send({ code: 'carrier-off', message: 'BulkVS is not set up on this server. Send the request by hand and set its status.' })
    const by = me(req).id, id = req.params.id, due = req.body.due
    if (due && (![1, 2, 3, 4, 5].includes(new Date(due + 'T12:00:00Z').getUTCDay()) || due <= new Date().toISOString().slice(0, 10))) throw new Refused('The date must be a weekday after today.', 400)
    const s = (await db.system('select desk_carrier_start($1,$2,null,$3) o', [by, 'port', id]))[0].o; if (s.outcome !== 'ok') throw new Refused(...CARRIER[s.outcome])
    const r = s.item as Row, result = (state: string, orderId: string | null) => db.system('select desk_carrier_result($1,$2,$3,$4,null,null)', [by, s.order, state, orderId])
    let files; try { files = await portFiles(r, s.company, cfg.recordingsDir) } catch (e) { await result('failed', null); console.error('porting files:', id, (e as Error).message); throw new Refused('The bill of this request is missing on the server, so nothing was sent.', 409) }
    let placed
    try { placed = await c.portIn({ reference: id, numbers: r.numbers, accountNumber: r.account_number, pin: r.pin_encrypted ? cfg.vault.open(r.pin_encrypted).toString() : undefined, name: s.company, contact: r.authorized_name, address: tidy(r.service_address) as unknown as Street, due }) } catch (e) {
      if (e instanceof CarrierRefused) { await result('failed', null); await journal(db, s.tenant, 'port_carrier_refused', { request: id, error: (e as Error).message }); throw new Refused('BulkVS refused the order. Its reason is in the journal.', 409) }
      await result('unknown', null); await journal(db, s.tenant, 'port_carrier_unknown', { request: id, error: (e as Error).message })
      return reply.code(502).send({ code: 'carrier', message: 'BulkVS did not answer clearly, so the order may have been placed. Look for it in BulkVS, then say here what you found.' })
    }
    await result('pending', placed.orderId)
    const moved = (await db.system('select desk_port_status($1,$2,$3,$4,$5,$6) o', [by, id, 'sent', null, null, 'Sent to our carrier. It asks your current carrier to release the numbers.']))[0].o
    // Closed meanwhile: BulkVS has an order nobody wants. Staff stop it there; nothing more is sent.
    if (moved.outcome !== 'ok') { await journal(db, s.tenant, 'port_carrier_problem', { request: id, order: placed.orderId, numbers: r.numbers, error: `The request became ${moved.outcome} here while it was being sent. Cancel the order at BulkVS.` }); throw new Refused('The request changed while it was being sent. The order at BulkVS must be cancelled there; the journal has it.', 409) }
    let attached = true
    try { await c.portAttach(placed.orderId, 'Letter of authorization and the latest bill.', files); await db.system('select carrier_order_seen($1,null,true)', [s.order]) } catch (e) { attached = false; await journal(db, s.tenant, 'port_attach_failed', { request: id, order: placed.orderId, error: (e as Error).message }); await db.system('select carrier_order_seen($1,$2,null)', [s.order, 'files not sent']) }
    cfg.reload(s.tenant); tell(s.tenant, id); return { ok: true, orderId: placed.orderId, attached }
  })
  root.post<{ Params: { id: string } }>('/api/owner/porting/:id/pin', { ...staff, schema: { params: idParams } }, async req => {
    const s = (await db.system('select desk_port_pin($1,$2) p', [me(req).id, req.params.id]))[0].p as string | null; if (s === null) throw new Refused('Request not found.', 404)
    return { pin: s ? cfg.vault.open(s).toString() : null }
  })
  root.get<{ Params: { id: string } }>('/api/owner/porting/:id/bill', { ...staff, schema: { params: idParams } }, async (req, reply) => {
    const r = (await db.system('select * from desk_port_bill($1,$2)', [me(req).id, req.params.id]))[0]; return sendBill(reply, r?.bill_file, r?.bill_type)
  })
  const OUTCOME: Record<string, [string, number]> = { missing: ['Request not found.', 404], final: ['This request is finished. Nothing more can change.', 409], date: ['Choose the date the numbers move.', 400], reason: ['Write why the request was rejected.', 400], same: ['Nothing new. Change the status or the date, or add a note.', 409], closed: ['This company is closed. Nothing more can change.', 409] }
  // Done: the moved numbers join the company the way the operator Numbers action adds them, with the plan's limit. A number already somewhere is reported, never taken over.
  // The status and the numbers are one transaction, so a failure leaves the request as it was.
  root.post<{ Params: { id: string }; Body: { status: string; focDate?: string; reason?: string; note?: string; carrier?: 'bulkvs' | 'telnyx' } }>('/api/owner/porting/:id/status', { ...staff, schema: { params: idParams, body: body(['status'], { status: { enum: ['sent', 'scheduled', 'done', 'rejected', 'cancelled'] }, focDate: { type: 'string', format: 'date' }, reason: str(500), note: str(1000), carrier: { enum: ['bulkvs', 'telnyx'] } }) } }, async req => {
    const b = req.body, by = me(req).id; if (b.status === 'done' && !b.carrier) throw new Refused('Choose the carrier the numbers arrived at.', 400)
    const r = (await db.system('select tenant_id from desk_port($1,$2)', [by, req.params.id]))[0]; if (!r) throw new Refused(...OUTCOME.missing)
    const added: string[] = [], skipped: { number: string; why: string }[] = []
    const o = await db.tenant(r.tenant_id, async q => {
      const o = (await q('select desk_port_status($1,$2,$3,$4,$5,$6) o', [by, req.params.id, b.status, b.focDate ?? null, b.reason ?? null, b.note ?? null]))[0].o
      if (o.outcome === 'ok' && b.status === 'done') for (const n of o.numbers as string[]) {
        await q('savepoint number')
        try { await requireCapacity(q, 'numbers'); await q('select desk_number($1,$2,$3,$4,false)', [by, o.tenant, n, b.carrier]); added.push(n) } catch (e) {
          await q('rollback to savepoint number'); const x = e as Error & { code?: string }
          if (x instanceof PlanLimit) skipped.push({ number: n, why: x.message })
          else if (x.code === '23505') skipped.push({ number: n, why: (await q('select 1 from numbers where e164 = $1', [n])).length ? 'Already this company’s number.' : 'Belongs to another company. Not moved over.' })
          else throw e
        }
      }
      return o
    })
    if (o.outcome !== 'ok') throw new Refused(...OUTCOME[o.outcome])
    if (added.length) cfg.reload(o.tenant)
    tell(o.tenant, req.params.id); return { ok: true, added, skipped }
  })
  // Another carrier asks to take a company's numbers and names an account number and PIN. Staff check them here; the PIN itself is never shown. After 5 wrong PINs in an hour the company's numbers stay locked for the rest of it.
  root.post<{ Body: { account: string; pin: string } }>('/api/owner/port-out', { ...staff, schema: { body: body(['account', 'pin'], { account: str(40, 1), pin: str(20, 1) }) } }, async (req, reply) => {
    const by = me(req).id, r = (await db.system('select * from desk_port_out($1,$2)', [by, req.body.account]))[0]; if (!r) throw new Refused('No company has this account number.', 404)
    if (r.locked) return reply.code(429).send({ code: 'wait', message: 'Five wrong PINs for this account within an hour. Try again later.' })
    const match = !!r.pin && same(cfg.vault.open(r.pin).toString(), req.body.pin.trim()); await db.system('select desk_port_out_result($1,$2,$3)', [by, r.tenant_id, match])
    return { company: r.company, match }
  })
}
