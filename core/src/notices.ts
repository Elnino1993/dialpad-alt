import { contactName } from './crm.ts'
import type { Db } from './db.ts'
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

/** What a missed-call or voicemail mail says about the call. */
export interface CallNotice { id: string; caller: string; line: string; dept: string | null; at: string }
const OFF = `You get this mail because mail about missed calls is on in your ${PRODUCT} account. To turn it off, open My settings, then Notifications, and switch off "Mail me about missed calls and voicemails".`
const facts = (n: CallNotice) => `Number called: ${n.line}${n.dept ? `, ${n.dept}` : ''}\nTime: ${n.at}`
const seconds = (s: number) => { const m = Math.floor(s / 60), r = s % 60, part = (k: number, w: string) => `${k} ${w}${k === 1 ? '' : 's'}`; return m ? `${part(m, 'minute')}${r ? ' ' + part(r, 'second') : ''}` : part(r, 'second') }

export function missedMail(mail: Mailer, origin: string, to: { email: string; name: string }, n: CallNotice): Promise<void> {
  return mail.send(to.email, `Missed call from ${n.caller}`, `Hi ${to.name},\n\nA call from ${n.caller} was not answered.\n${facts(n)}\n\nOpen the call:\n${origin}/app.html#/history/${n.id}\n\n${OFF}`)
}
/** said: the start of the transcript when it is already done. It rarely is at the moment the call ends. */
export function voicemailMail(mail: Mailer, origin: string, to: { email: string; name: string }, n: CallNotice, secs: number, said: string | null): Promise<void> {
  return mail.send(to.email, `New voicemail from ${n.caller}`, `Hi ${to.name},\n\n${n.caller} left a voicemail. The message is ${seconds(secs)} long.\n${facts(n)}${said ? `\n\nIt begins:\n"${said}"` : ''}\n\nListen to it:\n${origin}/app.html#/history/${n.id}\n\n${OFF}`)
}

const HOUR = 3600_000, CAP = 20
/**
 * Listens to the end of every call. Incoming calls that ended missed, abandoned or in voicemail are mailed to the person they were for,
 * or to the members of the department, if they have the switch on. Not mailed: a hang-up within 5 seconds, and a hand-over the customer left before it was done.
 * At most 20 mails per person in an hour, counted in memory, so a restart starts the count again.
 */
export function missedNotices(db: Db, mail: Mailer, origin: string) {
  const recent = new Map<string, number[]>(), told = new Set<string>()
  const room = (userId: string) => {
    const now = Date.now(), times = (recent.get(userId) ?? []).filter(x => x > now - HOUR)
    if (times.length >= CAP) { if (!told.has(userId)) console.warn(`notices: person ${userId} got ${CAP} mails in an hour, more are dropped`); told.add(userId); recent.set(userId, times); return false }
    told.delete(userId); times.push(now); recent.set(userId, times); return true
  }
  const notify = async (tenantId: string, callId: string, status: string, secs: number) => {
    const found = await db.tenant(tenantId, async q => {
      const c = (await q(`select k.id, k.customer, k.line, k.direct_user_id, k.department_id, k.user_id, k.started_at, o.name contact, d.name dept, n.tz,
        (select left(x.body, 300) from transcripts x where x.call_id = k.id and x.status = 'done' and x.body <> '') said
        from calls k join tenants n on n.id = k.tenant_id left join contacts o on o.phone = k.customer left join departments d on d.id = k.department_id where k.id = $1 and k.direction = 'in' and not k.room_line
        and not (k.status = 'abandoned' and (k.ended_at < k.started_at + interval '5 seconds' or k.hangup_cause = 'GONE_BEFORE_HANDOVER'))`, [callId]))[0]
      if (!c) return null
      // The person the call was for; otherwise everyone in its department; otherwise the one person it rang.
      const who = c.direct_user_id ? ['u.id = $1', c.direct_user_id] : c.department_id ? ['u.id in (select user_id from department_members where department_id = $1)', c.department_id] : c.user_id ? ['u.id = $1', c.user_id] : null
      return who && { c, to: await q(`select u.id, u.email, u.name from users u where u.active and u.mail_missed and ${who[0]}`, [who[1]]) }
    })
    if (!found?.to.length) return
    const { c } = found, number = contactName(c.customer), caller = c.contact && c.contact !== number ? `${c.contact}, ${number}` : number
    const n: CallNotice = { id: c.id, caller, line: contactName(c.line), dept: c.direct_user_id ? null : c.dept, at: new Intl.DateTimeFormat('en-US', { timeZone: c.tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(c.started_at)) }
    // One after another, so a large department is not a burst. A failed mail does not stop the rest.
    for (const u of found.to) { const to = { email: u.email as string, name: u.name as string }; if (room(u.id)) await (status === 'voicemail' ? voicemailMail(mail, origin, to, n, secs, c.said) : missedMail(mail, origin, to, n)).catch(e => console.error('missed call mail:', e.message)) }
  }
  return (tenantId: string, callId: string, status: string, secs = 0) => { if (['missed', 'abandoned', 'voicemail'].includes(status)) sendLater('missed call mail', () => notify(tenantId, callId, status, secs)) }
}
