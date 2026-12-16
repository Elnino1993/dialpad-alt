import type { FastifyInstance } from 'fastify'
import { PASSWORD_MIN } from './admin.ts'
import { hashPassword, sha256, token } from './auth.ts'
import { ipKey } from './billing/signup.ts'
import type { Db } from './db.ts'
import type { Mailer } from './mail.ts'
import { resetMail, sendLater } from './notices.ts'

const HOUR = 3600_000, TRIES = 5
const str = (maxLength: number, minLength = 0) => ({ type: 'string', maxLength, minLength })
const body = (required: string[], properties: object) => ({ type: 'object', additionalProperties: false, required, properties })

/** Used without a session. Whether an address has an account is never told: the answer and its timing are the same. */
export function resetRoutes(app: FastifyInstance, db: Db, mail: Mailer, origin: string, kick: (userId: string) => void) {
  const tries = new Map<string, { n: number; until: number }>()
  app.post<{ Body: { email: string } }>('/api/password/forgot', { schema: { body: body(['email'], { email: str(200) }) } }, async (req, reply) => {
    const now = Date.now(), ip = ipKey(req.ip), k = tries.get(ip)
    if (tries.size > 10_000) for (const [x, v] of tries) if (v.until < now) tries.delete(x)
    if (k && k.until > now && k.n >= TRIES) return reply.code(429).send({ code: 'wait', message: 'Too many requests from here. Try again in an hour.' })
    tries.set(ip, k && k.until > now ? { n: k.n + 1, until: k.until } : { n: 1, until: now + HOUR })
    const t = token(), to = (await db.system('select reset_start($1,$2,$3) m', [req.body.email.trim(), sha256(t), req.ip]))[0].m as string | null
    if (to) sendLater('reset mail', () => resetMail(mail, origin, to, t))
    return { ok: true }
  })
  app.post<{ Body: { token: string; password: string } }>('/api/password/reset', { schema: { body: body(['token', 'password'], { token: str(100, 20), password: str(200, PASSWORD_MIN) }) } }, async (req, reply) => {
    const h = sha256(req.body.token), expired = () => reply.code(410).send({ code: 'expired', message: 'This link has expired or was already used. Ask for a new one on the sign-in page.' })
    const userId = (await db.system('select reset_check($1) u', [h]))[0].u as string | null
    if (!userId) return expired() // before the slow hashing
    if (!(await db.system('select reset_use($1,$2) ok', [h, await hashPassword(req.body.password)]))[0].ok) return expired()
    kick(userId); return { ok: true }
  })
}
