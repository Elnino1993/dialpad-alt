/**
 * Live text: each phrase goes to whisper.cpp's own server (whisper-server, on this machine, model kept in memory) and comes back as a line.
 * Nothing is stored: lines go to the call's agent and the supervisors listening to it, and are gone.
 * The server never falls behind silently: a phrase that waited more than 10 s is dropped and the call is shown as paused.
 */
import { EventEmitter } from 'node:events'
import type { Calls } from '../calls.ts'
import type { Db } from '../db.ts'
import { clean, hideNumbers } from '../transcribe.ts'
import { RATE, type LiveAudio, type Phrase, type Who } from './audio.ts'
import { Hints } from './hints.ts'

export interface LiveLine { callId: string; who: Who; at: number; text: string }
/** busy: the server has no room for this call, or is behind. engine: the speech engine does not answer. off: the company switched live text off. */
export type PauseReason = 'busy' | 'engine' | 'off'
/** One phrase (a 16 kHz mono WAV) to text. Throws when the engine does not answer properly. */
export type Engine = (wav: Buffer, vocabulary: string, signal: AbortSignal) => Promise<string>

export function wav16(pcm: Int16Array): Buffer {
  const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), h = Buffer.alloc(44)
  h.write('RIFF'); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40)
  return Buffer.concat([h, data])
}

