/** Pure checks run before every outgoing call. Server-side and not bypassable from the browser. */
const set = (s: string) => new Set(s.trim().split(/\s+/))
// +1 is shared with Canada, the Caribbean and US territories. Calls there cost more and are a classic fraud target.
// Review against the carrier's rate deck before going live; new area codes appear every year.
const CANADA = set('204 226 236 249 250 257 263 289 306 343 354 365 367 368 382 387 403 416 418 428 431 437 438 450 460 468 474 506 514 519 537 548 568 579 581 584 587 604 613 639 647 672 683 705 709 742 753 778 780 782 807 819 825 867 873 879 902 905 942')
const OFFSHORE = set('242 246 264 268 284 340 345 441 473 649 658 664 670 671 684 721 758 767 784 787 809 829 849 868 869 876 939')
const SPECIAL = set('500 521 522 523 524 525 526 527 528 529 532 533 535 538 542 543 544 545 546 547 549 550 552 553 554 555 556 558 566 569 577 578 588 589 600 622 633 644 655 677 688 700 710 900')

export function normalize(input: string): string | null {
  if (!/^[\d ()+.\-]+$/.test(input)) return null
  const d = input.replace(/\D/g, ''), n = d.length === 11 && d[0] === '1' ? d.slice(1) : d
  if (input.trim().startsWith('+') && !/^\+\s*1/.test(input.trim())) return null
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(n) ? '+1' + n : null
}
export const isEmergency = (input: string) => ['911', '112', '1911'].includes(input.replace(/\D/g, ''))
export function destination(e164: string): 'ok' | 'canada' | 'offshore' | 'premium' {
  const a = e164.slice(2, 5), x = e164.slice(5, 8)
  return CANADA.has(a) ? 'canada' : OFFSHORE.has(a) ? 'offshore' : SPECIAL.has(a) || /^.11$/.test(a) || x === '976' || /^.11$/.test(x) ? 'premium' : 'ok'
}
const hourIn = (tz: string, at: Date) => Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: tz }).format(at))
/** Unknown time zone: the hour must be allowed on both coasts. Alaska and Hawaii need a known zone. */
export const withinHours = (tz: string | null, at = new Date(), from = 8, to = 21) => (tz ? [tz] : ['America/New_York', 'America/Los_Angeles']).every(z => { const h = hourIn(z, at); return h >= from && h < to })
const hourName = (h: number) => `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`

export const OUT_RATE = 0.004, IN_RATE = 0.0012
export const cost = (seconds: number, dir: 'in' | 'out') => seconds > 0 ? Math.ceil(seconds / 60) * (dir === 'out' ? OUT_RATE : IN_RATE) : 0

export interface Guard { enabled: boolean; activeCalls: number; maxCalls: number; userBusy: boolean; lastMinute: number; maxPerMinute: number; spentToday: number; maxSpend: number; dnc: boolean; tz: string | null; overrideHours: boolean; at?: Date; /** The company's own calling hours, inside 8 to 21. */ from?: number; to?: number; /** Calls placed to this customer lately, and how many are allowed. */ attempts?: number; maxAttempts?: number | null }
export type Refusal = { code: string; message: string }
export function refuse(e164: string, g: Guard): Refusal | null {
  const no = (code: string, message: string): Refusal => ({ code, message }), d = destination(e164)
  if (!g.enabled) return no('disabled', 'Outgoing calls are switched off for this company.')
  if (d !== 'ok') return no('destination', d === 'premium' ? 'Premium and special numbers are blocked.' : 'Only calls inside the United States are allowed.')
  if (g.dnc) return no('dnc', 'This number is on the do-not-call list.')
  if (!g.overrideHours && !withinHours(g.tz, g.at, g.from, g.to)) { const span = `${hourName(g.from ?? 8)} to ${hourName(g.to ?? 21)}`; return no('hours', g.tz ? `It is outside ${span} for this customer.` : `We do not know this customer’s time zone, and it is outside ${span} on one of the coasts.`) }
  if (g.maxAttempts && (g.attempts ?? 0) >= g.maxAttempts) return no('attempts', `This customer was already called ${g.attempts} ${g.attempts === 1 ? 'time' : 'times'} in 24 hours. Your company allows ${g.maxAttempts}.`)
  if (g.userBusy) return no('busy', 'Finish the current call first.')
  if (g.activeCalls >= g.maxCalls) return no('concurrency', 'All lines are in use. Try again in a moment.')
  if (g.lastMinute >= g.maxPerMinute) return no('rate', 'Too many calls in the last minute. Wait a moment.')
  if (g.spentToday >= g.maxSpend) return no('spend', 'The daily spending limit is reached. An admin can raise it.')
  return null
}

export type Hours = ([string, string] | null)[] | null
export interface Holiday { date: string; yearly: boolean }
/** Opening hours follow the company's own clock, including daylight saving time. Closing time itself is already closed. */
export function isOpen(hours: Hours, holidays: Holiday[], tz: string, at = new Date()): boolean {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map(x => [x.type, x.value]))
  if (holidays.some(h => h.date === `${p.year}-${p.month}-${p.day}` || (h.yearly && h.date.slice(5) === `${p.month}-${p.day}`))) return false
  if (!hours) return true
  const day = hours[['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday)], now = `${p.hour}:${p.minute}`
  return !!day && now >= day[0] && now < day[1]
}
