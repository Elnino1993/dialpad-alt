import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket } from 'ws'
import { readdir, readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import type { Db, Row } from '../src/db.ts'
import type { Esl, Headers } from '../src/esl.ts'
import { hashPassword } from '../src/auth.ts'
import { DEFAULT_TEXT, type Speak } from '../src/voice.ts'
import { stripePayments, type Payments, type PlanRow, type StripeEvent, type SubscriptionNow } from '../src/billing/payments.ts'
import { CarrierRefused, type AddressCheck, type Attachment, type Available, type CampaignOrder, type Carrier, type PortLine, type PortOrder, type Street } from '../src/carrier.ts'

export const wait = (ms = 5) => new Promise<void>(r => setTimeout(r, ms))
export async function until(fn: () => unknown, what = 'condition') { for (let i = 0; i < 400; i++) { if (await fn()) return; await wait() } throw new Error('timed out: ' + what) }

export async function testDb() {
  const pg = new PGlite()
  const dir = new URL('../db/', import.meta.url)
  for (const f of (await readdir(dir)).filter(x => x.endsWith('.sql')).sort()) await pg.exec(await readFile(new URL(f, dir), 'utf8'))
  const db: Db = {
    tenant: (t, fn) => pg.transaction(async tx => { await tx.exec('set local role switchyard_app'); await tx.query("select set_config('app.tenant_id', $1, true)", [t]); return fn(async (s, p) => (await tx.query<Row>(s, p as any[])).rows) }),
    system: (s, p) => pg.transaction(async tx => { await tx.exec('set local role switchyard_app'); return (await tx.query<Row>(s, p as any[])).rows }),
  }
  const admin = async (s: string, p: unknown[] = []) => (await pg.query<Row>(s, p as any[])).rows
  const hash = await hashPassword('correct horse battery')
  async function company(name: string, main: string, people: string[]) {
    const id = (await admin('insert into tenants (name) values ($1) returning id', [name]))[0].id as string
    const dept = (await admin("insert into departments (tenant_id, name) values ($1,'Sales') returning id", [id]))[0].id as string
    const users: string[] = []
    for (const p of people) {
      const u = (await admin('insert into users (tenant_id, email, name, password_hash) values ($1,$2,$3,$4) returning id', [id, p + '@example.com', p, hash]))[0].id as string
      await admin('insert into department_members values ($1,$2,$3)', [id, dept, u]); users.push(u)
    }
    await admin("insert into numbers (e164, tenant_id, carrier, department_id) values ($1,$2,'bulkvs',$3)", [main, id, dept])
    return { id, dept, users }
  }
  return { db, admin, company, close: () => pg.close() }
}

/** Behaves like FreeSWITCH for the commands we use. Tests decide when each leg answers. */
export class FakeEsl extends EventEmitter implements Esl {
  ready = true
  sent: string[] = []
  up = new Set<string>()
  pending = new Map<string, { dest: string; ok(r: string): void }>()
  holdNotice = false
  failBridge = false
  pairs = new Map<string, string>()
  /** What each leg was last moved to. */
  apps = new Map<string, string>()
  /** What each leg's hangup event carries besides the cause, such as its sound measurements. */
  vars = new Map<string, Record<string, string>>()
  /** Live audio streams (mod_audio_stream) by leg: where they go and whether they are paused. */
  streams = new Map<string, { url: string; paused: boolean }>()
  /** While set, a stream start waits for it before FreeSWITCH answers, as when the module is slow to connect. */
  startGate?: Promise<unknown>
  /** FreeSWITCH without mod_audio_stream loaded. */
  noStream = false
  /** Events fired inside FreeSWITCH with sendevent, such as the lamps' PRESENCE_IN. */
  events: { name: string; headers: Headers }[] = []
  async sendEvent(name: string, headers: Headers) { this.events.push({ name, headers }); return '+OK' }
  fire(name: string, uuid: string, extra: Record<string, string> = {}) { this.emit('event', { 'Event-Name': name, 'Unique-ID': uuid, ...(name === 'CHANNEL_HANGUP_COMPLETE' ? this.vars.get(uuid) : {}), ...extra }) }
  async api(cmd: string): Promise<string> {
    this.sent.push(cmd); const [name, uuid, a, b] = cmd.split(' ')
    if (name === 'uuid_exists') return String(this.up.has(uuid))
    if (name === 'sched_hangup') return '+OK'
    if (name === 'sofia' || name === 'sched_api' || name === 'sched_del') return '+OK'
    // Group calls and conference rooms: who sits in which room, as FreeSWITCH lists it.
    if (name === 'conference') { if (a !== 'json_list') return '+OK Member muted'; const members = [...this.apps].filter(([u, app]) => (app === `conference:${uuid}@sy` || app.startsWith(`conference:${uuid}@rooms`)) && this.up.has(u)).map(([u], i) => ({ id: i + 1, uuid: u })); return JSON.stringify([{ conference_name: uuid, members }]) }
    if (name === 'uuid_kill') { this.streams.delete(uuid); const p = this.pending.get(uuid); if (p) { this.pending.delete(uuid); p.ok('-ERR ' + a) } if (this.up.delete(uuid)) setImmediate(() => this.fire('CHANNEL_HANGUP_COMPLETE', uuid, { 'Hangup-Cause': a })); return '+OK' }
    if (!this.up.has(uuid)) return '-ERR No such channel!'
    if (name === 'uuid_audio_stream' && this.noStream) return '-ERR Command not found!'
    if (name === 'uuid_audio_stream') { const s = this.streams.get(uuid); if (a === 'start') { if (s) return '-ERR'; await this.startGate; this.streams.set(uuid, { url: b, paused: false }) } else if (!s) return '-ERR'; else if (a === 'stop') this.streams.delete(uuid); else s.paused = a === 'pause'; return '+OK Success' }
    if (name === 'uuid_bridge' && this.up.has(a) && !this.failBridge) this.pairs.set(uuid, a)
    if (name === 'uuid_park') { const other = this.pairs.get(uuid); this.pairs.delete(uuid); if (other && this.up.delete(other)) this.fire('CHANNEL_HANGUP_COMPLETE', other, { 'Hangup-Cause': 'NORMAL_CLEARING' }) } // at once, like the real thing
    if (name === 'uuid_transfer') { const other = this.pairs.get(uuid) ?? [...this.pairs].find(x => x[1] === uuid)?.[0]; this.pairs.delete(uuid); if (other) this.pairs.delete(other); this.apps.set(uuid, cmd.split(' ').at(-2)!); if (a === '-both' && other) { this.apps.delete(other); this.apps.set(other, b) } }
    // The real thing reports these a moment after it has said +OK.
    if (name === 'uuid_transfer' && cmd.includes('park')) { const second = a === '-both' ? [...this.apps.keys()].at(-1) : undefined; for (const u of new Set([uuid, ...(second && second !== uuid ? [second] : [])])) setTimeout(() => this.fire('CHANNEL_PARK', u), 2) }
    if (name === 'uuid_bridge' && !this.failBridge && this.up.has(a)) setTimeout(() => this.fire('CHANNEL_BRIDGE', uuid), 2)
    if (name === 'uuid_bridge') return this.failBridge || !this.up.has(a) ? '-ERR' : '+OK ' + a
    if (name === 'uuid_broadcast' && !a.startsWith('tone_stream') && !this.holdNotice) setTimeout(() => this.fire('PLAYBACK_STOP', uuid, { 'Playback-File-Path': a }), 2)
    return '+OK'
  }
  bgapi(cmd: string): Promise<string> {
    this.sent.push(cmd); const uuid = /origination_uuid=([^,}]+)/.exec(cmd)![1], dest = /}(\S+)/.exec(cmd)![1], room = /&conference\(([^)]+)\)/.exec(cmd)?.[1]
    return new Promise(ok => this.pending.set(uuid, { dest, ok: r => { if (room && r.startsWith('+OK')) this.apps.set(uuid, 'conference:' + room); ok(r) } }))
  }
  leg(match: string) { for (const [uuid, p] of this.pending) if (p.dest.includes(match)) return uuid; return undefined }
  async answer(match: string) { await until(() => this.leg(match), 'leg ' + match); const u = this.leg(match)!, p = this.pending.get(u)!; this.pending.delete(u); this.up.add(u); p.ok('+OK ' + u); return u }
  async reject(match: string, cause: string) { await until(() => this.leg(match), 'leg ' + match); const u = this.leg(match)!, p = this.pending.get(u)!; this.pending.delete(u); this.fire('CHANNEL_HANGUP_COMPLETE', u, { 'Hangup-Cause': cause }); await wait(); p.ok('-ERR ' + cause); return u }
  drop(uuid: string, cause = 'NORMAL_CLEARING') { this.up.delete(uuid); this.streams.delete(uuid); this.fire('CHANNEL_HANGUP_COMPLETE', uuid, { 'Hangup-Cause': cause }) }
}

