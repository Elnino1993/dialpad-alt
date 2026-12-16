import type { FastifyInstance } from 'fastify'
import { sees, type Person } from './crm.ts'
import type { Db, Query, Row } from './db.ts'

/** The figures of the team report for whole days in the company's time zone. ids: the people to count, null for everyone. */
export async function teamFigures(q: Query, tz: string, from: string, to: string, ids: string[] | null): Promise<{ people: Row[]; days: Row[] }> {
  const p = [from, to, tz, ids], when = 'k.started_at >= $1::date::timestamp at time zone $3 and k.started_at < ($2::date + 1)::timestamp at time zone $3'
  // A call that was handed on counts for each person with their own part, as it is stored.
  const people = await q(`select u.id, u.name, count(k.*) filter (where k.direction = 'in' and k.status = 'answered')::int "answered", count(k.*) filter (where k.direction = 'out')::int "placed", count(k.*) filter (where k.direction = 'out' and k.status = 'answered')::int "reached",
      coalesce(sum(extract(epoch from least(k.ended_at - k.answered_at, interval '4 hours'))) filter (where k.status = 'answered'), 0)::float "talkSecs", count(k.*) filter (where k.outcome = 'Booked')::int "booked",
      round(avg(k.rating), 1)::float "rating", count(k.rating)::int "rated", round(avg(i.score))::int "score", count(w.*)::int "reviews",
      (select count(*)::int from calls m where m.direct_user_id = u.id and m.status in ('missed','voicemail','abandoned') and ${when.replaceAll('k.', 'm.')}) "missed"
    from users u left join calls k on k.user_id = u.id and k.ended_at is not null and ${when} left join insights i on i.call_id = k.id and i.status = 'done' left join reviews w on w.call_id = k.id
    where u.active and ($4::uuid[] is null or u.id = any($4)) group by u.id order by u.name`, p)
  const days = await q(`select to_char(k.started_at at time zone $3, 'YYYY-MM-DD') "day", count(*) filter (where k.direction = 'in' and k.status = 'answered')::int "answered", count(*) filter (where k.direction = 'out')::int "placed",
      coalesce(sum(extract(epoch from least(k.ended_at - k.answered_at, interval '4 hours'))) filter (where k.status = 'answered'), 0)::float "talkSecs"
    from calls k where k.ended_at is not null and k.user_id is not null and ${when} and ($4::uuid[] is null or k.user_id = any($4)) group by 1 order by 1`, p)
  return { people, days }
}

/**
 * How each person did over a period. Everyone gets the people they may see: an agent only themselves,
 * a supervisor of some departments those people, everyone else the whole company.
 */
export function reportRoutes(app: FastifyInstance, db: Db) {
  const date = { type: 'string', pattern: '^20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$' }, real = (d: string) => new Date(d + 'T00:00Z').toISOString().slice(0, 10) === d
  app.get<{ Querystring: { from: string; to: string; mine?: string } }>('/api/report', { schema: { querystring: { type: 'object', required: ['from', 'to'], properties: { from: date, to: date, mine: { enum: ['1'] } } } } }, async (req, reply) => {
    const u = req.user as Person, { from, to } = req.query, span = (Date.parse(to) - Date.parse(from)) / 864e5
    if (!real(from) || !real(to) || span < 0 || span > 366) return reply.code(400).send({ code: 'request', message: 'Choose a period of up to one year.' })
    return db.tenant(u.tenantId, async q => {
      const tz = (await q('select tz from tenants'))[0].tz
      return { tz, ...(await teamFigures(q, tz, from, to, req.query.mine ? [u.id] : sees(u))) }
    })
  })
}
