import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { WebSocketServer, type WebSocket } from 'ws'

export const RATE = 16000
export type Who = 'customer' | 'agent'
/** One phrase of one side: 16 kHz mono PCM, and when it starts, in seconds from the start of the stream. */
export interface Phrase { who: Who; at: number; pcm: Int16Array }
export interface CutOptions { /** Loudness (RMS of 16-bit samples) that counts as speech. */ threshold?: number; quietMs?: number; maxMs?: number; /** Shorter bursts are clicks, not speech. */ minMs?: number; /** Kept before the first and after the last loud moment, so words are not clipped. */ padMs?: number }

const WINDOW = RATE / 50 // 20 ms
const ms = (n: number) => Math.round(n * RATE / 1000)

class Channel {
  private rest = new Int16Array(0)
  private clock = 0
  private pre: Int16Array[] = []
  private parts: Int16Array[] | null = null
  private start = 0; private lastLoud = 0; private loud = 0
  private who: Who; private o: Required<CutOptions>; private out: (p: Phrase) => void
  constructor(who: Who, o: Required<CutOptions>, out: (p: Phrase) => void) { this.who = who; this.o = o; this.out = out }
  push(pcm: Int16Array) {
    let all = pcm; if (this.rest.length) { all = new Int16Array(this.rest.length + pcm.length); all.set(this.rest); all.set(pcm, this.rest.length) }
    let i = 0; for (; i + WINDOW <= all.length; i += WINDOW) this.window(all.slice(i, i + WINDOW))
    this.rest = all.slice(i)
  }
  private window(w: Int16Array) {
    let sum = 0; for (const x of w) sum += x * x
    const loud = Math.sqrt(sum / w.length) >= this.o.threshold, at = this.clock; this.clock += w.length
    if (!this.parts) {
      if (!loud) { this.pre.push(w); while (this.pre.length * WINDOW > ms(this.o.padMs)) this.pre.shift(); return }
      this.parts = [...this.pre, w]; this.start = at - this.pre.length * WINDOW; this.pre = []; this.loud = 0
    } else this.parts.push(w)
    if (loud) { this.lastLoud = this.clock; this.loud += w.length }
    if (this.clock - this.lastLoud >= ms(this.o.quietMs) || this.clock - this.start >= ms(this.o.maxMs)) this.end()
  }
  /** Ends the phrase in progress, if any, as it is. */
  end() {
    const parts = this.parts; this.parts = null; this.pre = []; if (!parts) return
    if (this.loud < ms(this.o.minMs)) return
    const n = Math.min(parts.length * WINDOW, this.lastLoud + ms(this.o.padMs) - this.start), pcm = new Int16Array(n)
    let off = 0; for (const p of parts) { if (off >= n) break; pcm.set(p.subarray(0, n - off), off); off += p.length }
    this.out({ who: this.who, at: this.start / RATE, pcm })
  }
  skip(seconds: number) { this.end(); this.rest = new Int16Array(0); this.clock += Math.round(seconds * RATE) }
}

/** Cuts the two sides of one call into phrases by loudness: a phrase starts with speech and ends after 700 ms of quiet or at 15 s. */
export class Phrases {
  private ch: Record<Who, Channel>
  constructor(out: (p: Phrase) => void, o: CutOptions = {}) {
    const opts = { threshold: 400, quietMs: 700, maxMs: 15_000, minMs: 150, padMs: 200, ...o }
    this.ch = { customer: new Channel('customer', opts, out), agent: new Channel('agent', opts, out) }
  }
  push(who: Who, pcm: Int16Array) { this.ch[who].push(pcm) }
  /** Time that passed without audio, as during a pause, so later phrases keep their place in the call. */
  skip(seconds: number) { this.ch.customer.skip(seconds); this.ch.agent.skip(seconds) }
  flush() { this.ch.customer.end(); this.ch.agent.end() }
}

/** Splits interleaved 16-bit stereo (left, right, left, ...) into its two sides. */
export function split(buf: Buffer) {
  const n = buf.length >> 2, left = new Int16Array(n), right = new Int16Array(n)
  for (let i = 0; i < n; i++) { left[i] = buf.readInt16LE(i * 4); right[i] = buf.readInt16LE(i * 4 + 2) }
  return { left, right }
}

export interface LiveConfig { /** LIVE_TEXT=1: this server may run live text at all. */ on: boolean; port: number; /** Calls with live text at the same time. */ max: number; /** Phrases sent to the speech engine at the same time. */ workers: number; /** Where whisper-server listens, on 127.0.0.1. */ enginePort: number }
/** Throws on a value that is not a whole number in range, so the service does not start with a setting it would misread. */
export function liveConfig(env: Record<string, string | undefined> = process.env): LiveConfig {
  const num = (k: string, dflt: number, min: number, max: number) => { const v = env[k]?.trim(); if (!v) return dflt; if (!/^\d+$/.test(v) || +v < min || +v > max) throw new Error(`${k} must be a whole number from ${min} to ${max}, not "${v}"`); return +v }
  return { on: env.LIVE_TEXT === '1', port: num('LIVE_PORT', 8091, 1, 65535), max: num('LIVE_MAX', 8, 0, 1000), workers: num('LIVE_WORKERS', 1, 1, 64), enginePort: num('WHISPER_PORT', 8092, 1, 65535) }
}

