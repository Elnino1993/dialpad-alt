import type { FastifyInstance } from 'fastify'
import { callRows, type Person } from './crm.ts'
import type { Db } from './db.ts'

/** Agents read what they may hear: their own calls and calls nobody took. */
const MAY = "($2::text <> 'agent' or coalesce(c.user_id, c.direct_user_id) = $3 or (c.user_id is null and c.direct_user_id is null))"
/** The operator may leave speech recognition out, for example on a small server. */
const hasText = () => process.env.WHISPER_MODEL !== 'none'
export function textRoutes(app: FastifyInstance, db: Db, reload: (tenantId: string) => void) {
  const me = (r: { user?: Person }) => r.user!, admin = (r: { user?: Person }) => r.user!.role === 'admin', no = { code: 'role', message: 'Only admins can change company settings.' }
  app.get<{ Params: { id: string } }>('/api/calls/:id/transcript', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } }, async (req, reply) => {
    const u = me(req), t = (await db.tenant(u.tenantId, q => q(`select t.status, t.lines, i.checks, i.card_name "cardName" from transcripts t join calls c on c.id = t.call_id left join insights i on i.call_id = t.call_id and i.status = 'done' where t.call_id = $1 and ${MAY}`, [req.params.id, u.role, u.id])))[0]
    return t ?? reply.code(404).send({ code: 'transcript', message: 'There is no text for this call.' })
  })
  app.get<{ Querystring: { q: string } }>('/api/calls/search', { schema: { querystring: { type: 'object', required: ['q'], properties: { q: { type: 'string', minLength: 3, maxLength: 100 } } } } }, async req => {
    const u = me(req)
    return db.tenant(u.tenantId, async q => {
      // The markers are replaced with highlighting in the browser; the text itself is never treated as HTML.
      const hits = await q(`select t.call_id id, ts_headline('english', t.body, s, 'StartSel=[[, StopSel=]], MaxWords=18, MinWords=8, MaxFragments=1') snippet from transcripts t join calls c on c.id = t.call_id, websearch_to_tsquery('english', $1) s
        where t.search @@ s and c.started_at > now() - interval '1 year' and ${MAY} order by c.started_at desc limit 100`, [req.query.q, u.role, u.id])
      return { hits, activities: hits.length ? await callRows(q, hits.map(h => h.id)) : [] }
    })
  })
  app.get('/api/admin/transcription', async (req, reply) => admin(req) ? db.tenant(me(req).tenantId, async q => (await q(`select transcribe, vocabulary, (select count(*)::int from transcripts where status in ('waiting','running')) waiting, (select count(*)::int from transcripts where status = 'failed') failed,
    (select count(*)::int from transcripts where status = 'done' and done_at > now() - interval '24 hours') done from tenants`)).map(r => ({ ...r, installed: hasText() }))[0]) : reply.code(403).send(no))
  app.patch<{ Body: { transcribe?: boolean; vocabulary?: string } }>('/api/admin/transcription', { schema: { body: { type: 'object', additionalProperties: false, minProperties: 1, properties: { transcribe: { type: 'boolean' }, vocabulary: { type: 'string', maxLength: 600 } } } } }, async (req, reply) => {
    if (!admin(req)) return reply.code(403).send(no)
    if (req.body.transcribe && !hasText()) return reply.code(409).send({ code: 'request', message: 'Transcription is not installed on this server.' })
    const u = me(req); await db.tenant(u.tenantId, async q => { await q('update tenants set transcribe = coalesce($1, transcribe), vocabulary = coalesce($2, vocabulary)', [req.body.transcribe ?? null, req.body.vocabulary?.trim() ?? null]); await q("insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,'transcription_changed',$3)", [u.tenantId, u.id, JSON.stringify(req.body)]) })
    reload(u.tenantId); return { ok: true }
  })
  app.post('/api/admin/transcription/retry', async (req, reply) => admin(req) ? (await db.tenant(me(req).tenantId, q => q("update transcripts set status = 'waiting', attempts = 0 where status = 'failed' returning 1")), { ok: true }) : reply.code(403).send(no))
}
