import { readFileSync } from 'node:fs'
import type { FastifyInstance } from 'fastify'
import { hashPassword, sha256, token } from '../auth.ts'
import type { Db } from '../db.ts'
import type { Mailer } from '../mail.ts'
import type { Payments, PlanRow } from './payments.ts'

export const SIGNUP_PASSWORD_MIN = 10
const TRIES = 3, HOUR = 3600_000
/** One domain per line. A subdomain of a listed domain is refused too. */
const DISPOSABLE = new Set(readFileSync(new URL('../disposable.txt', import.meta.url), 'utf8').split(/\r?\n/).map(l => l.trim().toLowerCase()).filter(Boolean))
export const disposable = (email: string) => { const parts = email.toLowerCase().split('@').pop()!.split('.'); return parts.some((_, i) => DISPOSABLE.has(parts.slice(i).join('.'))) }

const str = (maxLength: number, minLength = 1) => ({ type: 'string', maxLength, minLength }), t = str(100, 20), words = { ...str(80), pattern: '\\S' }
const body = (required: string[], properties: object) => ({ type: 'object', additionalProperties: false, required, properties })
const email = { type: 'string', maxLength: 200, pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' }
const expired = { code: 'expired', message: 'This link has expired. Sign up again to get a new one.' }
const view = (p: Record<string, any>) => ({ id: p.id, name: p.name, seatCents: p.seat_cents, minutesPerSeat: p.minutes_per_seat, overageCentsPerMin: Number(p.overage_cents_per_min), numberCents: p.number_cents, numbersIncluded: p.numbers_included, trialDays: p.trial_days })

/** Makes the company once Checkout succeeded. A repeated call returns the same company. */
export async function createFromCheckout(db: Db, signupId: string, customer: string, subscription: string): Promise<string> {
  return (await db.system('select signup_company($1,$2,$3) id', [signupId, customer, subscription]))[0].id
}

/** Used without a session: the token in the mailed link is the credential. */
export function signupRoutes(app: FastifyInstance, db: Db, o: { origin: string; pay: Payments | null; mail: Mailer }) {
  const tries = new Map<string, { n: number; until: number }>(), plans = async () => (await db.system('select * from public_plans()')).map(view)
  app.get('/api/plans', plans)
  app.post<{ Body: { email: string; company: string; name: string } }>('/api/signup/start', { schema: { body: body(['email', 'company', 'name'], { email, company: words, name: words }) } }, async (req, reply) => {
    const now = Date.now(), k = tries.get(req.ip)
    if (tries.size > 10_000) for (const [ip, v] of tries) if (v.until < now) tries.delete(ip)
    if (k && k.until > now && k.n >= TRIES) return reply.code(429).send({ code: 'wait', message: 'Too many sign-ups from here. Try again in an hour.' })
    tries.set(req.ip, k && k.until > now ? { n: k.n + 1, until: k.until } : { n: 1, until: now + HOUR })
    if (disposable(req.body.email)) return reply.code(400).send({ code: 'mail', message: 'Use your work email. Throwaway addresses are not accepted.' })
    const link = token(), b = req.body
    // A used address gets the same answer, so nobody learns who is a customer. The mail is not awaited on either path, so the timing looks the same.
    if ((await db.system('select signup_start($1,$2,$3,$4,$5) ok', [b.email, b.company.trim(), b.name.trim(), sha256(link), req.ip]))[0].ok)
      void o.mail.send(b.email, 'Confirm your email to start with Switchyard', `Open this link to set your password and choose a plan:\n\n${o.origin}/start.html#${link}\n\nThe link works for 24 hours. If you did not sign up, ignore this mail.`).catch(e => console.error('signup mail:', e.message))
    return { ok: true }
  })
  app.post<{ Body: { token: string; password: string } }>('/api/signup/confirm', { schema: { body: body(['token', 'password'], { token: t, password: str(200, SIGNUP_PASSWORD_MIN) }) } }, async (req, reply) => {
    const h = sha256(req.body.token), s = (await db.system('select * from signup_lookup($1)', [h]))[0]
    if (!s || s.expired) return reply.code(400).send(expired) // before the slow hashing
    if (!(await db.system('select signup_confirm($1,$2) ok', [h, await hashPassword(req.body.password)]))[0].ok) return reply.code(400).send(expired)
    return { plans: await plans() }
  })
  app.post<{ Body: { token: string; planId: string } }>('/api/signup/checkout', { schema: { body: body(['token', 'planId'], { token: t, planId: { type: 'string', format: 'uuid' } }) } }, async (req, reply) => {
    if (!o.pay) return reply.code(503).send({ code: 'billing-off', message: 'Payments are not set up on this server.' })
    const h = sha256(req.body.token), s = (await db.system('select * from signup_lookup($1)', [h]))[0]
    if (!s || s.expired || !s.confirmed) return reply.code(400).send(expired)
    const c = (await db.system('select * from signup_choose($1,$2)', [h, req.body.planId]))[0]
    if (!c) return reply.code(400).send({ code: 'plan', message: 'This plan is not available. Choose another one.' })
    const plan = c.plan as PlanRow
    try {
      return { url: await o.pay.checkout({ customerEmail: c.email, plan, seats: 1, numbers: 0, trialDays: plan.trial_days, ref: c.id, successUrl: `${o.origin}/start.html?done=1`, cancelUrl: `${o.origin}/start.html#${req.body.token}` }) }
    } catch (e) { console.error('signup checkout:', (e as Error).message); return reply.code(502).send({ code: 'stripe', message: 'The payment page did not open. Try again in a minute.' }) }
  })
}
