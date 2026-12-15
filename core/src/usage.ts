import type { FastifyInstance } from 'fastify'
import type { Db } from './db.ts'

/** What calls cost, by day, person, department and number. No call is longer than four hours with waiting; a longer one was cut off by a failure and closed later. The carrier's invoice is what counts; this is our estimate from minutes. */
export function usageRoutes(app: FastifyInstance, db: Db) {
  const date = { type: 'string', pattern: '^20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$' }, real = (d: string) => new Date(d + 'T00:00Z').toISOString().slice(0, 10) === d
  app.get<{ Querystring: { from: string; to: string } }>('/api/admin/usage', { schema: { querystring: { type: 'object', required: ['from', 'to'], properties: { from: date, to: date } } } }, async (req, reply) => {
    if (req.user?.role !== 'admin') return reply.code(403).send({ code: 'role', message: 'Only admins can see this.' })
    const { from, to } = req.query, span = (Date.parse(to) - Date.parse(from)) / 864e5; if (!real(from) || !real(to) || span < 0 || span > 366) return reply.code(400).send({ code: 'request', message: 'Choose a period of up to one year.' })
    return db.tenant(req.user.tenantId, async q => {
      const tz = (await q('select tz from tenants'))[0].tz
      const by = (key: string, join = '') => q(`select ${key} "key", count(*) filter (where k.direction = 'in')::int "in", count(*) filter (where k.direction = 'out')::int "out",
        coalesce(sum(m) filter (where k.direction = 'in'), 0)::int "inMinutes", coalesce(sum(m) filter (where k.direction = 'out'), 0)::int "outMinutes", coalesce(sum(k.cost_estimate), 0)::float cost, coalesce(sum(i.cost), 0)::float ai
        from calls k left join insights i on i.call_id = k.id ${join} cross join lateral (select least(240, ceil(extract(epoch from k.ended_at - case k.direction when 'in' then k.started_at else k.answered_at end) / 60)) m) x
        where k.ended_at is not null and k.started_at >= $1::date::timestamp at time zone $3 and k.started_at < ($2::date + 1)::timestamp at time zone $3 group by 1`, [from, to, tz])
      return { tz, days: await by("to_char(k.started_at at time zone $3, 'YYYY-MM-DD')"), people: await by('u.name', 'left join users u on u.id = k.user_id'), departments: await by('d.name', 'left join departments d on d.id = k.department_id'), numbers: await by('k.line') }
    })
  })
}
