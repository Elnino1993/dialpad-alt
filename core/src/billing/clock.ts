import type { Db } from '../db.ts'
import type { Mailer } from '../mail.ts'
import type { Payments } from './payments.ts'

const day = (d: Date) => d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
/** A mail that fails is logged: what the clock changed stays changed. */
const tell = (mail: Mailer, to: string | null | undefined, subject: string, text: string) => to ? mail.send(to, subject, text).catch(e => console.error('billing mail:', e.message)) : undefined

/** Runs every hour, and from the command line. Without Stripe (`pay` null) it still holds, pauses and graduates, but leaves the counts alone. */
export async function billingClock(db: Db, pay: Payments | null, mail: Mailer, now = new Date()): Promise<{ held: number; suspended: number; graduated: number; synced: number }> {
  // Pausing first: a company 30 days late is paused at once, without a hold mail just before.
  const suspended = await db.system('select * from billing_clock_suspend($1)', [now])
  for (const s of suspended) await tell(mail, s.email, 'Your company is paused',
    `${s.name} is paused because the payment is 30 days overdue. Calls and sign-in are stopped. Only the owner and admins can sign in, to pay. Open Billing to pay, and everything comes back at once.`)
  const held = await db.system('select * from billing_clock_hold($1)', [now])
  for (const h of held) await tell(mail, h.email, 'Outgoing calls are stopped',
    `The payment for ${h.name} is overdue. Outgoing calls are stopped. Incoming calls still work. If it is not paid, the company will be paused on ${day(new Date(h.pause_on))}. Open Billing to pay.`)
  const graduated = (await db.system('select billing_clock_graduate($1) n', [now]))[0].n as number
  const operator = process.env.OPERATOR_MAIL
  for (const w of await db.system('select * from billing_clock_suspicious($1)', [now])) await tell(mail, operator, `New company to check: ${w.name}`,
    `${w.name} is new and looks unusual. In the last hour: ${w.short_calls} outgoing calls shorter than 10 seconds. Spent in the last 24 hours: $${Number(w.spent).toFixed(2)}.`)
  let synced = 0
  if (pay) for (const q of await db.system('select * from billing_quantities()')) {
    try { await pay.setQuantities(q.subscription, q.seats, q.numbers); await db.system('select billing_quantities_sent($1,$2,$3)', [q.tenant, q.seats, q.numbers]); synced++ } catch (e) { console.error('billing quantities:', (e as Error).message) }
  }
  return { held: held.length, suspended: suspended.length, graduated, synced }
}
