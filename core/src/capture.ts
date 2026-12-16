import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import type { FastifyInstance } from 'fastify'
import type { Db } from './db.ts'
import type { Esl, Headers } from './esl.ts'
import { operatorOnly } from './owner.ts'
import { normalize } from './rules.ts'

/** Never 'browser': messages there carry the sign-in of people's app sessions. */
export const PROFILES = ['carrier', 'phones'] as const
export const CAPTURE = { maxMinutes: 60, maxNumbers: 3, maxBytes: 200_000, keepDays: 14 }
export const FS_LOG = '/var/log/freeswitch/freeswitch.log'
export interface ClosedLeg { tenantId: string; callId: string }

const HEAD = /^(recv|send) \d+ bytes (from|to) /, DASHES = /^\s*-{20,}\s*$/, CALL_ID = /^\s*(call-id|i)\s*:\s*(.*?)\s*$/i
/** The messages of one SIP call, as `sofia profile <p> siptrace on` writes them to the FreeSWITCH log: a "recv/send N bytes" line and the message between two dashed lines. Whole messages only, up to max bytes. */
export async function sipMessages(file: string, from: number, callId: string, max = CAPTURE.maxBytes): Promise<{ text: string; cut: boolean }> {
  const lines = createInterface({ input: createReadStream(file, { start: from, encoding: 'utf8' }), crlfDelay: Infinity })
  let block: string[] | null = null, dashes = 0, mine = false, size = 0, cut = false
  const out: string[] = [], close = () => {
    if (block && mine) { const b = block.join('\n') + '\n', n = Buffer.byteLength(b); if (size + n > max) cut = true; else { out.push(b); size += n } }
    block = null; dashes = 0; mine = false
  }
  for await (const line of lines) {
    if (cut) break
    if (HEAD.test(line)) { close(); block = [line]; continue }
    if (!block) continue
    block.push(line)
    if (DASHES.test(line)) { if (++dashes === 2) close(); continue }
    const m = CALL_ID.exec(line); if (m && m[2] === callId) mine = true
  }
  close(); lines.close()
  return { text: out.join(''), cut }
}

/** SIP capture for the operator: tracing on a profile while a capture runs, off as soon as none is left, and each finished call with a captured number keeps its own messages. */
export class Capture {
  private db: Db; private esl: Esl; private log: string; private delay: number
  private live: { id: string; e164: string; profile: string; until: number; log_from: number }[] = []
  constructor(db: Db, esl: Esl, cfg: { log?: string; delay?: number } = {}) {
    this.db = db; this.esl = esl; this.log = cfg.log ?? FS_LOG; this.delay = cfg.delay ?? 3000
    // After a restart of either side, tracing must match the captures that still run, so one left on goes off.
    esl.on('up', () => void this.tidy())
  }
  /** Every minute and at start. Errors are logged; the next run tries again. */
  run() { void this.tidy(); return setInterval(() => void this.tidy(), 60_000).unref() }
  async tidy() {
    if (!this.esl.ready) return // the 'up' of the event socket runs it
    try {
      this.live = (await this.db.system('select * from sip_captures_live()')).map(r => ({ ...r, until: Date.parse(r.until), log_from: Number(r.log_from) })) as typeof this.live
      for (const p of PROFILES) {
        const on = this.live.some(c => c.profile === p)
        if (on) await this.esl.api('sofia tracelevel notice') // the log file keeps notices and above, so the trace must be written as one
        await this.esl.api(`sofia profile ${p} siptrace ${on ? 'on' : 'off'}`)
      }
    } catch (e) { console.error('SIP capture:', (e as Error).message) }
  }
  async start(by: string, e164: string, profile: string, minutes: number) {
    const size = await stat(this.log).then(s => s.size, () => 0)
    const id = (await this.db.system('select sip_capture_start($1,$2,$3,$4,$5) id', [by, e164, profile, minutes, size]))[0].id as string
    await this.tidy(); return id
  }
  async stop(by: string, id: string) { const ok = (await this.db.system('select sip_capture_stop($1,$2) ok', [by, id]))[0].ok as boolean; await this.tidy(); return ok }
  /** A leg of a call closed. Its messages are kept when a running capture traced its profile and the call has the captured number. */
  async closed(leg: ClosedLeg, e: Headers) {
    const sipId = e['variable_sip_call_id'], profile = e['variable_sofia_profile_name'], now = Date.now()
    const runs = this.live.filter(c => c.profile === profile && c.until > now); if (!sipId || !runs.length) return
    try {
      const call = (await this.db.tenant(leg.tenantId, q => q('select customer, line from calls where id = $1', [leg.callId])))[0]
      const c = call && runs.find(x => x.e164 === call.customer || x.e164 === call.line); if (!c) return
      if (this.delay) await new Promise(r => setTimeout(r, this.delay)) // the log file is written a moment later
      const size = await stat(this.log).then(s => s.size, () => 0), parts: string[] = []
      // Rolled over since the capture began: the older part is in .1.
      if (size < c.log_from) parts.push((await sipMessages(this.log + '.1', c.log_from, sipId).catch(() => ({ text: '' }))).text)
      parts.push((await sipMessages(this.log, size < c.log_from ? 0 : c.log_from, sipId).catch(() => ({ text: '' }))).text)
      const text = parts.join(''); if (text) await this.db.system('select sip_keep($1,$2,$3,$4)', [leg.tenantId, leg.callId, text, CAPTURE.maxBytes])
    } catch (err) { console.error('SIP capture:', (err as Error).message) }
  }
}

const no = (message: string, statusCode = 409) => Object.assign(new Error(message), { statusCode })
/** The operator's desk: start, stop and list captures, and download what a call kept. Companies never reach any of it. */
export function captureRoutes(root: FastifyInstance, db: Db, capture: Capture) {
  root.register(async app => {
    app.addHook('preHandler', operatorOnly)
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
