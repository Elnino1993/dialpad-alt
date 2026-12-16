import type { Mailer } from './mail.ts'

export const PRODUCT = 'Switchyard'

/** The link works once and is shown in the mail only. The page address is the same one the admin screens build. */
export function inviteMail(mail: Mailer, origin: string, to: { email: string; name: string }, company: string, token: string, hours: number): Promise<void> {
  return mail.send(to.email, `Your ${PRODUCT} invitation`, `Hi ${to.name},\n\n${company} has invited you to ${PRODUCT}. Open this link to choose your password:\n\n${origin}/app.html#/invite/${token}\n\nThe link works once and expires in ${hours} hours. If you were not expecting this, ignore this mail.`)
}

/** Sent only to an address that has an account, so the text can say so plainly. */
export function resetMail(mail: Mailer, origin: string, to: string, token: string): Promise<void> {
  return mail.send(to, `Reset your ${PRODUCT} password`, `Hi,\n\nSomeone asked to reset the password of your ${PRODUCT} account. Open this link to choose a new one:\n\n${origin}/app.html#/reset/${token}\n\nThe link works once and expires in 1 hour. Using it signs you out everywhere. If you did not ask for this, ignore this mail: your password stays the same.`)
}

/** Runs after the answer is on its way. A failure is logged and changes nothing. */
export function sendLater(what: string, job: () => Promise<void>): void { void job().catch(e => console.error(`${what}:`, e.message)) }