/** Names files after their text, so tests can see what the caller heard. */
export const fakeSpeak: Speak = async text => `/s/${Object.entries(DEFAULT_TEXT).find(x => x[1] === text)?.[0] ?? text.replace(/\W+/g, '_')}.wav`

/** Stands in for Stripe. Price ids follow the amounts, so a changed amount gives a new price as in Stripe. Event signatures are checked for real, against `webhookSecret`. */
export class FakePayments implements Payments {
  calls: [string, unknown[]][] = []
  webhookSecret = 'whsec_test'
  /** Methods whose next call fails, as when Stripe is down. */
  failing = new Set<string>()
  /** Methods whose next call Stripe refuses outright, as with a bad request. */
  refusing = new Set<string>()
  private note(method: string, ...args: unknown[]) {
    this.calls.push([method, args]); if (this.failing.delete(method)) throw new Error('Stripe is down.')
    if (this.refusing.delete(method)) throw Object.assign(new Error('No such charge.'), { type: 'StripeInvalidRequestError', statusCode: 400 })
  }
  of(method: string) { return this.calls.filter(c => c[0] === method).map(c => c[1]) }
  async syncPlan(p: PlanRow) { this.note('syncPlan', p); return { product: p.stripe_product ?? 'prod_' + p.id, seatPrice: `price_seat_${p.id}_${p.seat_cents}`, numberPrice: `price_number_${p.id}_${p.number_cents}` } }
  async checkout(o: Parameters<Payments['checkout']>[0]) { this.note('checkout', o); return 'https://checkout.test/' + o.ref }
  async portalConfiguration() { this.note('portalConfiguration'); return 'bpc_cards' }
  async portal(customer: string, returnUrl: string, configuration: string) { this.note('portal', customer, returnUrl, configuration); return 'https://portal.test/' + customer }
  async setQuantities(subscription: string, seats: number, numbers: number) { this.note('setQuantities', subscription, seats, numbers) }
  async moveToPrices(subscription: string, plan: PlanRow) { this.note('moveToPrices', subscription, plan) }
  async addLine(o: Parameters<Payments['addLine']>[0]) { this.note('addLine', o) }
  async finalInvoice(o: Parameters<Payments['finalInvoice']>[0]) { this.note('finalInvoice', o) }
  /** Subscription → what Stripe says of it now, as tests set it; unknown ones read as null. */
  subscriptions: Record<string, SubscriptionNow> = {}
  async subscriptionNow(subscription: string) { this.note('subscriptionNow', subscription); return this.subscriptions[subscription] ?? null }
  async refund(charge: string, cents?: number, key?: string) { this.note('refund', charge, cents, key) }
  /** Runs inside cancelNow, as when Stripe's deleted event comes before the caller goes on. */
  onCancel?: (subscription: string, reason?: string) => Promise<unknown>
  async cancelNow(subscription: string, reason?: string) { this.note('cancelNow', subscription, ...(reason ? [reason] : [])); await this.onCancel?.(subscription, reason) }
  /** Invoice → what paid it, and charge → customer, as tests set them. */
  payments: Record<string, string> = {}
  charges: Record<string, string> = {}
  /** Subscription → trial end, in seconds. */
  trials: Record<string, number> = {}
  async trialEnd(subscription: string) { this.note('trialEnd', subscription); const t = this.trials[subscription]; return t ? new Date(t * 1000) : null }
  async paymentOf(invoice: string) { this.note('paymentOf', invoice); return this.payments[invoice] ?? null }
  async chargeCustomer(charge: string) { this.note('chargeCustomer', charge); return this.charges[charge] ?? null }
  async coupon(subscription: string, percentOff: number, months: number, key?: string) { this.note('coupon', subscription, percentOff, months, key) }
  async trialUntil(subscription: string, until: Date) { this.note('trialUntil', subscription, until) }
  async cancelAtEnd(subscription: string) { this.note('cancelAtEnd', subscription) }
  event(raw: Buffer, signature: string): StripeEvent { this.note('event', raw, signature); return stripePayments('sk_test_offline', this.webhookSecret).event(raw, signature) }
}

