import type { Query } from '../db.ts'

/** Minutes of one call `k`: from the answer for outbound, from the start for inbound, rounded up, at most four hours. A call nobody answered is free (least() skips a null, so it is zeroed inside). */
export const MINUTES_SQL = `least(240, coalesce(ceil(extract(epoch from k.ended_at - case k.direction when 'in' then k.started_at else k.answered_at end) / 60), 0))`

/** What the plan counts for the period: talk minutes of finished calls, and those of them with a done transcript. Calls between colleagues have no row in calls, so they are never in here. */
export async function billableMinutes(q: Query, from: Date, to: Date): Promise<{ talk: number; ai: number }> {
  const r = (await q(`select coalesce(sum(m), 0)::int talk, coalesce(sum(m) filter (where exists (select 1 from transcripts s where s.call_id = k.id and s.status = 'done')), 0)::int ai
    from calls k cross join lateral (select ${MINUTES_SQL} m) x where k.ended_at is not null and k.started_at >= $1 and k.started_at < $2`, [from, to]))[0]
  return { talk: r.talk, ai: r.ai }
}
