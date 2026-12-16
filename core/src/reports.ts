import type { FastifyInstance } from 'fastify'
import type { Db, Query } from './db.ts'
import type { Mailer } from './mail.ts'
import { PRODUCT } from './notices.ts'
import { teamFigures } from './report.ts'
import { usageBy } from './usage.ts'

const MAX = 10, uuid = { type: 'string', format: 'uuid' }
const day = (d: string, n = 0) => { const x = new Date(d + 'T00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10) }
/** The last whole day, or the last whole week from Monday to Sunday, by the company's own calendar. today: its date now. */
export const periodOf = (every: string, today: string): [string, string] => {
  if (every === 'day') return [day(today, -1), day(today, -1)]
  const monday = day(today, 1 - (new Date(today + 'T00:00Z').getUTCDay() || 7)); return [day(monday, -7), day(monday, -1)]
}
const label = (d: string) => new Date(d + 'T12:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
const when = ([from, to]: [string, string]) => from === to ? label(from) : `${label(from)} to ${label(to)}`
const table = (head: string[], rows: string[][]) => { const w = head.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length))); return [head, ...rows].map(r => r.map((c, i) => i ? c.padStart(w[i]) : c.padEnd(w[i])).join('  ')).join('\n') }
/** Who may receive a report: those who may see it on screen. */
const MAY: Record<string, string> = { team: "(role = 'admin' or (role = 'supervisor' and not team_only))", usage: "role = 'admin'" }
const mins = (secs: number) => Math.round(secs / 60).toLocaleString('en-US')

/** The figures as a plain-text table. Cost is our estimate from minutes; the carrier's invoice is what counts. */
async function figures(q: Query, kind: string, tz: string, [from, to]: [string, string]): Promise<string> {
  if (kind === 'team') {
    const { people } = await teamFigures(q, tz, from, to, null)
    return table(['Person', 'Answered', 'Placed', 'Reached', 'Talk min', 'Booked', 'Missed'], people.map(p => [p.name, p.answered, p.placed, p.reached, mins(p.talkSecs), p.booked, p.missed].map(String)))
  }
  const r = (await usageBy(q, [from, to], tz, '$1::date::timestamp at time zone $3', '($2::date + 1)::timestamp at time zone $3', "'all'"))[0] ?? { in: 0, out: 0, inMinutes: 0, outMinutes: 0, cost: 0, ai: 0 }
  return table(['', 'Calls', 'Minutes'], [['Incoming', r.in, r.inMinutes.toLocaleString('en-US')], ['Outgoing', r.out, r.outMinutes.toLocaleString('en-US')]].map(x => x.map(String))) + `\n\nEstimated cost: $${(r.cost + r.ai).toFixed(2)}`
}

export function reportMail(mail: Mailer, origin: string, to: { email: string; name: string }, s: { kind: string; every: string; company: string }, period: [string, string], text: string): Promise<void> {
  const team = s.kind === 'team', name = team ? 'team report' : 'usage report', link = team ? `${origin}/app.html#/report` : `${origin}/app.html#/admin/usage`, rhythm = s.every === 'day' ? 'daily' : 'weekly'
  return mail.send(to.email, `${PRODUCT} ${rhythm} ${name}: ${s.company}`, `Hi ${to.name},\n\nThis is the ${name} of ${s.company} for ${when(period)}.\n\n${text}\n\nSee it in ${PRODUCT}:\n${link}\n\nYou get this mail because an admin of ${s.company} set up a ${rhythm} ${name} for you. An admin can change or stop it under Admin, then Reports by mail.`)
}

/**
 * Sends every report that is due at this moment. Each schedule is claimed in one statement that also marks its day,
 * so a second run, or a second service, sends nothing more. A mail that fails is logged and not sent again.
 */
