import { randomUUID } from 'node:crypto'
import { access, mkdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { Person } from './crm.ts'
import type { Db, Query } from './db.ts'
import { DEFAULT_TEXT, type Speak } from './voice.ts'

const RATE = 8000, MAX_SECONDS = 55, SOUND = /^sound:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/
const soundId = (text: string) => SOUND.exec(text.trim())?.[1]
/** The browser sends one exact format. Nothing else is parsed here, so a damaged or hostile file has nothing to attack. Returns the samples. */
export function readWav(b: Buffer): Buffer | null {
  if (b.length < 44 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 16) !== 'WAVEfmt ' || b.readUInt32LE(16) !== 16 || b.readUInt16LE(20) !== 1 || b.readUInt16LE(22) !== 1 || b.readUInt32LE(24) !== RATE || b.readUInt16LE(34) !== 16 || b.toString('latin1', 36, 40) !== 'data') return null
  const n = b.readUInt32LE(40); return n === b.length - 44 && n % 2 === 0 ? b.subarray(44) : null
}
export function wav(pcm: Buffer): Buffer {
  const h = Buffer.alloc(44); h.write('RIFF'); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([h, pcm])
}
/** Plays recordings as well as texts. The file is made from the database when it is first needed, for example after a move to a new server. */
export function withSounds(db: Db, dir: string, speak: Speak): Speak {
  return async (text, plain) => {
    const id = soundId(text); if (!id) return speak(text)
    const file = path.posix.join(dir, `sound-${id}.wav`)
    try {
      try { await access(file); return file } catch { /* not there yet */ }
      const pcm = (await db.system('select sound_get($1) pcm', [id]))[0]?.pcm; if (!pcm) throw new Error('sound is missing: ' + id)
      await mkdir(dir, { recursive: true }); const tmp = `${file}.${randomUUID()}`; await writeFile(tmp, wav(Buffer.from(pcm))); await rename(tmp, file); return file
    } catch (e) { console.error('sound:', (e as Error).message); return speak(plain ? DEFAULT_TEXT.greetingPlain : DEFAULT_TEXT.greeting) } // a caller must never be left in silence; the standard text carries the recording notice only when the call is recorded
  }
}
/** A text that points to a recording must point to one of this company. Returns what is wrong. */
export async function soundProblem(q: Query, text: string | undefined | null, needsNotice = false): Promise<string | null> {
  if (!text?.trim().startsWith('sound:')) return null
  const id = soundId(text), s = id && (await q('select says_recorded from sounds where id = $1', [id]))[0]
  return !s ? 'This recording no longer exists. Choose another one.' : needsNotice && !s.says_recorded ? 'A greeting must tell callers about the recording. Choose one that does.' : null
}

export function soundRoutes(app: FastifyInstance, db: Db) {
  const me = (r: { user?: Person }) => r.user!
  app.get('/api/sounds', async req => db.tenant(me(req).tenantId, q => q('select s.id, s.name, s.seconds, s.says_recorded "saysRecorded", s.created_by "by", s.created_at at from sounds s order by s.name')))
  app.register(async part => {
    part.addContentTypeParser('audio/wav', { parseAs: 'buffer', bodyLimit: 950_000 }, (_r, b, done) => done(null, b))
    part.post<{ Querystring: { name: string; saysRecorded?: string }; Body: Buffer }>('/api/sounds', { bodyLimit: 950_000, schema: { querystring: { type: 'object', required: ['name'], properties: { name: { type: 'string', minLength: 1, maxLength: 80 }, saysRecorded: { enum: ['yes', 'no'] } } } } }, async (req, reply) => {
      const u = me(req), pcm = Buffer.isBuffer(req.body) ? readWav(req.body) : null, seconds = pcm ? pcm.length / 2 / RATE : 0
      if (!pcm) return reply.code(400).send({ code: 'request', message: 'This sound could not be read.' }); if (seconds < .5 || seconds > MAX_SECONDS) return reply.code(400).send({ code: 'request', message: `The recording must be between half a second and ${MAX_SECONDS} seconds long.` })
      const r = await db.tenant(u.tenantId, async q => {
        if ((await q('select count(*)::int n from sounds'))[0].n >= 100) return null
        const x = (await q('insert into sounds (tenant_id, name, seconds, says_recorded, pcm, created_by) values ($1,$2,$3,$4,$5,$6) returning id', [u.tenantId, req.query.name.trim(), seconds, req.query.saysRecorded === 'yes', pcm, u.id]))[0]
        await q("insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,'sound_added',$3)", [u.tenantId, u.id, JSON.stringify({ name: req.query.name, notice: req.query.saysRecorded === 'yes' })]); return x
      })
      return r ?? reply.code(409).send({ code: 'request', message: 'A company can keep 100 recordings. Delete some first.' })
    })
  })
  app.delete<{ Params: { id: string } }>('/api/sounds/:id', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } }, async (req, reply) => {
    const u = me(req), key = 'sound:' + req.params.id
    const r = await db.tenant(u.tenantId, async q => {
      const s = (await q('select name, created_by from sounds where id = $1', [req.params.id]))[0]; if (!s) return [404, 'Recording not found.'] as const; if (u.role !== 'admin' && s.created_by !== u.id) return [403, 'Only an admin can delete recordings made by others.'] as const
      const used = (await q(`select name from departments where $1 in (greeting, closed_text, menu_text, wait_text) union all select name from users where line_greeting = $1 and active union all select 'the voicemail message' from tenants where drop_text = $1 union all select 'the question after a call' from tenants where survey_text = $1 limit 1`, [key]))[0]; if (used) return [409, `It is still used by ${used.name}.`] as const
      await q('delete from sounds where id = $1', [req.params.id]); await q("insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,'sound_deleted',$3)", [u.tenantId, u.id, JSON.stringify({ name: s.name })]); return null
    })
    return r ? reply.code(r[0]).send({ code: 'request', message: r[1] }) : { ok: true }
  })
}