/** A carrier with numbers for sale in 305, as tests set them; one in the fictional 555 exchange, which is never offered. `failing`: the next purchase gets no clear answer;
 * `refusing`: the next one is refused; `onBuy` runs while the carrier sells, as when something changes meanwhile.
 * The rest as BulkVS's API would: `fail` makes the next call of that method unclear ('unclear') or refused ('refused'); every call is in `log`. */
export class FakeCarrier implements Carrier {
  stock: Available[] = [...Array.from({ length: 7 }, (_, i) => ({ e164: `+1305200019${i}`, city: 'Miami', state: 'FL', mrc: 0.05, nrc: 0 })), { e164: '+13055550199', city: 'Miami', state: 'FL', mrc: 0.05, nrc: 0 }, { e164: '+13052000180', city: 'Miami', state: 'FL', mrc: 0.05, nrc: 1 }]
  searched: string[] = []; bought: string[] = []; failing = false; refusing = false; onBuy?: (e164: string) => Promise<unknown>
  log: [string, unknown][] = []; fail: Record<string, 'unclear' | 'refused'> = {}
  /** What the carrier holds: 911 records by number, port orders and their lines, campaigns by TCR id, numbers it said it released, numbers it says are not portable, addresses it cannot find (by street). */
  e911 = new Map<string, { name: string; address: string }>(); ports = new Map<string, { order: PortOrder; lines: PortLine[]; files: Attachment[] }>(); campaigns = new Map<string, boolean>(); released: string[] = []; notPortable = new Set<string>(); badStreets = new Set<string>()
  private n = 0
  private step(method: string, arg: unknown) { this.log.push([method, arg]); const f = this.fail[method]; delete this.fail[method]; if (f === 'refused') throw new CarrierRefused(`${method}: refused by the carrier`); if (f === 'unclear') throw new Error('socket hang up') }
  async searchNumbers(o: { areaCode: string; limit?: number }) { this.searched.push(o.areaCode); return this.stock.filter(n => n.e164.startsWith('+1' + o.areaCode)).slice(0, o.limit ?? 20) }
  async buyNumber(e164: string) {
    if (this.refusing) { this.refusing = false; throw new CarrierRefused('Telephone Number not available to Purchase') }
    if (this.failing) { this.failing = false; throw new Error('socket hang up') }
    await this.onBuy?.(e164); this.bought.push(e164); this.stock = this.stock.filter(n => n.e164 !== e164); return { ok: true as const }
  }
  async releaseNumber(e164: string) { this.step('releaseNumber', e164); if (this.released.includes(e164)) return 'gone' as const; this.released.push(e164); return 'released' as const }
  async validateAddress(a: Street): Promise<AddressCheck> { this.step('validateAddress', a); return this.badStreets.has(a.street) ? { valid: false, reason: 'INVALID ADDRESS' } : { valid: true, id: 'A' + [a.street, a.unit ?? '', a.city, a.state, a.zip].join('|') } }
  async setE911(e164: string, name: string, id: string) { this.step('setE911', [e164, name, id]); this.e911.set(e164, { name, address: id }) }
  async removeE911(e164: string) { this.step('removeE911', e164); this.e911.delete(e164) }
  async portability(e164: string) { this.step('portability', e164); return { portable: !this.notPortable.has(e164) } }
  /** Runs while the carrier takes a port order, as when something changes meanwhile. */
  onPortIn?: () => Promise<unknown>
  async portIn(order: PortOrder) { this.step('portIn', order); await this.onPortIn?.(); const id = 'P' + ++this.n; this.ports.set(id, { order, lines: order.numbers.map(e164 => ({ e164, status: 'SUBMITTED' })), files: [] }); return { orderId: id } }
  async portAttach(orderId: string, _note: string, files: Attachment[]) { this.step('portAttach', orderId); this.ports.get(orderId)!.files.push(...files) }
  async portStatus(orderId: string) { this.step('portStatus', orderId); return this.ports.get(orderId)?.lines ?? [] }
  async registerCampaign(o: CampaignOrder) { this.step('registerCampaign', o); return { orderId: 'C' + ++this.n, status: 'PENDING', feeCents: 3600 } }
  async campaignApproved(tcr: string) { this.step('campaignApproved', tcr); return this.campaigns.has(tcr) ? this.campaigns.get(tcr)! : null }
  calls(method: string) { return this.log.filter(l => l[0] === method).map(l => l[1]) }
}

