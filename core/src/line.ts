import { readFile } from 'node:fs/promises'
import type { FastifyInstance } from 'fastify'
import type { Person } from './crm.ts'
import type { Db } from './db.ts'
import { destination, normalize, type Hours } from './rules.ts'
import { soundProblem } from './sounds.ts'
import { DEFAULT_TEXT, MAX_TEXT, type Speak } from './voice.ts'

interface LineBody { ringOn?: 'auto' | 'app' | 'desk' | 'both'; shift?: Hours; ringSecs?: number; hours?: Hours; greeting?: string; missedTo?: string | null; mobile?: string; mobileMode?: 'off' | 'missed' | 'both'; mailMissed?: boolean }
const time = { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' }
export const hoursSchema = { anyOf: [{ type: 'null' }, { type: 'array', minItems: 7, maxItems: 7, items: { anyOf: [{ type: 'null' }, { type: 'array', minItems: 2, maxItems: 2, items: time }] } }] }
export const hoursProblem = (h?: Hours) => h?.some(x => x && x[0] >= x[1]) ? 'Closing time must be later than opening time.' : h?.every(x => !x) ? 'Choose at least one day, or "Always".' : null

/** Everyone sets up their own line: hours, mobile, voicemail greeting. */
export function lineRoutes(app: FastifyInstance, db: Db, speak: Speak, /** Working hours change who may get calls right now. */ changed: (u: Person, ringOn?: string) => void = () => {}) {
  const me = (r: { user?: Person }) => r.user!
  const read = (u: Person) => db.tenant(u.tenantId, async q => ({ ...(await q(`select line_ring_seconds "ringSecs", line_hours hours, shift_hours shift, ring_on "ringOn", exists (select 1 from devices d where d.user_id = u.id) "hasDesk", line_greeting greeting, line_missed_to "missedTo", coalesce(mobile, '') mobile, mobile_mode "mobileMode", mail_missed "mailMissed", coalesce((select json_agg(e164 order by e164) from numbers n where n.user_id = u.id and n.active), '[]') numbers, coalesce((select o.tz from offices o where o.id = u.office_id), (select tz from tenants)) tz from users u where id = $1`, [u.id]))[0], defaultGreeting: DEFAULT_TEXT.voicemail }))
  // Lets people hear a text exactly as a caller will.
  app.post<{ Body: { text: string } }>('/api/me/voice', { schema: { body: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string', minLength: 1, maxLength: MAX_TEXT } } } } }, async (req, reply) => { const bad = await db.tenant(me(req).tenantId, q => soundProblem(q, req.body.text)); return bad ? reply.code(400).send({ code: 'request', message: bad }) : reply.type('audio/wav').send(await readFile(await speak(req.body.text))) })
  app.get('/api/me/line', async req => read(me(req)))
  app.patch<{ Body: LineBody }>('/api/me/line', { schema: { body: { type: 'object', additionalProperties: false, minProperties: 1, properties: { ringOn: { enum: ['auto', 'app', 'desk', 'both'] }, shift: hoursSchema, ringSecs: { type: 'integer', minimum: 10, maximum: 45 }, hours: hoursSchema, greeting: { type: 'string', maxLength: MAX_TEXT }, missedTo: { anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }] }, mobile: { type: 'string', maxLength: 30 }, mobileMode: { enum: ['off', 'missed', 'both'] }, mailMissed: { type: 'boolean' } } } } }, async (req, reply) => {
    const u = me(req), b = req.body, bad = (message: string) => reply.code(400).send({ code: 'request', message }), h = hoursProblem(b.hours) ?? hoursProblem(b.shift); if (h) return bad(h)
    const mobile = b.mobile?.trim() ? normalize(b.mobile) : null
    if (b.mobile?.trim() && (!mobile || destination(mobile) !== 'ok')) return bad('Enter a 10-digit US mobile number.')
    if (b.greeting?.trim() && !b.greeting.startsWith('sound:')) await speak(b.greeting)
    const problem = await db.tenant(u.tenantId, async q => {
      const sound = await soundProblem(q, b.greeting); if (sound) return sound
      // Forwarding to one of the company's own numbers would send the caller round in circles.
      if (mobile && (await q('select 1 from numbers where e164 = $1', [mobile])).length) return 'This is a company number. Enter your own mobile.'
      if (b.missedTo && !(await q('select 1 from departments where id = $1', [b.missedTo])).length) return 'This department no longer exists.'
      if (b.mobileMode && b.mobileMode !== 'off' && !(mobile || (b.mobile === undefined && (await q('select mobile from users where id = $1', [u.id]))[0].mobile))) return 'Enter your mobile number first.'
      if (b.hours !== undefined) await q('update users set line_hours = $2 where id = $1', [u.id, b.hours ? JSON.stringify(b.hours) : null])
      if (b.ringOn) await q('update users set ring_on = $2 where id = $1', [u.id, b.ringOn])
      if (b.mailMissed !== undefined) await q('update users set mail_missed = $2 where id = $1', [u.id, b.mailMissed])
      if (b.shift !== undefined) await q('update users set shift_hours = $2 where id = $1', [u.id, b.shift ? JSON.stringify(b.shift) : null])
      if (b.missedTo !== undefined) await q('update users set line_missed_to = $2 where id = $1', [u.id, b.missedTo])
      if (b.mobile !== undefined) await q("update users set mobile = $2, mobile_mode = case when $2::text is null then 'off' else mobile_mode end where id = $1", [u.id, mobile])
      await q('update users set line_ring_seconds = coalesce($2, line_ring_seconds), line_greeting = coalesce($3, line_greeting), mobile_mode = coalesce($4, mobile_mode) where id = $1', [u.id, b.ringSecs ?? null, b.greeting?.trim() ?? null, mobile || b.mobile === undefined ? b.mobileMode ?? null : null])
      // Forwarding costs money and moves customer calls to a private phone, so admins can see who set it up.
      if (b.mobile !== undefined || b.mobileMode) await q("insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,'forwarding_changed',$3)", [u.tenantId, u.id, JSON.stringify({ phone: mobile, mode: b.mobileMode })])
      return null
    })
    if (!problem && (b.shift !== undefined || b.ringOn)) changed(u, b.ringOn)
    return problem ? bad(problem) : read(u)
  })
}
