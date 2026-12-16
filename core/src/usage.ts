import type { FastifyInstance } from 'fastify'
import type { Db, Query } from './db.ts'
import { MINUTES_SQL } from './billing/minutes.ts'

/** Calls, minutes and estimated cost grouped by key. range: the two bounds, lo and hi: the SQL for them using $1, $2 and the time zone $3. */
export const usageBy = (q: Query, range: unknown[], tz: string, lo: string, hi: string, key: string, join = '') => q(`select ${key} "key", count(*) filter (where k.direction = 'in')::int "in", count(*) filter (where k.direction = 'out')::int "out",
  coalesce(sum(m) filter (where k.direction = 'in'), 0)::int "inMinutes", coalesce(sum(m) filter (where k.direction = 'out'), 0)::int "outMinutes", coalesce(sum(k.cost_estimate), 0)::float cost, coalesce(sum(i.cost), 0)::float + coalesce(sum(sg.cost), 0)::float ai
  from calls k left join insights i on i.call_id = k.id ${join} cross join lateral (select ${MINUTES_SQL} m) x cross join lateral (select sum(a.cost) cost from ai_spend a where a.call_id = k.id) sg
  where k.ended_at is not null and k.started_at >= ${lo} and k.started_at < ${hi} and $3::text is not null group by 1`, [...range, tz])

/** What calls cost, by day, person, department and number. No call is longer than four hours with waiting; a longer one was cut off by a failure and closed later. The carrier's invoice is what counts; this is our estimate from minutes. */
export function usageRoutes(app: FastifyInstance, db: Db) {
  const date = { type: 'string', pattern: '^20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$' }, real = (d: string) => new Date(d + 'T00:00Z').toISOString().slice(0, 10) === d
  app.get<{ Querystring: { from?: string; to?: string; period?: string } }>('/api/admin/usage', { schema: { querystring: { type: 'object', properties: { from: date, to: date, period: { enum: ['billing'] } } } } }, async (req, reply) => {
    if (req.user?.role !== 'admin') return reply.code(403).send({ code: 'role', message: 'Only admins can see this.' })
    const { from, to, period } = req.query, span = from && to ? (Date.parse(to) - Date.parse(from)) / 864e5 : NaN
    if (period !== 'billing' && (!from || !to || !real(from) || !real(to) || span < 0 || span > 366)) return reply.code(400).send({ code: 'request', message: 'Choose a period of up to one year.' })
    return db.tenant(req.user.tenantId, async q => {
      const t = (await q('select tz, period_start, period_end from tenants'))[0], tz = t.tz
      if (period === 'billing' && !(t.period_start && t.period_end)) return reply.code(400).send({ code: 'no-plan', message: 'No plan yet.' })
      const range = period === 'billing' ? [t.period_start, t.period_end] : [from, to], lo = period === 'billing' ? '$1' : '$1::date::timestamp at time zone $3', hi = period === 'billing' ? '$2' : '($2::date + 1)::timestamp at time zone $3'
      const by = (key: string, join = '') => usageBy(q, range, tz, lo, hi, key, join)
      return { tz, ...(period === 'billing' && { period: { start: t.period_start, end: t.period_end } }), days: await by("to_char(k.started_at at time zone $3, 'YYYY-MM-DD')"), people: await by('u.name', 'left join users u on u.id = k.user_id'), departments: await by('d.name', 'left join departments d on d.id = k.department_id'), numbers: await by('k.line') }
    })
  })
}
