import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import type { FastifyInstance } from 'fastify'
import type { Db } from './db.ts'
import type { Esl, Headers } from './esl.ts'
import { operatorIs } from './owner.ts'
import { normalize } from './rules.ts'

/** Never 'browser': messages there carry the sign-in of people's app sessions. */
export const PROFILES = ['carrier', 'phones'] as const
export const CAPTURE = { maxMinutes: 60, maxNumbers: 3, maxBytes: 200_000, keepDays: 14 }
export const FS_LOG = '/var/log/freeswitch/freeswitch.log'
export interface ClosedLeg { tenantId: string; callId: string }

const HEAD = /^(recv|send) \d+ bytes (from|to) /, DASHES = /^\s*-{20,}\s*$/, CALL_ID = /^\s*(call-id|i)\s*:\s*(.*?)\s*$/i, PACKED = /\.(gz|bz2|xz|zst|lz4|z|zip)$/i
const AUTH = /^\s*(proxy-)?authorization\s*:/i, DIGEST = /\b(nonce|response|cnonce|opaque)=("[^"]*"|[^,\s]*)/gi, CRYPTO = /^(\s*a=crypto:.*?inline:)[^\s|]+/i, KEY_MGMT = /^(\s*a=key-mgmt:\s*\S+\s+)\S+/i
/** Passwords never leave a call's text: the digest answer and its nonces, and the SRTP keys. The user name and realm stay, they help to find the fault. */
export const mask = (line: string) => AUTH.test(line) ? line.replace(DIGEST, '$1="***"') : line.replace(CRYPTO, '$1***').replace(KEY_MGMT, '$1***')
/** Where the log stood: its file, by inode, so it is found again after FreeSWITCH rolls it over, and its size then. */
export interface Mark { ino: string; size: number }
export const markOf = (log: string): Promise<Mark> => stat(log, { bigint: true }).then(s => ({ ino: String(s.ino), size: Number(s.size) }), () => ({ ino: '', size: 0 }))
/** The log since a mark: the file that had that inode from that point, then every newer file whole, the current log last. Without the file, every file written since `after`. Compressed files are skipped. */
export async function since(log: string, m: Mark, after = 0): Promise<{ file: string; from: number }[]> {
  const dir = path.dirname(log), base = path.basename(log), rank = (n: string) => n === base ? Infinity : -(Number(n.slice(base.length + 1)) || 0)
  const files = (await Promise.all((await readdir(dir).catch(() => [] as string[])).filter(n => n === base || (n.startsWith(base + '.') && !PACKED.test(n))).map(async n => ({ n, s: await stat(path.join(dir, n), { bigint: true }).catch(() => null) }))))
    .filter(f => f.s).sort((a, b) => Number(a.s!.mtimeMs - b.s!.mtimeMs) || rank(a.n) - rank(b.n))
  const at = m.ino ? files.findIndex(f => String(f.s!.ino) === m.ino) : -1
  return (at >= 0 ? files.slice(at) : files.filter(f => Number(f.s!.mtimeMs) >= after)).map((f, i) => ({ file: path.join(dir, f.n), from: i === 0 && at >= 0 && Number(f.s!.size) >= m.size ? m.size : 0 }))
}
/** The messages of one SIP call, as `sofia profile <p> siptrace on` writes them to the FreeSWITCH log: a "recv/send N bytes" line and the message between two dashed lines. Whole messages only, masked, up to max bytes. */
export async function sipMessages(parts: { file: string; from: number }[], callId: string, max = CAPTURE.maxBytes): Promise<{ text: string; cut: boolean }> {
  let block: string[] | null = null, dashes = 0, mine = false, size = 0, cut = false
  const out: string[] = [], close = () => {
    if (block && mine) { const b = block.join('\n') + '\n', n = Buffer.byteLength(b); if (size + n > max) cut = true; else { out.push(b); size += n } }
    block = null; dashes = 0; mine = false
  }
  for (const p of parts) {
    const lines = createInterface({ input: createReadStream(p.file, { start: p.from, encoding: 'utf8' }), crlfDelay: Infinity })
    try {
      for await (const line of lines) {
        if (cut) break
        if (HEAD.test(line)) { close(); block = [line]; continue }
        if (!block) continue
        block.push(mask(line))
        if (DASHES.test(line)) { if (++dashes === 2) close(); continue }
        const m = CALL_ID.exec(line); if (m && m[2] === callId) mine = true
      }
    } catch { /* a file rolled away while reading */ } finally { lines.close() }
    if (cut) break
  }
  close()
  return { text: out.join(''), cut }
}

