import type { FastifyInstance, FastifyReply } from 'fastify'
import type { Person } from './crm.ts'
import type { Db, Query, Row } from './db.ts'
import type { Mailer } from './mail.ts'
import { PRODUCT, sendLater } from './notices.ts'
import { operatorIs } from './owner.ts'
import { normalize } from './rules.ts'
import { CarrierRefused, type Carrier, type Street } from './carrier.ts'
import { journal, ordersOf } from './carrierWork.ts'

const STATUS: Record<string, string> = { draft: 'Draft', submitted: 'Sent', approved: 'Approved', rejected: 'Rejected' }
export const USE_CASES: Record<string, string> = { customer_care: 'Customer care', account_notification: 'Account notifications', marketing: 'Marketing', mixed: 'Mixed', low_volume: 'Low volume' }
const ENTITY_TYPES = ['private', 'public', 'nonprofit', 'government', 'sole_proprietor']

class Refused extends Error { statusCode: number; constructor(message: string, statusCode = 409) { super(message); this.statusCode = statusCode } }
const str = (maxLength: number, minLength = 0) => ({ type: 'string', maxLength, minLength }), uuid = { type: 'string', format: 'uuid' }, idParams = { type: 'object', properties: { id: uuid } }
const body = (required: string[], properties: object) => ({ type: 'object', additionalProperties: false, required, properties })
const address = body(['street', 'unit', 'city', 'state', 'zip'], { street: str(120), unit: str(40), city: str(60), state: { type: 'string', pattern: '^([A-Z]{2})?$' }, zip: { type: 'string', pattern: '^([0-9]{5}(-[0-9]{4})?)?$' } })
const brandForm = body([], { legalName: str(120), ein: str(11), entityType: { enum: ENTITY_TYPES }, vertical: str(60), website: str(200), address, contactName: str(120), contactEmail: str(200), contactPhone: str(30) })
const campaignForm = (required: string[]) => body(required, { useCase: { enum: Object.keys(USE_CASES) }, description: str(1000), sampleMessages: { type: 'array', maxItems: 5, items: str(320) }, optIn: str(1000), optOutKeywords: { type: 'array', maxItems: 10, items: str(20) }, helpMessage: str(320), numbers: { type: 'array', maxItems: 100, items: str(30) } })
interface BrandForm { legalName?: string; ein?: string; entityType?: string; vertical?: string; website?: string; address?: Record<string, string>; contactName?: string; contactEmail?: string; contactPhone?: string }
interface CampaignForm { useCase?: string; description?: string; sampleMessages?: string[]; optIn?: string; optOutKeywords?: string[]; helpMessage?: string; numbers?: string[] }
const tidy = (a: Record<string, string> = {}) => Object.fromEntries(['street', 'unit', 'city', 'state', 'zip'].map(k => [k, (a[k] ?? '').trim()]))
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/, EIN = /^(\d{2})-?(\d{7})$/
const site = (s: string) => { try { const u = new URL(s); return ['http:', 'https:'].includes(u.protocol) && u.hostname.includes('.') } catch { return false } }
const bad = (message: string) => new Refused(message, 400)

const brandShape = (r: Row) => ({ legalName: r.legal_name, ein: r.ein, entityType: r.entity_type, vertical: r.vertical, website: r.website, address: r.address, contactName: r.contact_name, contactEmail: r.contact_email, contactPhone: r.contact_phone, status: r.status, reason: r.status === 'rejected' ? r.reason : null, updatedAt: r.updated_at })
const campaignShape = (r: Row) => ({ id: r.id, useCase: r.use_case, description: r.description, sampleMessages: r.sample_messages, optIn: r.opt_in, optOutKeywords: r.opt_out_keywords, helpMessage: r.help_message, numbers: r.numbers, status: r.status, reason: r.status === 'rejected' ? r.reason : null, createdAt: r.created_at, updatedAt: r.updated_at })
/** The staff view: the same, with the history of each. */
const staffBrand = (r: Row) => ({ ...brandShape(r), events: r.events })
const staffCampaign = (r: Row) => ({ ...campaignShape(r), events: r.events })
const OPEN = ['draft', 'rejected']

