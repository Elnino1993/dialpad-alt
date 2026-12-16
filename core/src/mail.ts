import nodemailer from 'nodemailer'

export interface Mailer { send(to: string, subject: string, text: string): Promise<void> }

export class MemoryMailer implements Mailer {
  sent: { to: string; subject: string; text: string }[] = []
  async send(to: string, subject: string, text: string) { this.sent.push({ to, subject, text }) }
}

// 'log' prints instead of sending, for the stand
export function mailer(url: string, from: string): Mailer {
  if (url === 'log') return { async send(to, subject, text) { console.log(`mail to ${to}: ${subject}\n${text}`) } }
  if (!/^smtps?:\/\//.test(url)) throw new Error('Unsupported MAIL_URL: use log, smtp:// or smtps://')
  // A few kept connections and about 10 mails a second, so a burst of invitations or notices does not trip the mail service's limits.
  const transport = nodemailer.createTransport({ url, pool: true, maxConnections: 3, rateLimit: 10, rateDelta: 1000 })
  return { async send(to, subject, text) { await transport.sendMail({ from, to, subject, text }) } }
}