type Live = { id: string; e164: string; profile: string; started_at: number; until: number; log_from: number; log_ino: string | null }
/** SIP capture for the operator: tracing on a profile while a capture runs, off as soon as none is left, and each finished call with a captured number keeps its own messages. */
export class Capture {
  private db: Db; private esl: Esl; private log: string; private delay: number
  private live: Live[] = []
  /** What FreeSWITCH was last told, per profile. Commands go only when this changes, so a trace someone set by hand is left alone. */
  private state = new Map<string, { on: boolean; until: number }>(); private fresh = true; private queue = Promise.resolve()
  /** Where the log stood each minute while a capture ran, so a call is read from shortly before it began, not from the capture start. */
  private marks: (Mark & { at: number })[] = []
  constructor(db: Db, esl: Esl, cfg: { log?: string; delay?: number } = {}) {
    this.db = db; this.esl = esl; this.log = cfg.log ?? FS_LOG; this.delay = cfg.delay ?? 3000
    // After a restart of either side, tracing must match the captures that still run, so one left on goes off.
    esl.on('up', () => { this.fresh = true; void this.tidy() })
  }
  /** Every minute and at start. Errors are logged; the next run tries again. */
  run() { void this.tidy(); return setInterval(() => void this.tidy(), 60_000).unref() }
  tidy() { return this.queue = this.queue.then(() => this.sync()) }
  private async sync() {
    if (!this.esl.ready) return // the 'up' of the event socket runs it
    try {
      await this.db.system('select sip_capture_expire()') // the journal shows the end of a capture that ran out of time
      this.live = (await this.db.system('select * from sip_captures_live()')).map(r => ({ ...r, started_at: Date.parse(r.started_at), until: Date.parse(r.until), log_from: Number(r.log_from) })) as Live[]
      if (this.live.length) { this.marks.push({ ...await markOf(this.log), at: Date.now() }); this.marks.splice(0, this.marks.length - 120) }
      const force = this.fresh, was = [...this.state.values()].some(s => s.on), api = (cmd: string) => this.esl.api(cmd); this.fresh = false
      try {
        for (const p of PROFILES) {
          const runs = this.live.filter(c => c.profile === p), on = runs.length > 0, until = Math.max(0, ...runs.map(c => c.until)), s = this.state.get(p)
          if (!force && s?.on === on && s.until === until) continue
          if (on) {
            await api('sofia tracelevel notice') // the log file keeps notices and above, so the trace must be written as one
            await api(`sofia profile ${p} siptrace on`); await api(`sched_del sip_capture_${p}`)
            // FreeSWITCH ends it by itself too, in case this service is down by then.
            await api(`sched_api +${Math.max(1, Math.ceil((until - Date.now()) / 1000))} sip_capture_${p} sofia profile ${p} siptrace off`)
          } else { await api(`sofia profile ${p} siptrace off`); await api(`sched_del sip_capture_${p}`) }
          this.state.set(p, { on, until })
        }
        if (!this.live.length && (force || was)) await api('sofia tracelevel debug')
      } catch (e) { this.fresh = true; throw e }
    } catch (e) { console.error('SIP capture:', (e as Error).message) }
  }
  async start(by: string, e164: string, profile: string, minutes: number) {
    const m = await markOf(this.log)
    const id = (await this.db.system('select sip_capture_start($1,$2,$3,$4,$5,$6) id', [by, e164, profile, minutes, m.size, m.ino || null]))[0].id as string
    await this.tidy(); return id
  }
  async stop(by: string, id: string) { const ok = (await this.db.system('select sip_capture_stop($1,$2) ok', [by, id]))[0].ok as boolean; await this.tidy(); return ok }
  /** A leg of a call closed. Its messages are kept when a running capture traced its profile and the call has the captured number. */
  async closed(leg: ClosedLeg, e: Headers) {
    const sipId = e['variable_sip_call_id'], profile = e['variable_sofia_profile_name'], now = Date.now()
    const runs = this.live.filter(c => c.profile === profile && c.until > now); if (!sipId || !runs.length) return
    try {
      const call = (await this.db.tenant(leg.tenantId, q => q('select customer, line, started_at from calls where id = $1', [leg.callId])))[0]
      const c = call && runs.find(x => x.e164 === call.customer || x.e164 === call.line); if (!c) return
      if (this.delay) await new Promise(r => setTimeout(r, this.delay)) // the log file is written a moment later
      // From the last mark well before this leg began; the leg's own start, or the call's when FreeSWITCH does not say.
      const began = Number(e['Caller-Channel-Created-Time']) / 1000 || new Date(call.started_at).getTime()
      const m = this.marks.findLast(x => x.at >= c.started_at && x.at <= began - 2000) ?? { ino: c.log_ino ?? '', size: c.log_from }
      const text = (await sipMessages(await since(this.log, m, c.started_at), sipId)).text.replaceAll('\0', '') // the database takes no NUL in text
      if (text) await this.db.system('select sip_keep($1,$2,$3,$4)', [leg.tenantId, leg.callId, text, CAPTURE.maxBytes])
    } catch (err) { console.error('SIP capture:', (err as Error).message) }
  }
}

