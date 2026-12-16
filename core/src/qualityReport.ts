import type { FastifyInstance } from 'fastify'
import { maySql, sees, type Person } from './crm.ts'
import type { Db } from './db.ts'
import { QUALITY, sound, verdict, type Fault, type Grade } from './quality.ts'

interface Count { judged: number; good: number; noise: number; poor: number; poorShare: number; agent: number; customer: number; both: number }
const empty = (): Count => ({ judged: 0, good: 0, noise: 0, poor: 0, poorShare: 0, agent: 0, customer: 0, both: 0 })
const RANK: Record<string, number> = { good: 0, noise: 1, poor: 2 }

/** How clear the calls of a period were, for the people the viewer may see. Every call is judged by verdict(), the same as on its card. */
export function qualityRoutes(app: FastifyInstance, db: Db, saved: (tenantId: string, callId: string) => void) {
  const date = { type: 'string', pattern: '^20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$' }, real = (d: string) => new Date(d + 'T00:00Z').toISOString().slice(0, 10) === d
  app.get<{ Querystring: { from: string; to: string } }>('/api/quality', { schema: { querystring: { type: 'object', required: ['from', 'to'], properties: { from: date, to: date } } } }, async (req, reply) => {
    const u = req.user as Person, { from, to } = req.query, span = (Date.parse(to) - Date.parse(from)) / 864e5
    if (u.role === 'agent') return reply.code(403).send({ code: 'role', message: 'Connection quality is for supervisors and admins.' })
    if (!real(from) || !real(to) || span < 0 || span > 366) return reply.code(400).send({ code: 'request', message: 'Choose a period of up to one year.' })
    return db.tenant(u.tenantId, async q => {
      const tz = (await q('select tz from tenants'))[0].tz
      const calls = await q(`select c.id, c.line, coalesce(c.user_id, c.direct_user_id) "userId", p.name person, to_char(c.started_at at time zone $3, 'YYYY-MM-DD') "day", extract(epoch from c.started_at)::float * 1000 "at",
          extract(epoch from c.ended_at - c.answered_at)::float secs, (select json_agg(json_build_object('side', s.side, 'mos', s.mos::float, 'loss_pct', s.loss_pct::float)) from call_quality s where s.call_id = c.id) sides
        from calls c left join users p on p.id = coalesce(c.user_id, c.direct_user_id)
        where c.ended_at is not null and c.answered_at is not null and c.started_at >= $1::date::timestamp at time zone $3 and c.started_at < ($2::date + 1)::timestamp at time zone $3 and ${maySql(4)}
          and exists (select 1 from call_quality s where s.call_id = c.id) order by c.started_at`, [from, to, tz, sees(u)])
      const days = new Map<string, Count>(), people = new Map<string, Count & { id: string | null; name: string }>(), lines = new Map<string, Count>(), worst: { id: string; at: number; person: string | null; line: string; grade: Grade; fault: Fault | null; minMos: number | null }[] = []
      const total = empty(), add = (c: Count, g: Grade, f: Fault | null) => { c.judged++; c[g]++; if (f) c[f]++; c.poorShare = Math.round(c.poor / c.judged * 1000) / 10 }
      for (const c of calls) {
        const v = verdict(c.sides ?? [], c.secs); if (!v || v.grade === 'short') continue
        const g = v.grade, key = c.userId ?? '', mos = (c.sides as { mos: number | null }[]).map(s => s.mos).filter((m): m is number => m !== null)
        add(total, g, v.fault); add(days.get(c.day) ?? days.set(c.day, empty()).get(c.day)!, g, v.fault); add(lines.get(c.line) ?? lines.set(c.line, empty()).get(c.line)!, g, v.fault)
        add(people.get(key) ?? people.set(key, { ...empty(), id: c.userId, name: c.person ?? 'Nobody' }).get(key)!, g, v.fault)
        if (g !== 'good') worst.push({ id: c.id, at: c.at, person: c.person, line: c.line, grade: g, fault: v.fault, minMos: mos.length ? Math.min(...mos) : null })
      }
      worst.sort((a, b) => RANK[b.grade] - RANK[a.grade] || (a.minMos ?? 9) - (b.minMos ?? 9) || b.at - a.at)
      return { tz, thresholds: QUALITY, total, days: [...days].map(([day, c]) => ({ day, ...c })), people: [...people.values()].sort((a, b) => b.poorShare - a.poorShare || b.judged - a.judged), lines: [...lines].map(([line, c]) => ({ line, ...c })).sort((a, b) => b.poorShare - a.poorShare || b.judged - a.judged),
        worst: worst.slice(0, 20).map(w => ({ ...w, ...sound(w) })) }
    })
  })
  const n = (max: number) => ({ type: 'number', minimum: 0, maximum: max })
  /** What the person's own browser received from us, sent once when their call ends: while it is live or within the hour after. */
  app.post<{ Params: { id: string }; Body: { lossPct: number; jitterMs?: number; rttMs?: number } }>('/api/calls/:id/quality', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } }, body: { type: 'object', additionalProperties: false, required: ['lossPct'], properties: { lossPct: n(100), jitterMs: n(5000), rttMs: n(5000) } } } }, async (req, reply) => {
    const u = req.user as Person, { lossPct, jitterMs, rttMs } = req.body
    const r = await db.tenant(u.tenantId, async q => {
      if (!(await q("select 1 from calls where id = $1 and answered_at is not null and (user_id = $2 or direct_user_id = $2) and (ended_at is null or ended_at > now() - interval '1 hour')", [req.params.id, u.id])).length) return 404
      return (await q("insert into call_quality (tenant_id, call_id, side, user_id, loss_pct, jitter_ms, rtt_ms) values ($1,$2,'client',$3,$4,$5,$6) on conflict do nothing returning id", [u.tenantId, req.params.id, u.id, lossPct, jitterMs ?? null, rttMs ?? null])).length ? 200 : 409
    })
    if (r === 404) return reply.code(404).send({ code: 'gone', message: 'That call is not yours, or it ended too long ago.' })
    if (r === 409) return reply.code(409).send({ code: 'request', message: 'Already reported.' })
    saved(u.tenantId, req.params.id); return { ok: true }
  })
}
