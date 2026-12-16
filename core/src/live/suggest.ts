/**
 * "Suggest an answer": the agent of a call with live text asks Claude what to say next.
 * The last 3 minutes of the call's lines (kept only in memory) go out; only the price is saved, never the text.
 */
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { Calls } from '../calls.ts'
import type { Person } from '../crm.ts'
import type { Db } from '../db.ts'
import { Unavailable, Unusable, type Suggest } from '../insight.ts'
import type { LiveLine } from './hear.ts'

/** At most one request per call in this time. */
export const SUGGEST_EVERY = 20_000
export interface SuggestionEvent { callId: string; text: string; kind: 'suggestion' }

export function suggestRoutes(app: FastifyInstance, db: Db, calls: Pick<Calls, 'liveCall' | 'emit'>, o: { suggest?: Suggest; recent?: (callId: string) => LiveLine[] }) {
  const asked = new Map<string, number>()
  const no = (reply: FastifyReply, status: number, code: string, message: string) => reply.code(status).send({ code, message })
  const spend = (tenantId: string, model: string | null, cost: number) => db.tenant(tenantId, q => q("insert into ai_spend (tenant_id, kind, model, cost) values ($1,'suggestion',$2,$3)", [tenantId, model, cost]))
  app.post<{ Params: { id: string } }>('/api/calls/:id/suggest', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } }, async (req, reply) => {
    const u = req.user as Person, id = req.params.id, c = calls.liveCall(id)
    if (!c || c.userId !== u.id || c.tenantId !== u.tenantId) return no(reply, 404, 'gone', 'Call not found.') // only the agent of a call in progress
    const t = (await db.tenant(u.tenantId, q => q(`select live_text, ai_enabled, ai_max_per_day::float max, (select coalesce(sum(cost), 0) from insights where claimed_at > now() - interval '24 hours')::float
      + (select coalesce(sum(cost), 0) from ai_spend where at > now() - interval '24 hours')::float spent from tenants`)))[0]
    if (!t.ai_enabled || !o.suggest) return no(reply, 409, 'ai-off', 'AI answers are off for your company.')
    if (!t.live_text || c.liveOff) return no(reply, 409, 'live-off', 'Live text is off for this call.')
    if (t.spent >= t.max) return no(reply, 409, 'ai-limit', 'The AI spending limit for today is reached.')
    const now = Date.now(); for (const [k, at] of asked) if (at <= now - SUGGEST_EVERY) asked.delete(k)
    if (asked.has(id)) return no(reply, 429, 'wait', 'Wait a few seconds before asking again.')
    const lines = o.recent?.(id) ?? []; if (!lines.length) return no(reply, 409, 'quiet', 'Nothing has been said yet.')
    asked.set(id, now)
    let a: Awaited<ReturnType<Suggest>>
    try { a = await o.suggest(lines.map(l => ({ who: l.who, text: l.text }))) } catch (e) {
      if (e instanceof Unusable) await spend(u.tenantId, null, e.cost)
      console.error('suggestion:', (e as Error).message)
      return no(reply, 502, 'ai', e instanceof Unavailable ? `No answer from the AI: ${e.message}` : 'No suggestion this time. Try again in a moment.')
    }
    await spend(u.tenantId, a.model, a.cost)
    // Also to the agent's other tabs, unless the call was handed over meanwhile.
    if (calls.liveCall(id)?.userId === u.id) calls.emit('live-to', u.tenantId, [u.id], 'live-hint', { callId: id, text: a.text, kind: 'suggestion' } satisfies SuggestionEvent)
    return { text: a.text }
  })
}