/** 16 kHz mono audio from parts of [seconds, speech?]: speech is a wavering tone, quiet is faint noise. */
export function speechPcm(parts: [number, boolean][]) {
  const n = parts.reduce((a, [s]) => a + Math.round(s * 16000), 0), pcm = new Int16Array(n); let i = 0
  for (const [s, loud] of parts) for (let k = 0; k < Math.round(s * 16000); k++, i++) pcm[i] = loud ? Math.round(6000 * (0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * k / 16000)) * Math.sin(2 * Math.PI * 220 * k / 16000)) : Math.round((Math.random() - 0.5) * 100)
  return pcm
}
/** A 16 kHz stereo WAV file: left is the customer, right the agent, as mod_audio_stream sends them. */
export function stereoWav(left: Int16Array, right: Int16Array) {
  const n = Math.max(left.length, right.length), data = Buffer.alloc(n * 4), h = Buffer.alloc(44)
  for (let i = 0; i < n; i++) { data.writeInt16LE(left[i] ?? 0, i * 4); data.writeInt16LE(right[i] ?? 0, i * 4 + 2) }
  h.write('RIFF'); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22); h.writeUInt32LE(16000, 24); h.writeUInt32LE(64000, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40)
  return Buffer.concat([h, data])
}
/** Stands in for mod_audio_stream: connects to the address and sends the WAV's samples in 20 ms binary frames. Resolves with the socket, or null if the connection was refused. */
export async function fakeAudioSender(url: string, file?: Buffer, frame = 1280) {
  const ws = new WebSocket(url)
  const ok = await new Promise<boolean>(r => { ws.once('open', () => r(true)); ws.once('error', () => r(false)); ws.once('close', () => r(false)) })
  if (!ok) return null
  if (file) { const data = file.subarray(44); for (let i = 0; i < data.length; i += frame) ws.send(data.subarray(i, i + frame)); await new Promise<void>(r => ws.send(Buffer.alloc(0), () => r())) }
  return ws
}
export const closed = (ws: WebSocket) => ws.readyState === WebSocket.CLOSED ? Promise.resolve() : new Promise<void>(r => ws.once('close', () => r()))

