/**
 * Conference rooms. Admins add and delete them and keep all of them; a room's owner changes their own room, but not who owns it.
 * Everyone in the company sees the list with names and room codes, so they can pass them on. PINs are never shown again after saving.
 */
import { randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Person } from './crm.ts'
import type { Db, Query, Row } from './db.ts'
import type { Calls, RoomAction } from './calls.ts'

export const MAX_ROOMS = 100
/** ROOMS_MAX_MEMBERS: the most people in one room, 2 to 25, which is what the rooms profile in FreeSWITCH allows. Unset means 25. */
export function roomMaxOf(v: string | undefined) { if (v === undefined || v.trim() === '') return 25; const n = Number(v); if (!/^\s*\d+\s*$/.test(v) || n < 2 || n > 25) throw new Error('ROOMS_MAX_MEMBERS must be a whole number from 2 to 25.'); return n }
const derive = (pin: string, salt: Buffer) => new Promise<Buffer>((ok, no) => scrypt(pin, salt, 32, { N: 16384, r: 8, p: 1 }, (e, k) => e ? no(e) : ok(k)))
export async function hashPin(pin: string) { const s = randomBytes(16); return ['scrypt', s.toString('base64'), (await derive(pin, s)).toString('base64')].join('$') }
const NO_SALT = randomBytes(16)
/** Constant time on the hash. With no PIN stored (a room without a host PIN) it takes as long and says no, so the time does not tell whether there is one. */
export async function checkPin(stored: string | null | undefined, typed: string) {
  const [kind, s, k] = (stored ?? '').split('$'), ok = kind === 'scrypt' && !!s && !!k, got = await derive(typed, ok ? Buffer.from(s, 'base64') : NO_SALT), want = ok ? Buffer.from(k, 'base64') : Buffer.alloc(got.length)
  return want.length === got.length && timingSafeEqual(got, want) && ok
}

class Refused extends Error { statusCode: number; constructor(message: string, statusCode = 400) { super(message); this.statusCode = statusCode } }
const uuid = { type: 'string', format: 'uuid' }, idParams = { type: 'object', properties: { id: uuid } }, pin = { type: 'string', pattern: '^[0-9]{4,8}$' }, bool = { type: 'boolean' }
const settings = { name: { type: 'string', minLength: 1, maxLength: 80 }, ownerId: uuid, waitForHost: bool, record: bool, size: { type: 'integer', minimum: 2, maximum: 25 } }
const body = (required: string[], properties: object) => ({ type: 'object', additionalProperties: false, required, properties, minProperties: 1 })
interface Settings { name?: string; ownerId?: string; waitForHost?: boolean; record?: boolean; size?: number }
const ROOM = `select r.id, r.name, r.code, r.owner_id "ownerId", u.name "ownerName", r.wait_for_host "waitForHost", r.record, r.size, r.host_pin_hash is not null "hasHostPin",
  case when r.locked_until > now() then r.locked_until end "lockedUntil" from conference_rooms r join users u on u.id = r.owner_id`
const SAME = 'The host PIN must be different from the guest PIN.'

