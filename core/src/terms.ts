import type { FastifyInstance } from 'fastify'
import type { Person } from './crm.ts'
import type { Db, Query, Row } from './db.ts'

/** What every company accepts. The 911 notice is accepted on its own page and stays there. */
export const REQUIRED = ['terms', 'dpa', 'recording'] as const
export type RequiredKind = typeof REQUIRED[number]
const kindOf = { enum: REQUIRED }

class Refused extends Error { statusCode: number; constructor(message: string, statusCode = 409) { super(message); this.statusCode = statusCode } }

/** The newest published version of each required kind. A kind nobody published is not asked for. */
const NEWEST = 'select distinct on (kind) kind, version, title, body, published_at "publishedAt" from documents where kind = any($1) order by kind, version desc'
const newest = (q: Query): Promise<Row[]> => q(NEWEST, [REQUIRED])

/** Texts anybody may read, because the sign-up page shows them before there is an account. The list has no bodies. */
export function publicDocumentRoutes(app: FastifyInstance, db: Db) {
  app.get('/api/documents', async () => (await newest(db.system)).map(({ body: _, ...d }) => d))
  app.get<{ Params: { kind: string; version: string } }>('/api/documents/:kind/:version', { schema: { params: { type: 'object', properties: { kind: { enum: [...REQUIRED, 'e911'] }, version: { type: 'string', pattern: '^[0-9]{1,6}$' } } } } }, async req => {
    const d = (await db.system('select kind, version, title, body, published_at "publishedAt" from documents where kind = $1 and version = $2', [req.params.kind, +req.params.version]))[0]
    if (!d) throw new Refused('Document not found.', 404); return d
  })
}

/** The documents a new company must accept before it can go on, as the sign-up sends them. Throws when one is missing or is not the current version. */
export async function acceptedAtSignup(db: Db, sent: { kind: string; version: number }[] | undefined) {
  const need = await newest(db.system)
  for (const d of need) if (!sent?.some(x => x.kind === d.kind && x.version === d.version)) throw new Refused('Accept the current terms to continue. Reload the page if the text has changed.', 400)
  return need.map(d => ({ kind: d.kind as string, version: d.version as number }))
}
export const acceptedBody = { type: 'array', maxItems: 3, items: { type: 'object', additionalProperties: false, required: ['kind', 'version'], properties: { kind: kindOf, version: { type: 'integer', minimum: 1 } } } }

/** Company side: the owner accepts each current text, and sees a banner until all are accepted. Any admin reads. */
export function termsRoutes(root: FastifyInstance, db: Db, reload: (tenantId: string) => void) {
  root.register(async app => {
    app.addHook('preHandler', async (req, reply) => { if (req.user?.role !== 'admin') return reply.code(403).send({ code: 'role', message: 'Only admins can change company settings.' }) })
    const me = (r: { user?: Person }) => r.user!
    const isOwner = async (q: Query, u: Person) => !!(await q('select 1 from users where id = $1 and owner and active', [u.id])).length
    const state = async (q: Query) => {
      const got = new Map((await q('select a.kind, a.version, a.at, (select name from users where id = a.user_id) by from acceptances a order by a.version')).map(a => [a.kind, a])) // the newest of each kind wins
      return (await newest(q)).map(d => { const a = got.get(d.kind); return { ...d, accepted: a ? { version: a.version, at: a.at, by: a.by, current: a.version === d.version } : null } })
    }
    app.get('/api/admin/terms/status', async req => db.tenant(me(req).tenantId, async q => ({ needed: await isOwner(q, me(req)) && (await state(q)).some(d => !d.accepted?.current) })))
    app.get('/api/admin/terms', async req => db.tenant(me(req).tenantId, async q => ({ documents: await state(q), mayAccept: await isOwner(q, me(req)) })))
    app.post<{ Body: { kind: RequiredKind; version: number } }>('/api/admin/terms/accept', { schema: { body: { type: 'object', additionalProperties: false, required: ['kind', 'version'], properties: { kind: kindOf, version: { type: 'integer', minimum: 1 } } } } }, async req => {
      const u = me(req), b = req.body
      const r = await db.tenant(u.tenantId, async q => {
        if (!await isOwner(q, u)) throw new Refused('Only the owner of the company can accept these texts.', 403)
        const cur = (await q('select max(version) v from documents where kind = $1', [b.kind]))[0].v
        if (!cur || cur !== b.version) throw new Refused('This text has changed. Reload the page and read it again.')
        const had = (await q('select at from acceptances where kind = $1 and version = $2', [b.kind, b.version]))[0]; if (had) return { ok: true, at: had.at } // the first record stays
        await q('insert into acceptances (tenant_id, kind, version, user_id, ip) values ($1,$2,$3,$4,$5)', [u.tenantId, b.kind, b.version, u.id, req.ip])
        await q('insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,$3,$4)', [u.tenantId, u.id, 'terms_accepted', JSON.stringify({ kind: b.kind, version: b.version, ip: req.ip })]); return { ok: true }
      })
      reload(u.tenantId); return r
    })
  })
}