/** To the company's owner and to whoever sent the form. After the answer; a failure is logged. */
export const tendlcMail = (db: Db, mail: Mailer, origin: string) => (tenantId: string, campaignId: string | null) => sendLater('10DLC mail', async () => {
  const found = await db.tenant(tenantId, async q => {
    const r = (campaignId ? await q('select use_case label, status, reason from tendlc_campaigns where id = $1', [campaignId]) : await q('select legal_name label, status, reason from tendlc_brands'))[0]
    if (!r) return null
    const last = (await q('select note, by_user from tendlc_events where campaign_id is not distinct from $1 order by id desc limit 1', [campaignId]))[0], sender = (await q("select by_user from tendlc_events where campaign_id is not distinct from $1 and status = 'submitted' order by id desc limit 1", [campaignId]))[0]
    return { r, note: last?.note as string | null, to: await q('select email, name from users where active and (owner or id = any($1))', [[sender?.by_user].filter(Boolean)]) }
  })
  if (!found) return; const { r, note } = found, what = campaignId ? `campaign "${USE_CASES[r.label] ?? r.label}"` : 'brand'
  const says = r.status === 'approved' ? `The ${what} is approved.` : r.status === 'rejected' ? `The ${what} was rejected. The reason: ${r.reason}\nYou can change it and send it again.` : `We received your ${what} and will check it.`
  for (const u of found.to) await mail.send(u.email, `Text messaging registration: ${what} ${STATUS[r.status].toLowerCase()}`, `Hi ${u.name},\n\n${says}${note ? `\n\nNote from us: ${note}` : ''}\n\nFollow it here:\n${origin}/app.html#/admin/tendlc\n\nYou get this mail because you are the owner of the company or sent this form.`).catch(e => console.error('10DLC mail:', e.message))
})