export function roomRoutes(app: FastifyInstance, db: Db, calls: Calls) {
  const me = (r: { user?: Person }) => r.user!, admin = (u: Person) => u.role === 'admin'
  const audit = (q: Query, u: Person, action: string, detail: object) => q('insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,$3,$4)', [u.tenantId, u.id, action, JSON.stringify(detail)])
  /** One room change at a time per company, so two new codes cannot meet. */
  const lock = (q: Query, u: Person) => q('select pg_advisory_xact_lock(hashtext($1))', ['rooms:' + u.tenantId])
  const room = async (q: Query, u: Person, id: string, mayOwner = true): Promise<Row> => {
    const r = (await q('select id, name, owner_id, guest_pin_hash, host_pin_hash from conference_rooms where id = $1 for update', [id]))[0]; if (!r) throw new Refused('Room not found.', 404)
    if (!admin(u) && !(mayOwner && r.owner_id === u.id)) throw new Refused(mayOwner ? 'Only admins and the room’s owner can change this room.' : 'Only admins can do this.', 403); return r
  }
  const owner = async (q: Query, id?: string) => { if (id && !(await q('select 1 from users where id = $1 and active', [id])).length) throw new Refused('This person is not in the company.', 404) }
  const freeCode = async (q: Query) => { for (let i = 0; i < 50; i++) { const c = String(randomInt(100_000, 1_000_000)); if (!(await q('select 1 from conference_rooms where code = $1', [c])).length) return c } throw new Refused('No free room number was found. Try again.', 409) }
  const name = (s?: string) => { const n = s?.trim(); if (s !== undefined && !n) throw new Refused('Give the room a name.'); return n }

  app.get('/api/rooms', async req => {
    const u = me(req); return db.tenant(u.tenantId, async q => ({
      rooms: (await q(ROOM + ' order by r.name, r.id')).map(r => ({ ...r, mayEdit: admin(u) || r.ownerId === u.id, live: calls.roomLive(u, { id: r.id, owner_id: r.ownerId }) })), admin: admin(u), max: MAX_ROOMS,
      people: admin(u) ? await q('select id, name from users where active order by name') : [],
    }))
  })
  app.post<{ Body: Settings & { guestPin: string; hostPin?: string | null } }>('/api/rooms', { schema: { body: body(['name', 'ownerId', 'guestPin'], { ...settings, guestPin: pin, hostPin: { anyOf: [pin, { type: 'null' }] } }) } }, async req => {
    const u = me(req), b = req.body; if (!admin(u)) throw new Refused('Only admins can add rooms.', 403)
    const n = name(b.name); if (b.hostPin === b.guestPin) throw new Refused(SAME)
    const guest = await hashPin(b.guestPin), host = b.hostPin ? await hashPin(b.hostPin) : null
    return db.tenant(u.tenantId, async q => {
      await lock(q, u); await owner(q, b.ownerId)
      if ((await q('select count(*)::int n from conference_rooms'))[0].n >= MAX_ROOMS) throw new Refused(`A company can have up to ${MAX_ROOMS} rooms. Delete one first.`, 409)
      const r = (await q('insert into conference_rooms (tenant_id, name, owner_id, code, guest_pin_hash, host_pin_hash, wait_for_host, record, size) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id, code',
        [u.tenantId, n, b.ownerId, await freeCode(q), guest, host, b.waitForHost ?? false, b.record ?? false, b.size ?? 10]))[0]
      await audit(q, u, 'room_added', { id: r.id, name: n }); return r
    })
  })
  app.patch<{ Params: { id: string }; Body: Settings }>('/api/rooms/:id', { schema: { params: idParams, body: body([], settings) } }, async req => {
    const u = me(req), b = req.body, n = name(b.name)
    return db.tenant(u.tenantId, async q => {
      const r = await room(q, u, req.params.id); if (b.ownerId && b.ownerId !== r.owner_id && !admin(u)) throw new Refused('Only admins can give a room to someone else.', 403); if (b.ownerId !== r.owner_id) await owner(q, b.ownerId)
      await q('update conference_rooms set name = coalesce($2, name), owner_id = coalesce($3, owner_id), wait_for_host = coalesce($4, wait_for_host), record = coalesce($5, record), size = coalesce($6, size) where id = $1', [r.id, n ?? null, b.ownerId ?? null, b.waitForHost ?? null, b.record ?? null, b.size ?? null])
      await audit(q, u, 'room_changed', { id: r.id, ...b, name: n ?? r.name }); return { ok: true }
    })
  })
  app.delete<{ Params: { id: string } }>('/api/rooms/:id', { schema: { params: idParams } }, async req => {
    const u = me(req); await db.tenant(u.tenantId, async q => { const r = await room(q, u, req.params.id, false); await q('delete from conference_rooms where id = $1', [r.id]); await audit(q, u, 'room_deleted', { id: r.id, name: r.name }) })
    await calls.endRoom(u.tenantId, req.params.id, 'ROOM_DELETED'); return { ok: true } // its calls and recording keep their rows, without the room
  })
  // Who knew the old room number can no longer dial into the room.
  app.post<{ Params: { id: string } }>('/api/rooms/:id/code', { schema: { params: idParams } }, async req => {
    const u = me(req); return db.tenant(u.tenantId, async q => { await lock(q, u); const r = await room(q, u, req.params.id), code = await freeCode(q); await q('update conference_rooms set code = $2 where id = $1', [r.id, code]); await audit(q, u, 'room_code_changed', { id: r.id, name: r.name }); return { code } })
  })
  /** hostPin null takes the host PIN away. A new guest PIN also ends a dial-in lock and forgets the wrong PINs counted so far: guesses at the old one no longer matter. */
  app.put<{ Params: { id: string }; Body: { guestPin?: string; hostPin?: string | null } }>('/api/rooms/:id/pins', { schema: { params: idParams, body: body([], { guestPin: pin, hostPin: { anyOf: [pin, { type: 'null' }] } }) } }, async req => {
    const u = me(req), b = req.body; if (b.guestPin && b.guestPin === b.hostPin) throw new Refused(SAME)
    const guest = b.guestPin ? await hashPin(b.guestPin) : null, host = b.hostPin ? await hashPin(b.hostPin) : null // before the row is locked: hashing is slow on purpose
    return db.tenant(u.tenantId, async q => {
      const r = await room(q, u, req.params.id)
      if ((b.hostPin && !b.guestPin && await checkPin(r.guest_pin_hash, b.hostPin)) || (b.guestPin && b.hostPin === undefined && await checkPin(r.host_pin_hash, b.guestPin))) throw new Refused(SAME)
      await q('update conference_rooms set guest_pin_hash = coalesce($2, guest_pin_hash), host_pin_hash = case when $3 then $4 else host_pin_hash end, locked_until = case when $2 is null then locked_until end where id = $1', [r.id, guest, b.hostPin !== undefined, host])
      if (guest) await q('delete from room_pin_failures where room_id = $1', [r.id])
      await audit(q, u, 'room_pins_changed', { id: r.id, name: r.name, ...(b.guestPin ? { guest: 'set' } : {}), ...(b.hostPin !== undefined ? { host: b.hostPin ? 'set' : 'removed' } : {}) }); return { ok: true }
    })
  })

  // ---------- in a meeting. Rooms of another company are not found.
  const inUse = (u: Person, id: string) => db.tenant(u.tenantId, async q => {
    const r = (await q('select id, name, owner_id, record, wait_for_host, size from conference_rooms where id = $1', [id]))[0]; if (!r) throw new Refused('Room not found.', 404)
    return { r, off: (await q('select suspended_at is not null or closed_at is not null off from tenants'))[0].off as boolean }
  })
  /** Anyone of the company joins through their browser phone, without a PIN. The room's owner and the admins join as hosts. */
  app.post<{ Params: { id: string } }>('/api/rooms/:id/join', { schema: { params: idParams } }, async req => {
    const u = me(req), { r, off } = await inUse(u, req.params.id); if (off) throw new Refused('Your company’s access is paused.', 403)
    const host = admin(u) || r.owner_id === u.id, joined = await calls.joinRoom(u, r, host)
    await db.tenant(u.tenantId, q => audit(q, u, 'room_joined', { id: r.id, name: r.name, host })); return { ...joined, host }
  })
  app.post<{ Params: { id: string } }>('/api/rooms/:id/leave', { schema: { params: idParams } }, async req => { const u = me(req); await inUse(u, req.params.id); await calls.quitRoom(u.id, req.params.id); return { ok: true } })
  /** Host controls: the room's owner, the admins, and whoever joined from the app as a host. Guests may only leave. */
  app.post<{ Params: { id: string }; Body: { action: RoomAction; key?: string } }>('/api/rooms/:id/control', { schema: { params: idParams, body: { type: 'object', additionalProperties: false, required: ['action'], properties: { action: { enum: ['mute', 'unmute', 'mute-others', 'remove', 'lock', 'unlock', 'end'] }, key: { type: 'string', pattern: '^[0-9a-f]{8}$' } } } } }, async req => {
    const u = me(req), { r } = await inUse(u, req.params.id), b = req.body
    if (!admin(u) && r.owner_id !== u.id && !calls.roomHost(u.tenantId, r.id, u.id)) throw new Refused('Only hosts can change the meeting.', 403)
    if (['mute', 'unmute', 'remove'].includes(b.action) && !b.key) throw new Refused('Choose a person.')
    const who = await calls.roomAct(u, r.id, b.action, b.key)
    await db.tenant(u.tenantId, q => audit(q, u, 'room_controlled', { id: r.id, name: r.name, action: b.action, ...(who ? { member: who } : {}) })); return { ok: true }
  })
  app.get<{ Params: { id: string } }>('/api/rooms/:id/recordings', { schema: { params: idParams } }, async req => {
    const u = me(req); return db.tenant(u.tenantId, async q => {
      const r = (await q('select id, owner_id from conference_rooms where id = $1', [req.params.id]))[0]; if (!r) throw new Refused('Room not found.', 404)
      if (!admin(u) && r.owner_id !== u.id) throw new Refused('Only admins and the room’s owner can hear its recordings.', 403)
      return { recordings: await q('select id, started_at "startedAt", ended_at "endedAt" from room_recordings where room_id = $1 and ended_at is not null order by started_at desc limit 200', [r.id]) }
    })
  })
}