/** whisper-server's POST /inference: multipart with the WAV in "file"; with response_format=json it answers {"text": ...}, or {"error": ...} with a 4xx/5xx. */
export function whisperServer(base: string): Engine {
  return async (wav, vocabulary, signal) => {
    const f = new FormData(), words = vocabulary.replace(/\s+/g, ' ').trim().slice(0, 600)
    f.set('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'phrase.wav')
    f.set('response_format', 'json'); f.set('temperature', '0.0'); f.set('temperature_inc', '0.2'); f.set('no_timestamps', 'true'); f.set('suppress_nst', 'true')
    // As in the after-call transcript: a full sentence, because the model copies the style of the hint. Always sent, even empty.
    f.set('prompt', words ? `Glossary: ${words.replace(/[.\s]+$/, '')}.` : '')
    const r = await fetch(base + '/inference', { method: 'POST', body: f, signal }), body = await r.json().catch(() => null) as { text?: unknown; error?: unknown } | null
    if (!r.ok || typeof body?.text !== 'string') throw new Error(`speech engine: ${r.status} ${typeof body?.error === 'string' ? body.error : ''}`.trim())
    return body.text
  }
}
/** GET /health answers 200 {"status":"ok"} once the model is loaded, 503 while it loads. */
export const engineUp = (base: string) => fetch(base + '/health', { signal: AbortSignal.timeout(3000) }).then(r => r.ok, () => false)

interface Job { callId: string; p: Phrase; vocabulary: string; queued: number }
export interface HearOptions {
  /** Phrases sent to the engine at the same time. whisper-server answers one at a time, so this is one per whisper-server process. */ workers: number
  /** A phrase that waited longer is dropped. */ maxWaitMs?: number
  /** An answer that comes later than maxWaitMs plus this after the phrase was queued is too late to show, and counts as dropped. */ lateMs?: number
  /** An answer that takes longer is given up. */ timeoutMs?: number
  /** Whether the engine answers at all (its /health), to tell a busy engine from a dead one after a timeout. */ up?: () => Promise<boolean>
}
const WINDOW = 15 * 60_000
/** How far back a call's lines are kept, for a suggested answer. Only in memory, and gone when the call ends. */
export const RECENT_MS = 3 * 60_000

/**
 * The queue between the cutter and the speech engine. Emits 'line' (LiveLine), 'paused' ({ callId, reason }) and 'resumed' ({ callId }).
 * A call is paused when one of its phrases is dropped (busy) or failed (engine), and resumed by its next line.
 */
export class Hearing extends EventEmitter {
  private queue: Job[] = []
  private running = 0
  private dropped: number[] = []
  private full: number[] = []
  private paused = new Map<string, PauseReason>()
  /** Calls with live text now. What comes back for a call that has ended is thrown away. */
  private known = new Set<string>()
  /** Each call's lines of the last few minutes, with the time they came. */
  private lines = new Map<string, { got: number; l: LiveLine }[]>()
  private engine: Engine; private workers: number; private maxWait: number; private late: number; private timeout: number; private up: () => Promise<boolean>
  private tick: NodeJS.Timeout
  constructor(engine: Engine, o: HearOptions) {
    super(); this.engine = engine; this.workers = o.workers; this.maxWait = o.maxWaitMs ?? 10_000; this.late = o.lateMs ?? 3000; this.timeout = o.timeoutMs ?? 20_000; this.up = o.up ?? (async () => false)
    // Phrases also age while every worker is stuck on a slow answer.
    this.tick = setInterval(() => this.sweep(), Math.min(1000, this.maxWait / 2)); this.tick.unref()
  }
  add(callId: string, p: Phrase, vocabulary = '') { this.known.add(callId); this.queue.push({ callId, p, vocabulary, queued: Date.now() }); this.next() }
  /** The server had no room for this call (LIVE_MAX): it gets no live text at all. */
  noRoom(callId: string) { this.full.push(Date.now()); this.known.add(callId); this.pause(callId, 'busy') }
  /** The call ended: its waiting phrases go, and so does its state. */
  forget(callId: string) { this.queue = this.queue.filter(j => j.callId !== callId); this.paused.delete(callId); this.known.delete(callId); this.lines.delete(callId) }
  /** The call's lines of the last 3 minutes, in the order they were said. */
  recent(callId: string): LiveLine[] { const since = Date.now() - RECENT_MS; return (this.lines.get(callId) ?? []).filter(x => x.got > since).map(x => x.l).sort((a, b) => a.at - b.at) }
  pausedOf(callId: string) { return this.paused.get(callId) ?? null }
  status() { this.trim(); return { queue: this.queue.length, dropped: this.dropped.length, full: this.full.length } }
  private trim() { const since = Date.now() - WINDOW; this.dropped = this.dropped.filter(t => t > since); this.full = this.full.filter(t => t > since) }
  private drop(callId: string) { this.dropped.push(Date.now()); this.pause(callId, 'busy') }
  close() { clearInterval(this.tick); this.queue = []; this.lines.clear() }
  private pause(callId: string, reason: PauseReason) { if (!this.known.has(callId) || this.paused.get(callId) === reason) return; this.paused.set(callId, reason); this.emit('paused', { callId, reason }) }
  private sweep() {
    const old = Date.now() - this.maxWait
    for (const j of this.queue.filter(j => j.queued < old)) this.drop(j.callId)
    this.queue = this.queue.filter(j => j.queued >= old); this.trim()
  }
  private next() {
    this.sweep()
    while (this.running < this.workers && this.queue.length) { const j = this.queue.shift()!; this.running++; void this.hear(j).finally(() => { this.running--; this.next() }) }
  }
  private async hear(j: Job) {
    let raw: string
    try { raw = await this.engine(wav16(j.p.pcm), j.vocabulary, AbortSignal.timeout(this.timeout)) } catch (e) {
      // A timeout from an engine that still answers its health check means it is behind, not down.
      const slow = (e as Error).name === 'TimeoutError' && await this.up().catch(() => false)
      if (!this.known.has(j.callId)) return // the call ended meanwhile: nothing to pause, and nothing dropped
      return slow ? this.drop(j.callId) : this.pause(j.callId, 'engine')
    }
    if (!this.known.has(j.callId)) return
    if (Date.now() - j.queued > this.maxWait + this.late) return this.drop(j.callId) // too late to be of use to anyone on the call
    if (this.paused.delete(j.callId)) this.emit('resumed', { callId: j.callId })
    const text = hideNumbers(clean(raw)); if (!/[\p{L}\p{N}]/u.test(text)) return
    const l: LiveLine = { callId: j.callId, who: j.p.who, at: Math.round(j.p.at * 10) / 10, text }, now = Date.now(), kept = (this.lines.get(j.callId) ?? []).filter(x => x.got > now - RECENT_MS)
    kept.push({ got: now, l }); this.lines.set(j.callId, kept); this.emit('line', l)
  }
}

/** Connects the company switch, the audio, the speech engine, the hint cards and the people on the call. */
export function wireLive(db: Db, calls: Calls, live: Pick<LiveAudio, 'liveFor' | 'onPhrase' | 'on'>, hearing: Hearing) {
  const words = new Map<string, string>()
  live.liveFor = async tenantId => { const r = (await db.tenant(tenantId, q => q('select live_text, vocabulary from tenants')))[0]; words.set(tenantId, r?.vocabulary ?? ''); return !!r?.live_text }
  live.onPhrase = (callId, p, tenantId) => hearing.add(callId, p, words.get(tenantId ?? '') ?? '')
  live.on('busy', (_t: string, callId: string) => hearing.noRoom(callId))
  const hints = new Hints(db, calls)
  live.on('ended', (callId: string) => { hearing.forget(callId); hints.forget(callId) })
  // Every line, once cleaned, goes to the people on the call; the customer's are also checked against the hint cards.
  hearing.on('line', (l: LiveLine) => { calls.emit('live', l.callId, 'live', l); void hints.heard(l).catch(e => console.error('hints:', e.message)) })
  hearing.on('paused', (s: { callId: string; reason: PauseReason }) => calls.emit('live', s.callId, 'live-paused', s))
  hearing.on('resumed', (s: { callId: string }) => calls.emit('live', s.callId, 'live-resumed', s))
  return { hints }
}