export async function sendReports(db: Db, mail: Mailer, origin: string, now = new Date()): Promise<number> {
  let sent = 0
  for (const s of await db.system('select * from report_schedules_claim($1)', [now])) {
    try {
      const period = periodOf(s.every, s.local_date as string)
      const { text, to } = await db.tenant(s.tenant_id, async q => ({ text: await figures(q, s.kind, s.tz, period), to: await q(`select email, name from users where active and id = any($1) and ${MAY[s.kind]} order by name`, [s.recipients]) }))
      for (const u of to) await reportMail(mail, origin, u as { email: string; name: string }, { kind: s.kind, every: s.every, company: s.company }, period, text).then(() => { sent++ }, e => console.error('report mail:', e.message))
    } catch (e) { console.error('report:', (e as Error).message) }
  }
  return sent
}

/** Admins choose what is mailed to whom and when. Recipients are people of this company who are still active. */
export function reportScheduleRoutes(app: FastifyInstance, db: Db) {
  const admin = (req: { user?: { role: string } }) => req.user?.role === 'admin'
  app.get('/api/admin/report-schedules', async (req, reply) => {
    if (!admin(req)) return reply.code(403).send({ code: 'role', message: 'Only admins can see this.' })
    return db.tenant(req.user!.tenantId, async q => ({ schedules: await q('select id, kind, every, weekday, hour, recipients from report_schedules order by created_at'), limit: MAX }))
  })
  app.post<{ Body: { kind: string; every: string; weekday?: number; hour: number; recipients: string[] } }>('/api/admin/report-schedules', { schema: { body: { type: 'object', additionalProperties: false, required: ['kind', 'every', 'hour', 'recipients'],
    properties: { kind: { enum: ['team', 'usage'] }, every: { enum: ['day', 'week'] }, weekday: { type: 'integer', minimum: 1, maximum: 7 }, hour: { type: 'integer', minimum: 0, maximum: 23 }, recipients: { type: 'array', minItems: 1, maxItems: 50, uniqueItems: true, items: uuid } } } } }, async (req, reply) => {
    if (!admin(req)) return reply.code(403).send({ code: 'role', message: 'Only admins can change this.' })
    const u = req.user!, b = req.body
    if ((b.every === 'week') !== (b.weekday !== undefined)) return reply.code(400).send({ code: 'request', message: b.every === 'week' ? 'Choose the weekday.' : 'A daily report has no weekday.' })
    return db.tenant(u.tenantId, async q => {
      await q('select pg_advisory_xact_lock(hashtext($1))', ['reports:' + u.tenantId])
      if ((await q('select count(*)::int n from report_schedules'))[0].n >= MAX) return reply.code(409).send({ code: 'limit', message: `You can have up to ${MAX} reports.` })
      if ((await q('select count(*)::int n from users where active and id = any($1)', [b.recipients]))[0].n !== b.recipients.length) return reply.code(400).send({ code: 'request', message: 'Choose people who work here.' })
      if ((await q(`select count(*)::int n from users where active and id = any($1) and ${MAY[b.kind]}`, [b.recipients]))[0].n !== b.recipients.length) return reply.code(400).send({ code: 'request', message: b.kind === 'usage' ? 'Only admins can get the usage report.' : 'Only admins and supervisors of the whole team can get the team report.' })
      const r = (await q('insert into report_schedules (tenant_id, kind, every, weekday, hour, recipients, created_by) values ($1,$2,$3,$4,$5,$6,$7) returning id, kind, every, weekday, hour, recipients', [u.tenantId, b.kind, b.every, b.weekday ?? null, b.hour, b.recipients, u.id]))[0]
      await q("insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,'report_added',$3)", [u.tenantId, u.id, JSON.stringify(b)]); return r
    })
  })
  app.delete<{ Params: { id: string } }>('/api/admin/report-schedules/:id', { schema: { params: { type: 'object', properties: { id: uuid } } } }, async (req, reply) => {
    if (!admin(req)) return reply.code(403).send({ code: 'role', message: 'Only admins can change this.' })
    const u = req.user!
    return db.tenant(u.tenantId, async q => {
      if (!(await q('delete from report_schedules where id = $1 returning id', [req.params.id])).length) return reply.code(404).send({ code: 'gone', message: 'Report not found.' })
      await q("insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,'report_deleted',$3)", [u.tenantId, u.id, JSON.stringify({ id: req.params.id })]); return { ok: true }
    })
  })
}