export interface EngineAsk { wav: Buffer; fields: Record<string, string> }
/**
 * Stands in for whisper.cpp's whisper-server: answers POST /inference (multipart, field "file") with {"text": ...} and GET /health.
 * answer() decides the text; down: the connection is cut, as when the program is not running; slow: each answer waits this long.
 */
export async function fakeEngine(answer: (a: EngineAsk) => string = () => 'Hello there.') {
  const e = { url: '', asked: [] as EngineAsk[], down: false, slow: 0, answer, close: () => new Promise<void>(r => { srv.close(() => r()); srv.closeAllConnections() }) }
  const srv = createServer(async (req, res) => {
    if (e.down) return void req.socket.destroy()
    if (req.method === 'GET' && req.url === '/health') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}')
    if (req.method !== 'POST' || req.url !== '/inference') return void res.writeHead(404).end()
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer)
    const form = await new Request('http://engine/inference', { method: 'POST', headers: { 'content-type': req.headers['content-type'] ?? '' }, body: Buffer.concat(chunks) }).formData()
    const file = form.get('file'); if (!(file instanceof Blob)) return void res.writeHead(400).end('{"error":"no \'file\' field in the request"}')
    const a: EngineAsk = { wav: Buffer.from(await file.arrayBuffer()), fields: Object.fromEntries([...form.entries()].filter(([k]) => k !== 'file').map(([k, v]) => [k, String(v)])) }; e.asked.push(a)
    if (e.slow) await wait(e.slow)
    if (e.down) return void req.socket.destroy()
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: e.answer(a) }))
  })
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r)); e.url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
  return e
}
/** Reads the app's event stream (/api/events) as a signed-in person: every event with its data. */
export async function eventStream(base: string, cookie: string) {
  const got: { event: string; data: any }[] = [], ac = new AbortController()
  const r = await fetch(base + '/api/events', { headers: { cookie }, signal: ac.signal }); if (!r.ok) throw new Error('events: ' + r.status)
  void (async () => { let buf = ''; try { for await (const c of r.body!) { buf += Buffer.from(c).toString(); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const m = buf.slice(0, i); buf = buf.slice(i + 2); const ev = /^event: (.+)$/m.exec(m)?.[1], data = /^data: (.*)$/m.exec(m)?.[1]; if (ev) got.push({ event: ev, data: data ? JSON.parse(data) : null }) } } } catch {} })()
  return { got, of: (event: string) => got.filter(x => x.event === event).map(x => x.data), close: () => ac.abort() }
}
