import { readFileSync } from 'node:fs'
import { isIPv6 } from 'node:net'
import type { FastifyInstance } from 'fastify'
import { PASSWORD_MIN } from '../admin.ts'
import { hashPassword, sha256, token } from '../auth.ts'
import type { Db } from '../db.ts'
import type { Mailer } from '../mail.ts'
import { acceptedAtSignup, acceptedBody } from '../terms.ts'
import type { Payments, PlanRow } from './payments.ts'

const TRIES = 3, HOUR = 3600_000
/** One domain per line. A subdomain of a listed domain is refused too. */
const DISPOSABLE = new Set(readFileSync(new URL('../disposable.txt', import.meta.url), 'utf8').split(/\r?\n/).map(l => l.trim().toLowerCase()).filter(Boolean))
export const disposable = (email: string) => { const parts = email.toLowerCase().split('@').pop()!.split('.'); return parts.some((_, i) => DISPOSABLE.has(parts.slice(i).join('.'))) }

/** IPv6 clients are counted by their /64, which one household or server usually holds whole. */
export function ipKey(ip: string) {
  if (!isIPv6(ip)) return ip
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip); if (mapped) return mapped[1]
  const [a, b] = ip.split('%')[0].split('::'), head = a ? a.split(':') : [], tail = b ? b.split(':') : []
  const all = b === undefined ? head : [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail]
  return all.slice(0, 4).map(h => parseInt(h, 16).toString(16)).join(':') + '::/64'
}

const str = (maxLength: number, minLength = 1) => ({ type: 'string', maxLength, minLength }), t = str(100, 20), words = { ...str(80), pattern: '\\S' }
const body = (required: string[], properties: object) => ({ type: 'object', additionalProperties: false, required, properties })
const email = { type: 'string', maxLength: 200, pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' }
const expired = { code: 'expired', message: 'This link has expired. Sign up again to get a new one.' }
const view = (p: Record<string, any>) => ({ id: p.id, name: p.name, seatCents: p.seat_cents, minutesPerSeat: p.minutes_per_seat, overageCentsPerMin: Number(p.overage_cents_per_min), numberCents: p.number_cents, numbersIncluded: p.numbers_included, trialDays: p.trial_days })

/** Makes the company once Checkout succeeded, on the plan that session was for. 'same': a repeated event. 'duplicate': no company was made for this payment, so it is to be cancelled and refunded. */
export async function createFromCheckout(db: Db, signupId: string, planId: string, customer: string, subscription: string): Promise<{ tenantId: string | null; outcome: 'created' | 'same' | 'duplicate' }> {
  const r = (await db.system('select * from signup_company($1,$2,$3,$4)', [signupId, planId, customer, subscription]))[0]; return { tenantId: r.tenant, outcome: r.outcome }
}

/** Used without a session: the token in the mailed link is the credential. */
export function signupRoutes(app: FastifyInstance, db: Db, o: { origin: string; pay: Payments | null; mail: Mailer }) {
  const tries = new Map<string, { n: number; until: number }>(), plans = async () => (await db.system('select * from public_plans()')).map(view)
  app.get('/api/plans', plans)
  app.post<{ Body: { email: string; company: string; name: string } }>('/api/signup/start', { schema: { body: body(['email', 'company', 'name'], { email, company: words, name: words }) } }, async (req, reply) => {
    const now = Date.now(), ip = ipKey(req.ip), k = tries.get(ip)
    if (tries.size > 10_000) for (const [x, v] of tries) if (v.until < now) tries.delete(x)
    if (k && k.until > now && k.n >= TRIES) return reply.code(429).send({ code: 'wait', message: 'Too many sign-ups from here. Try again in an hour.' })
    tries.set(ip, k && k.until > now ? { n: k.n + 1, until: k.until } : { n: 1, until: now + HOUR })
    if (disposable(req.body.email)) return reply.code(400).send({ code: 'mail', message: 'Use your work email. Throwaway addresses are not accepted.' })
    const link = token(), b = req.body
    // A used address, or one mailed a moment ago, gets the same answer, so nobody learns who is a customer and nobody floods an inbox. The mail is not awaited on either path, so the timing looks the same.
    if ((await db.system('select signup_start($1,$2,$3,$4,$5) ok', [b.email, b.company.trim(), b.name.trim(), sha256(link), req.ip]))[0].ok)
      void o.mail.send(b.email, 'Confirm your email to start with Switchyard', `Open this link to set your password and choose a plan:\n\n${o.origin}/start.html#${link}\n\nThe link works for 24 hours. If you did not sign up, ignore this mail.`).catch(e => console.error('signup mail:', e.message))
    return { ok: true }
  })
  app.post<{ Body: { token: string; password: string; accepted?: { kind: string; version: number }[] } }>('/api/signup/confirm', { schema: { body: body(['token', 'password'], { token: t, password: str(200, PASSWORD_MIN), accepted: acceptedBody }) } }, async (req, reply) => {
    const h = sha256(req.body.token), s = (await db.system('select * from signup_lookup($1)', [h]))[0]
    if (!s || s.expired) return reply.code(400).send(expired) // before the slow hashing
    const accepted = await acceptedAtSignup(db, req.body.accepted) // the texts in force are accepted before a password is stored
    if (!(await db.system('select signup_confirm($1,$2,$3,$4) ok', [h, await hashPassword(req.body.password), JSON.stringify(accepted), req.ip]))[0].ok) return reply.code(400).send(expired)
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
      return { url: await o.pay.checkout({ customerEmail: c.email, plan, seats: 1, numbers: 0, trialDays: plan.trial_days, ref: c.id, metadata: { signup: c.id, plan: plan.id }, successUrl: `${o.origin}/start.html?done=1`, cancelUrl: `${o.origin}/start.html#${req.body.token}` }) }
    } catch (e) { console.error('signup checkout:', (e as Error).message); return reply.code(502).send({ code: 'stripe', message: 'The payment page did not open. Try again in a minute.' }) }
  })
}