/** Registering to send business texts in the US (10DLC): the company's admins fill the brand and the campaigns and send them; staff of the service (owner, support) answer. Texting itself waits for the carrier; this only collects the data and tracks the status. */
export function tendlcRoutes(root: FastifyInstance, db: Db, cfg: { mail: Mailer; origin: string; /** Null when BulkVS is not set up: staff send by hand. */ carrier?: Carrier | null }) {
  const me = (r: { user?: Person }) => r.user!
  const audit = (q: Query, u: Person, action: string, detail: object) => q('insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,$3,$4)', [u.tenantId, u.id, action, JSON.stringify(detail)])

  const tell = tendlcMail(db, cfg.mail, cfg.origin)

  // The company's side: admins only. The EIN is not secret, but only they and staff see it.
  root.register(async app => {
    app.addHook('preHandler', async (req, reply: FastifyReply) => { if (req.user?.role !== 'admin') return reply.code(403).send({ code: 'role', message: 'Only admins can register for text messaging.' }) })
    const change = async <T>(u: Person, action: string, detail: object, fn: (q: Query) => Promise<T>) => db.tenant(u.tenantId, async q => { const x = await fn(q); await audit(q, u, action, detail); return x })
    const history = (q: Query, campaign: string | null) => q(`select e.status, e.note, e.at, case when e.by_operator then '${PRODUCT}' else coalesce(u.name, 'Removed person') end who from tendlc_events e left join users u on u.id = e.by_user where e.campaign_id is not distinct from $1 order by e.id`, [campaign])
    const step = (q: Query, u: Person, campaign: string | null, status: string) => q('insert into tendlc_events (tenant_id, campaign_id, status, by_user) values ($1,$2,$3,$4)', [u.tenantId, campaign, status, u.id])
    const open = (r: Row | undefined, what: string) => { if (!r) throw new Refused(`${what} not found.`, 404); if (!OPEN.includes(r.status)) throw new Refused(`The ${what.toLowerCase()} was sent. It cannot be changed now.`) }
    const brandRow = async (q: Query, lock = false) => (await q(`select * from tendlc_brands${lock ? ' for update' : ''}`))[0]
    const campaignRow = async (q: Query, id: string) => (await q('select * from tendlc_campaigns where id = $1 for update', [id]))[0]

    /** Collects the columns that really change; $1 is the row. */
    const patch = () => { const cols: string[] = [], p: unknown[] = []; return { cols, p, put: (col: string, v: unknown, cast = '') => { p.push(v); cols.push(`${col} = $${p.length + 1}${cast}`) } } }
    const saveBrand = async (q: Query, u: Person, b: BrandForm) => {
      await q('insert into tendlc_brands (tenant_id) values ($1) on conflict do nothing', [u.tenantId]); const r = await brandRow(q, true); open(r, 'Registration')
      const s = patch(), text = (col: string, v: string | undefined, check?: (x: string) => string | null) => { if (v === undefined) return; const x = v.trim(), why = x && check?.(x); if (why) throw bad(why); if (x !== r[col]) s.put(col, x) }
      text('legal_name', b.legalName); text('vertical', b.vertical); text('contact_name', b.contactName)
      text('website', b.website, x => site(x) ? null : 'The website must start with http:// or https://.'); text('contact_email', b.contactEmail, x => EMAIL.test(x) ? null : 'The contact email is not an email address.')
      if (b.ein !== undefined) { const x = b.ein.trim(), m = EIN.exec(x); if (x && !m) throw bad('The EIN is nine digits, like 12-3456789.'); const v = m ? `${m[1]}-${m[2]}` : ''; if (v !== r.ein) s.put('ein', v) }
      if (b.entityType && b.entityType !== r.entity_type) s.put('entity_type', b.entityType)
      if (b.address && !sameJson(tidy(b.address), tidy(r.address))) s.put('address', JSON.stringify(tidy(b.address)), '::jsonb')
      if (b.contactPhone !== undefined) { const x = b.contactPhone.trim(), n = x ? normalize(x) : ''; if (n === null) throw bad('The contact phone is not a US phone number.'); if (n !== r.contact_phone) s.put('contact_phone', n) }
      if (s.cols.length) await q(`update tendlc_brands set ${s.cols.join(', ')} where tenant_id = $1`, [u.tenantId, ...s.p])
    }
    const saveCampaign = async (q: Query, r: Row, b: CampaignForm) => {
      const s = patch(), text = (col: string, v?: string) => { if (v !== undefined && v.trim() !== r[col]) s.put(col, v.trim()) }
      if (b.useCase && b.useCase !== r.use_case) s.put('use_case', b.useCase); text('description', b.description); text('opt_in', b.optIn); text('help_message', b.helpMessage)
      if (b.sampleMessages) { const m = b.sampleMessages.map(x => x.trim()); if (m.some(x => !x)) throw bad('A sample message is empty.'); if (m.some(x => x.length > 320)) throw bad('A sample message is longer than 320 characters.'); if (!sameJson(m, r.sample_messages)) s.put('sample_messages', m) }
      if (b.optOutKeywords) {
        const k = [...new Set(b.optOutKeywords.map(x => x.trim().toUpperCase()))]; if (k.some(x => !/^[A-Z]{2,20}$/.test(x))) throw bad('Opt-out words are letters only, two to twenty of them.'); if (!k.includes('STOP')) throw bad('STOP must stay in the opt-out words.')
        if (!sameJson(k, r.opt_out_keywords)) s.put('opt_out_keywords', k)
      }
      if (b.numbers) {
        const good = b.numbers.map(n => normalize(n)), wrong = b.numbers.filter((_, i) => !good[i]); if (wrong.length) throw bad(`These are not US phone numbers: ${wrong.slice(0, 5).join(', ')}`)
        const all = [...new Set(good as string[])].sort(), ours = new Set((await q('select e164 from numbers where e164 = any($1) and active', [all])).map(n => n.e164 as string)), foreign = all.filter(n => !ours.has(n))
        if (foreign.length) throw bad(`These numbers are not your company's: ${foreign.slice(0, 5).join(', ')}`); if (!sameJson(all, r.numbers)) s.put('numbers', all)
      }
      if (s.cols.length) await q(`update tendlc_campaigns set ${s.cols.join(', ')} where id = $1`, [r.id, ...s.p])
    }
    const campaigns = async (q: Query) => { const l = await q('select * from tendlc_campaigns order by created_at, id'); return Promise.all(l.map(async c => ({ ...campaignShape(c), events: await history(q, c.id) }))) }

    app.get('/api/admin/tendlc', async req => db.tenant(me(req).tenantId, async q => {
      const b = await brandRow(q)
      return {
        brand: { ...(b ? brandShape(b) : brandShape({ legal_name: '', ein: '', entity_type: null, vertical: '', website: '', address: {}, contact_name: '', contact_email: '', contact_phone: '', status: 'draft', reason: null, updated_at: null })), events: b ? await history(q, null) : [] },
        campaigns: await campaigns(q), useCases: USE_CASES, entityTypes: ENTITY_TYPES, numbers: (await q('select e164 from numbers where active order by e164')).map(n => n.e164),
      }
    }))
    app.put<{ Body: BrandForm }>('/api/admin/tendlc/brand', { schema: { body: { ...brandForm, minProperties: 1 } } }, async req => { const u = me(req); return change(u, 'tendlc_brand_saved', {}, async q => { await saveBrand(q, u, req.body); return { ok: true } }) })
    app.post('/api/admin/tendlc/brand/submit', async req => {
      const u = me(req)
      await change(u, 'tendlc_brand_submitted', {}, async q => {
        const r = await brandRow(q, true); open(r, 'Registration'); const a = r.address as Record<string, string>
        const missing = [!r.legal_name && 'the legal name', !r.ein && 'the EIN', !r.entity_type && 'the type of company', !r.vertical && 'the industry', !r.website && 'the website', !(a.street && a.city && a.state && a.zip) && 'the address', !r.contact_name && 'the contact name', !r.contact_email && 'the contact email', !r.contact_phone && 'the contact phone'].filter(Boolean)
        if (missing.length) throw new Refused(`Add ${missing.join(', ')} first.`, 400)
        await q("update tendlc_brands set status = 'submitted' where tenant_id = $1", [u.tenantId]); await step(q, u, null, 'submitted')
      })
      tell(u.tenantId, null); return { ok: true }
    })
    app.post<{ Body: CampaignForm }>('/api/admin/tendlc/campaigns', { schema: { body: campaignForm(['useCase']) } }, async req => {
      const u = me(req); return change(u, 'tendlc_campaign_added', { useCase: req.body.useCase }, async q => {
        if ((await q('select count(*)::int n from tendlc_campaigns'))[0].n >= 20) throw new Refused('A company can have 20 campaigns.')
        const r = (await q('insert into tendlc_campaigns (tenant_id, use_case, created_by) values ($1,$2,$3) returning *', [u.tenantId, req.body.useCase, u.id]))[0]; await saveCampaign(q, r, req.body); await step(q, u, r.id, 'draft'); return { id: r.id as string }
      })
    })
    app.patch<{ Params: { id: string }; Body: CampaignForm }>('/api/admin/tendlc/campaigns/:id', { schema: { params: idParams, body: { ...campaignForm([]), minProperties: 1 } } }, async req => {
      const u = me(req); return change(u, 'tendlc_campaign_changed', { campaign: req.params.id }, async q => { const r = await campaignRow(q, req.params.id); open(r, 'Campaign'); await saveCampaign(q, r, req.body); return { ok: true } })
    })
    app.delete<{ Params: { id: string } }>('/api/admin/tendlc/campaigns/:id', { schema: { params: idParams } }, async req => {
      const u = me(req); return change(u, 'tendlc_campaign_deleted', { campaign: req.params.id }, async q => { open(await campaignRow(q, req.params.id), 'Campaign'); await q('delete from tendlc_campaigns where id = $1', [req.params.id]); return { ok: true } })
    })
    app.post<{ Params: { id: string } }>('/api/admin/tendlc/campaigns/:id/submit', { schema: { params: idParams } }, async req => {
      const u = me(req), id = req.params.id
      await change(u, 'tendlc_campaign_submitted', { campaign: id }, async q => {
        const r = await campaignRow(q, id); open(r, 'Campaign'); const brand = await brandRow(q)
        const missing = [!r.description && 'what the texts are for', r.sample_messages.length < 2 && 'at least two sample messages', !r.opt_in && 'how customers agree to get texts', !r.help_message && 'the help message', !r.numbers.length && 'the numbers'].filter(Boolean)
        if (missing.length) throw new Refused(`Add ${missing.join(', ')} first.`, 400)
        if (!brand || !['submitted', 'approved'].includes(brand.status)) throw new Refused('Send the brand first. Campaigns follow the brand.')
        await q("update tendlc_campaigns set status = 'submitted' where id = $1", [id]); await step(q, u, id, 'submitted')
      })
      tell(u.tenantId, id); return { ok: true }
    })
  })

  // Staff of the service: the queue. Owner and support; billing never. The database checks the role once more and writes every answer to both journals.
  const staff = { preHandler: operatorIs('owner', 'support') }
  root.get<{ Querystring: { status?: string } }>('/api/owner/tendlc', { ...staff, schema: { querystring: { type: 'object', additionalProperties: false, properties: { status: { enum: ['submitted', 'approved', 'rejected'] } } } } }, async req => {
    const by = me(req).id, closed = new Set((await db.system('select id from desk_closed($1)', [by])).map(r => r.id)); return (await db.system('select * from desk_tendlc($1,$2)', [by, req.query.status ?? null])).map(r => ({ kind: r.kind, id: r.id, tenantId: r.tenant_id, company: r.company, closed: closed.has(r.tenant_id), label: r.kind === 'campaign' ? USE_CASES[r.label] ?? r.label : r.label, status: r.status, submittedAt: r.submitted_at, updatedAt: r.updated_at }))
  })
  root.get<{ Params: { id: string } }>('/api/owner/tendlc/:id', { ...staff, schema: { params: idParams } }, async req => {
    const r = (await db.system('select desk_tendlc_company($1,$2) c', [me(req).id, req.params.id]))[0].c; if (!r) throw new Refused('Company not found.', 404)
    return { tenantId: r.tenantId, company: r.company, brand: r.brand && staffBrand(r.brand), campaigns: (r.campaigns as Row[]).map(staffCampaign), carrierOn: !!cfg.carrier, orders: await ordersOf(db, me(req).id, r.tenantId, 'tendlc') }
  })
  // Staff send a campaign the company sent, with its brand, to BulkVS, which files both at The Campaign Registry. The order number and the fee are kept; once staff enter the campaign's
  // id from BulkVS, the server asks every hour whether it is approved. The company's form stays 'Sent' until then.
  const CARRIER: Record<string, [string, number]> = { missing: ['Campaign not found.', 404], closed: ['This company is closed. Nothing more can change.', 409], status: ['Only a campaign the company sent and nobody answered goes to the carrier.', 409], brand: ['The company has not sent its brand.', 409], open: ['This campaign is with the carrier already.', 409] }
  root.post<{ Params: { id: string }; Body: { campaignId: string } }>('/api/owner/tendlc/:id/carrier', { ...staff, schema: { params: idParams, body: body(['campaignId'], { campaignId: uuid }) } }, async (req, reply) => {
    const c = cfg.carrier; if (!c) return reply.code(503).send({ code: 'carrier-off', message: 'BulkVS is not set up on this server. Register the campaign by hand and set its status.' })
    const by = me(req).id, s = (await db.system('select desk_carrier_start($1,$2,$3,$4) o', [by, 'tendlc', req.params.id, req.body.campaignId]))[0].o; if (s.outcome !== 'ok') throw new Refused(...CARRIER[s.outcome])
    const b = s.brand as Row, k = s.item as Row, result = (state: string, x?: { orderId: string; feeCents: number | null; status: string }) => db.system('select desk_carrier_result($1,$2,$3,$4,$5,$6)', [by, s.order, state, x?.orderId ?? null, x?.feeCents ?? null, x?.status ?? null])
    let placed
    try {
      placed = await c.registerCampaign({ reference: k.id, legalName: b.legal_name, entityType: b.entity_type, ein: b.ein, address: tidy(b.address) as unknown as Street, contactName: b.contact_name, contactPhone: b.contact_phone, contactEmail: b.contact_email, website: b.website,
        description: k.description, optIn: k.opt_in, samples: k.sample_messages, help: k.help_message, optOutKeywords: k.opt_out_keywords })
    } catch (e) {
      if (e instanceof CarrierRefused) { await result('failed'); await journal(db, s.tenant, 'tendlc_carrier_refused', { campaign: k.id, error: (e as Error).message }); throw new Refused('BulkVS refused the registration. Its reason is in the journal.', 409) }
      await result('unknown'); await journal(db, s.tenant, 'tendlc_carrier_unknown', { campaign: k.id, error: (e as Error).message })
      return reply.code(502).send({ code: 'carrier', message: 'BulkVS did not answer clearly, so the registration may have been filed and paid. Look for it in BulkVS, then say here what you found.' })
    }
    await result('pending', placed); return { ok: true, orderId: placed.orderId }
  })
  const OUTCOME: Record<string, [string, number]> = { missing: ['Nothing sent to answer.', 404], sent: ['This form is not waiting for an answer.', 409], reason: ['Write why it was rejected.', 400], brand: ['Approve the brand first.', 409], closed: ['This company is closed. Nothing more can change.', 409] }
  root.post<{ Params: { id: string }; Body: { kind: 'brand' | 'campaign'; campaignId?: string; status: string; reason?: string; note?: string } }>('/api/owner/tendlc/:id/status', { ...staff, schema: { params: idParams, body: body(['kind', 'status'], { kind: { enum: ['brand', 'campaign'] }, campaignId: uuid, status: { enum: ['approved', 'rejected'] }, reason: str(500), note: str(1000) }) } }, async req => {
    const b = req.body; if (b.kind === 'campaign' && !b.campaignId) throw bad('Say which campaign.')
    const o = (await db.system('select desk_tendlc_status($1,$2,$3,$4,$5,$6,$7) o', [me(req).id, req.params.id, b.kind, b.kind === 'campaign' ? b.campaignId : null, b.status, b.reason ?? null, b.note ?? null]))[0].o
    if (o.outcome !== 'ok') throw new Refused(...OUTCOME[o.outcome])
    tell(req.params.id, b.kind === 'campaign' ? b.campaignId! : null); return { ok: true }
  })
}