const no = (message: string, statusCode = 409) => Object.assign(new Error(message), { statusCode })
/** The operator's desk: start, stop and list captures, and download what a call kept. Companies never reach any of it. */
export function captureRoutes(root: FastifyInstance, db: Db, capture: Capture) {
  root.register(async app => {
    app.addHook('preHandler', operatorIs('owner', 'support'))
    const me = (r: { user?: { id: string } }) => r.user!.id, id = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } }
    app.get('/api/owner/sip', async req => ({
      limits: CAPTURE, profiles: PROFILES,
      active: (await db.system('select * from sip_capture_list($1)', [me(req)])).map(r => ({ id: r.id, e164: r.e164, profile: r.profile, startedAt: r.started_at, until: r.until, by: r.started_by })),
      calls: (await db.system('select * from sip_calls($1)', [me(req)])).map(r => ({ id: r.call_id, at: r.at, customer: r.customer, line: r.line, size: r.size })),
    }))
    app.post<{ Body: { number: string; profile: string; minutes: number } }>('/api/owner/sip', { schema: { body: { type: 'object', additionalProperties: false, required: ['number', 'profile', 'minutes'], properties: { number: { type: 'string', minLength: 1, maxLength: 30 }, profile: { enum: [...PROFILES] }, minutes: { type: 'integer', minimum: 1, maximum: CAPTURE.maxMinutes } } } } }, async req => {
      const n = normalize(req.body.number); if (!n) throw no('Enter a 10-digit US number.', 400)
      const id = await capture.start(me(req), n, req.body.profile, req.body.minutes).catch((e: { code?: string }) => {
        if (e.code === '23505') throw no('This number is already captured on that profile.'); if (e.code === '54000') throw no(`At most ${CAPTURE.maxNumbers} numbers at once. Stop one first.`); throw e
      })
      return { id }
    })
    app.delete<{ Params: { id: string } }>('/api/owner/sip/:id', { schema: { params: id } }, async req => { if (!await capture.stop(me(req), req.params.id)) throw no('This capture has already ended.', 404); return { ok: true } })
    app.get<{ Params: { id: string } }>('/api/owner/sip/calls/:id', { schema: { params: id } }, async (req, reply) => {
      const text = (await db.system('select sip_text($1,$2) t', [me(req), req.params.id]))[0].t as string | null; if (text === null) throw no('Nothing was captured for this call.', 404)
      return reply.type('text/plain; charset=utf-8').header('content-disposition', `attachment; filename="sip-${req.params.id}.txt"`).send(text)
    })
  })
}
