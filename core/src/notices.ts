import type { Mailer } from './mail.ts'

export const PRODUCT = 'Switchyard'

/** The link works once and is shown in the mail only. The page address is the same one the admin screens build. */
export function inviteMail(mail: Mailer, origin: string, to: { email: string; name: string }, company: string, token: string, hours: number): Promise<void> {
  return mail.send(to.email, `Your ${PRODUCT} invitation`, `Hi ${to.name},\n\n${company} has invited you to ${PRODUCT}. Open this link to choose your password:\n\n${origin}/app.html#/invite/${token}\n\nThe link works once and expires in ${hours} hours. If you were not expecting this, ignore this mail.`)
}

/** Runs after the answer is on its way. A failure is logged and changes nothing. */
export function sendLater(what: string, job: () => Promise<void>): void { void job().catch(e => console.error(`${what}:`, e.message)) }