interface Stream { tenantId: string; callId: string; secret: Buffer; ws?: WebSocket; paused: boolean; pausedAt: number; cut: Phrases; carry: Buffer }

/**
 * Takes each call's audio from FreeSWITCH (mod_audio_stream, stereo 16 kHz: the customer's channel on the left, what the customer hears on the right)
 * and hands it to the cutter. Only on 127.0.0.1, and only a connection that brings the secret made for that call; anything else is closed unread.
 * Nothing is written to disk; a call's state is dropped when it ends.
 */
export class LiveAudio extends EventEmitter {
  /** The company switch. Off until it is set. */
  liveFor: (tenantId: string) => Promise<boolean> = async () => false
  /** Where phrases go, for the speech engine. */
  onPhrase: (callId: string, p: Phrase, tenantId: string) => void = () => {}
  port = 0
  private cfg: Pick<LiveConfig, 'on' | 'port' | 'max'>
  private streams = new Map<string, Stream>()
  private http = createServer((_, res) => { res.writeHead(404).end() })
  private wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20, perMessageDeflate: false })
  constructor(cfg: Pick<LiveConfig, 'on' | 'port' | 'max'>) {
    super(); this.cfg = cfg
    this.http.on('upgrade', (req, sock, head) => {
      const m = /^\/live\/([0-9a-f-]{36})\/([0-9a-f]{48})$/.exec(req.url ?? ''), s = m ? this.streams.get(m[1]) : undefined
      if (!m || !s || !timingSafeEqual(s.secret, Buffer.from(m[2], 'hex'))) return void sock.destroy()
      this.wss.handleUpgrade(req, sock, head, ws => this.attach(s, ws))
    })
    this.http.on('clientError', (_, sock) => sock.destroy())
  }
  get enabled() { return this.cfg.on }
  listen() { return new Promise<void>((ok, no) => { this.http.once('error', no); this.http.listen(this.cfg.port, '127.0.0.1', () => { this.port = (this.http.address() as AddressInfo).port; ok() }) }) }
  private opening = new Set<string>()
  close() { this.port = 0; for (const id of [...this.streams.keys()]) this.end(id); return new Promise<void>(ok => { this.wss.close(); this.http.close(() => ok()); this.http.closeAllConnections() }) }
  count() { return this.streams.size }
  /** The address FreeSWITCH should stream this call to, or null: live text is off for this server or company, or the server is full (then 'busy' is emitted). */
  async open(tenantId: string, callId: string): Promise<string | null> {
    if (!this.cfg.on || !this.port || this.streams.has(callId) || this.opening.has(callId)) return null
    this.opening.add(callId)
    try { if (!await this.liveFor(tenantId).catch(() => false) || !this.port) return null } finally { this.opening.delete(callId) }
    if (this.streams.size >= this.cfg.max) { this.emit('busy', tenantId, callId); return null }
    const secret = randomBytes(24)
    this.streams.set(callId, { tenantId, callId, secret, paused: false, pausedAt: 0, cut: new Phrases(p => this.onPhrase(callId, p, tenantId)), carry: Buffer.alloc(0) })
    return `ws://127.0.0.1:${this.port}/live/${callId}/${secret.toString('hex')}`
  }
  /** While paused nothing that arrives is used, even if FreeSWITCH is late to stop sending. */
  pause(callId: string, paused: boolean) {
    const s = this.streams.get(callId); if (!s || s.paused === paused) return
    s.paused = paused; s.carry = Buffer.alloc(0)
    if (paused) { s.pausedAt = Date.now(); s.cut.flush() } else s.cut.skip((Date.now() - s.pausedAt) / 1000)
  }
  /** The call ended or stopped being recorded: forget it, without finishing a phrase. Emits 'ended' even for a call that got no stream. */
  end(callId: string) { this.emit('ended', callId); const s = this.streams.get(callId); if (!s) return; this.streams.delete(callId); s.ws?.terminate() }
  private attach(s: Stream, ws: WebSocket) {
    if (this.streams.get(s.callId) !== s) return void ws.terminate()
    // A new connection for the same call (the module connected again) takes over; the old one is closed.
    const old = s.ws; s.ws = ws; s.carry = Buffer.alloc(0); old?.terminate(); ws.on('error', () => ws.terminate())
    ws.on('message', (data, binary) => {
      if (!binary || s.paused || s.ws !== ws || this.streams.get(s.callId) !== s) return // text is the module's own metadata
      const buf = s.carry.length ? Buffer.concat([s.carry, data as Buffer]) : data as Buffer, whole = buf.length & ~3
      s.carry = Buffer.from(buf.subarray(whole))
      const { left, right } = split(buf.subarray(0, whole)); s.cut.push('customer', left); s.cut.push('agent', right)
    })
  }
}
