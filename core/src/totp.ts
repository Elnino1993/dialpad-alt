import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { sha256, token } from './auth.ts'
import type { Person } from './crm.ts'
import type { Db } from './db.ts'

// ---------- codes (RFC 6238, the kind every authenticator app understands)
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
export function base32(b: Buffer) { let bits = '', out = ''; for (const x of b) bits += x.toString(2).padStart(8, '0'); for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)]; return out }
export function codeAt(secret: Buffer, step: number) {
  const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step)); const h = createHmac('sha1', secret).update(m).digest(), o = h[19] & 15
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
export const stepNow = (at = Date.now()) => Math.floor(at / 30_000)
/** Accepts the previous and next code too, because phone clocks drift. */
export function matchStep(secret: Buffer, code: string, at = Date.now()) { const now = stepNow(at); return /^\d{6}$/.test(code) ? [now, now - 1, now + 1].find(s => codeAt(secret, s) === code) : undefined }

/** Secrets are unreadable in a stolen database or backup without the key from the server's env file. */
export class Vault {
  private key: Buffer
  constructor(passphrase: string) { this.key = createHash('sha256').update('switchyard totp:' + passphrase).digest() }
  seal(b: Buffer) { const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', this.key, iv), x = Buffer.concat([c.update(b), c.final()]); return Buffer.concat([iv, c.getAuthTag(), x]).toString('base64') }
  open(s: string) { const b = Buffer.from(s, 'base64'), d = createDecipheriv('aes-256-gcm', this.key, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]) }
}
const recoveryCode = () => Array.from({ length: 10 }, () => 'abcdefghjkmnpqrstuvwxyz23456789'[randomInt(31)]).join('').replace(/(.{5})/, '$1-')
const cleanCode = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')

/** Password was right, the second step is still missing. Lives five minutes and five attempts. */
export class Tickets {
  private m = new Map<string, { userId: string; key: string; until: number; left: number }>()
  /** key: the attempt counter to clear once the whole sign-in succeeds. */
  issue(userId: string, key: string) { for (const [k, v] of this.m) if (v.until < Date.now()) this.m.delete(k); const t = token(); this.m.set(t, { userId, key, until: Date.now() + 300_000, left: 5 }); return t }
  /** Counts the attempt before it is checked. */
  attempt(t: string) { const x = this.m.get(t); if (!x || x.until < Date.now() || x.left-- <= 0) { this.m.delete(t); return null } return x }
  done(t: string) { this.m.delete(t) }
}
export async function verifySecond(db: Db, vault: Vault, userId: string, code: string): Promise<'code' | 'recovery' | null> {
  const t = (await db.system('select * from totp_get($1)', [userId]))[0]; if (!t?.confirmed) return null
  const step = matchStep(vault.open(t.secret), code.replace(/\s/g, ''))
  if (step !== undefined) return (await db.system('select totp_spend($1,$2) ok', [userId, step]))[0].ok ? 'code' : null
  const c = cleanCode(code); return c.length === 10 && (await db.system('select recovery_spend($1,$2) ok', [userId, sha256(c)]))[0].ok ? 'recovery' : null
}

const codeBody = { type: 'object', additionalProperties: false, required: ['code'], properties: { code: { type: 'string', maxLength: 20 } } }
export function totpRoutes(app: FastifyInstance, db: Db, vault: Vault, issuer: string) {
  const me = (r: { user?: Person }) => r.user!, wrong = (reply: { code(n: number): { send(x: object): unknown } }) => reply.code(400).send({ code: 'totp', message: 'This code is not right. Wait for the next one and try again.' })
  const tries = new Map<string, { n: number; until: number }>()
  const tooMany = (id: string) => { const t = tries.get(id), now = Date.now(); if (t && t.until > now) return ++t.n > 8; tries.set(id, { n: 1, until: now + 900_000 }); return false }
  app.post('/api/totp/begin', async (req, reply) => {
    const u = me(req), secret = randomBytes(20)
    if (!(await db.system('select totp_begin($1,$2) ok', [u.id, vault.seal(secret)]))[0]?.ok) return reply.code(409).send({ code: 'totp', message: 'The second step is already on.' })
    const key = base32(secret); return { key, uri: `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(u.email)}?secret=${key}&issuer=${encodeURIComponent(issuer)}` }
  })
  app.post<{ Body: { code: string } }>('/api/totp/confirm', { schema: { body: codeBody } }, async (req, reply) => {
    const u = me(req); if (tooMany(u.id)) return reply.code(429).send({ code: 'wait', message: 'Too many attempts. Try again in 15 minutes.' })
    const t = (await db.system('select * from totp_get($1)', [u.id]))[0], step = t && !t.confirmed ? matchStep(vault.open(t.secret), req.body.code.replace(/\s/g, '')) : undefined; if (step === undefined) return wrong(reply)
    const recovery = Array.from({ length: 8 }, recoveryCode)
    if (!(await db.system('select totp_confirm($1,$2,$3) ok', [u.id, step, recovery.map(c => sha256(cleanCode(c)))]))[0]?.ok) return wrong(reply)
    tries.delete(u.id); await db.tenant(u.tenantId, q => q("insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,'second_step_on',$3)", [u.tenantId, u.id, JSON.stringify({ id: u.id })])); return { recovery }
  })
  // Needs a fresh code, so an unlocked computer is not enough to switch it off.
  app.post<{ Body: { code: string } }>('/api/totp/off', { schema: { body: codeBody } }, async (req, reply) => {
    const u = me(req); if (tooMany(u.id)) return reply.code(429).send({ code: 'wait', message: 'Too many attempts. Try again in 15 minutes.' })
    if ((await db.tenant(u.tenantId, q => q('select require_totp r from tenants')))[0].r) return reply.code(409).send({ code: 'totp', message: 'Your company requires the second step.' })
    if (!await verifySecond(db, vault, u.id, req.body.code)) return wrong(reply)
    tries.delete(u.id); await db.tenant(u.tenantId, async q => { await q('select totp_clear($1)', [u.id]); await q("insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,'second_step_off',$3)", [u.tenantId, u.id, JSON.stringify({ id: u.id })]) }); return { ok: true }
  })
}
