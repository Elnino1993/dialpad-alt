import type { FastifyInstance } from 'fastify'
import type { Person } from './crm.ts'
import type { Db, Query } from './db.ts'
import type { Carrier } from './carrier.ts'
import { syncE911 } from './carrierWork.ts'
import { sendLater } from './notices.ts'

/** What the owner accepts. Raise the version when the text changes in a way people must read again. */
export const E911_NOTICE = { version: 1, text: 'Calls to 911 are not available on this service yet. In an emergency, use a mobile phone or a landline. When 911 is turned on, the address you set here is what responders will see, so keep it current.' }
export const US_STATES = ['AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'DC', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'PR']

class Refused extends Error { statusCode: number; constructor(message: string, statusCode = 409) { super(message); this.statusCode = statusCode } }
const uuid = { type: 'string', format: 'uuid' }, idParams = { type: 'object', properties: { id: uuid } }
const text = (maxLength: number, minLength = 1) => ({ type: 'string', maxLength, minLength, pattern: minLength ? '\\S' : undefined })
const address = { type: 'object', additionalProperties: false, required: ['label', 'line1', 'city', 'state', 'zip'], properties: { label: text(80), line1: text(100), line2: text(60, 0), city: text(60), state: { enum: US_STATES }, zip: { type: 'string', pattern: '^\\d{5}(-\\d{4})?$' } } }
interface Address { label: string; line1: string; line2?: string; city: string; state: string; zip: string }
const TABLE = { office: 'offices', person: 'users', device: 'devices', number: 'numbers' } as const
const tidy = (a: Address): [string, string, string, string, string, string] => [a.label.trim(), a.line1.trim(), (a.line2 ?? '').trim(), a.city.trim(), a.state, a.zip]

/** What the company reads about each number's 911 record at the carrier. */
const SENT: Record<string, string> = { waiting: 'Waiting', sent: 'Sent to the carrier', failed: 'Not taken' }

/** Where each person, office, desk phone and number is, for responders later. A person's own address wins over the office's. The warning must be accepted by the company owner; calls to 911 stay blocked either way.
 * Each number's address goes to the carrier (BulkVS) when it is set or changed, and comes off when it is taken away; the carrier checks the address first. */
export function e911Routes(root: FastifyInstance, db: Db, reload: (tenantId: string) => void, carrier: Carrier | null = null) {
  /** After the answer: the carrier's work for this company. The hourly check finishes what this leaves. */
  const send = (tenantId: string) => sendLater('911 sending', async () => { const r = await syncE911(db, carrier, tenantId); if (r.sent || r.failed) reload(tenantId) })
  root.register(async app => {
    app.addHook('preHandler', async (req, reply) => { if (req.user?.role !== 'admin') return reply.code(403).send({ code: 'role', message: 'Only admins can change company settings.' }) })
    const me = (r: { user?: Person }) => r.user!
    const change = async <T>(u: Person, action: string, detail: object, fn: (q: Query) => Promise<T>) => {
      const r = await db.tenant(u.tenantId, async q => { const x = await fn(q); await q('insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,$3,$4)', [u.tenantId, u.id, action, JSON.stringify(detail)]); return x }); reload(u.tenantId); send(u.tenantId); return r
    }
    const gone = (what: string) => new Refused(`${what} not found.`, 404)
    const state = async (q: Query, u: Person) => {
      const t = (await q('select e911_ack_at at, e911_ack_version version, (select name from users where id = e911_ack_by) by from tenants'))[0], owner = !!(await q('select 1 from users where id = $1 and owner and active', [u.id])).length
      return { notice: E911_NOTICE, accepted: t.at ? { at: t.at, by: t.by, version: t.version, current: t.version === E911_NOTICE.version } : null, mayAccept: owner }
    }

    app.get('/api/admin/e911/status', async req => db.tenant(me(req).tenantId, async q => { const s = await state(q, me(req)); return { needed: s.mayAccept && !s.accepted?.current } }))
    app.get('/api/admin/e911', async req => db.tenant(me(req).tenantId, async q => ({
      ...await state(q, me(req)),
      addresses: (await q('select id, label, line1, line2, city, state, zip, carrier_state, carrier_reason from e911_addresses order by label')).map(({ carrier_state, carrier_reason, ...a }) => ({ ...a, check: carrier_state, reason: carrier_reason })),
      // Only BulkVS numbers go to the carrier from here; others the operator sends by hand.
      numbers: (await q('select e164, carrier, e911_address_id, e911_state, e911_reason from numbers where active order by e164')).map(n => ({ e164: n.e164, addressId: n.e911_address_id, byHand: n.carrier !== 'bulkvs', state: n.e911_state, stateText: n.e911_state ? SENT[n.e911_state] : null, reason: n.e911_reason })),
      offices: await q('select id, name, e911_address_id "addressId" from offices order by name'),
      people: await q('select id, name, office_id "officeId", e911_address_id "addressId" from users where active order by name'),
      devices: await q('select id, name, mac, user_id "userId", e911_address_id "addressId" from devices order by name, mac'),
    })))
    app.post<{ Body: Address }>('/api/admin/e911/addresses', { schema: { body: address } }, async req => {
      const u = me(req); return change(u, 'e911_address_added', { label: req.body.label.trim() }, async q => {
        if ((await q('select count(*)::int n from e911_addresses'))[0].n >= 500) throw new Refused('A company can have 500 addresses.')
        return (await q('insert into e911_addresses (tenant_id, label, line1, line2, city, state, zip) values ($1,$2,$3,$4,$5,$6,$7) returning id', [u.tenantId, ...tidy(req.body)]))[0]
      })
    })
    // A changed place is checked by the carrier again and sent again for every number that uses it; a new name alone changes nothing there.
    app.put<{ Params: { id: string }; Body: Address }>('/api/admin/e911/addresses/:id', { schema: { params: idParams, body: address } }, async req => change(me(req), 'e911_address_changed', { id: req.params.id, label: req.body.label.trim() }, async q => {
      const [, ...place] = tidy(req.body), r = (await q(`update e911_addresses set label = $2, line1 = $3, line2 = $4, city = $5, state = $6, zip = $7,
        carrier_state = case when (line1, line2, city, state, zip) is distinct from ($3, $4, $5, $6::char(2), $7) then 'waiting' else carrier_state end, carrier_id = case when (line1, line2, city, state, zip) is distinct from ($3, $4, $5, $6::char(2), $7) then null else carrier_id end,
        carrier_reason = case when (line1, line2, city, state, zip) is distinct from ($3, $4, $5, $6::char(2), $7) then null else carrier_reason end where id = $1 returning id, carrier_state`, [req.params.id, req.body.label.trim(), ...place]))[0]
      if (!r) throw gone('Address')
      if (r.carrier_state === 'waiting') await q(`update numbers set e911_state = 'waiting', e911_reason = null where e911_address_id = $1`, [req.params.id])
      return { id: r.id }
    }))
    app.delete<{ Params: { id: string } }>('/api/admin/e911/addresses/:id', { schema: { params: idParams } }, async req => change(me(req), 'e911_address_deleted', { id: req.params.id }, async q => {
      // Its numbers lose the address here, and their record at the carrier goes.
      await q(`update numbers set e911_state = 'waiting', e911_reason = null where e911_address_id = $1 and e911_state is not null`, [req.params.id])
      if (!(await q('delete from e911_addresses where id = $1 returning id', [req.params.id])).length) throw gone('Address'); return { ok: true }
    }))
    app.put<{ Body: { kind: keyof typeof TABLE; id: string; addressId: string | null } }>('/api/admin/e911/assign', { schema: { body: { type: 'object', additionalProperties: false, required: ['kind', 'id', 'addressId'], properties: { kind: { enum: Object.keys(TABLE) }, id: { anyOf: [uuid, { type: 'string', pattern: '^\\+1[2-9][0-9]{9}$' }] }, addressId: { anyOf: [uuid, { type: 'null' }] } } } } }, async req => {
      if ((req.body.kind === 'number') !== req.body.id.startsWith('+')) throw new Refused('Not found.', 404)
      const b = req.body; return change(me(req), 'e911_address_assigned', { kind: b.kind, id: b.id, addressId: b.addressId }, async q => {
        if (b.addressId && !(await q('select 1 from e911_addresses where id = $1', [b.addressId])).length) throw gone('Address')
        if (b.kind === 'number') {
          // A number is its e164, not a uuid. Waiting: the carrier gets the address, or loses it. Without one before or now, there is nothing to send.
          const r = (await q(`update numbers set e911_address_id = $2, e911_state = case when $2::uuid is null and e911_sent_address is null then null else 'waiting' end, e911_reason = null where e164 = $1 returning e164`, [b.id, b.addressId]))[0]
          if (!r) throw gone('Number'); return { ok: true }
        }
        if (!(await q(`update ${TABLE[b.kind]} set e911_address_id = $2 where id = $1 returning id`, [b.id, b.addressId])).length) throw gone(b.kind === 'office' ? 'Office' : b.kind === 'person' ? 'Person' : 'Phone')
        return { ok: true }
      })
    })
    app.post<{ Body: { version: number } }>('/api/admin/e911/accept', { schema: { body: { type: 'object', additionalProperties: false, required: ['version'], properties: { version: { type: 'integer' } } } } }, async req => {
      const u = me(req); if (req.body.version !== E911_NOTICE.version) throw new Refused('The notice has changed. Reload the page and read it again.')
      return change(u, 'e911_accepted', { version: E911_NOTICE.version, ip: req.ip }, async q => {
        if (!(await q('select 1 from users where id = $1 and owner and active', [u.id])).length) throw new Refused('Only the owner of the company can accept the 911 notice.', 403)
        const t = (await q('select e911_ack_at at, e911_ack_version v, (select name from users where id = e911_ack_by) by from tenants'))[0]; if (t.v === E911_NOTICE.version) return { ok: true, at: t.at, by: t.by } // the first record stays
        await q('update tenants set e911_ack_at = now(), e911_ack_by = $1, e911_ack_version = $2, e911_ack_ip = $3', [u.id, E911_NOTICE.version, req.ip]); return { ok: true }
      })
    })
  })
}
