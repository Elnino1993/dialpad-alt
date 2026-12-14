export const fmtPhone = (n: string) => { const d = n.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : n }
export const toE164 = (n: string) => { const d = n.replace(/\D/g, ''); return d.length === 10 ? '+1' + d : d.length === 11 && d[0] === '1' ? '+' + d : '' }
export const fmtDur = (s: number) => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}` }
export const fmtHours = (s: number) => { const m = Math.round(s / 60); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m` }
export const ago = (t: number) => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'now' : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d` }
/** Company time. Comes from company settings once there is a backend. */
export const TZ = 'America/New_York'
export const clock = (t: number, tz?: string) => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz || TZ })
export const day = (t: number) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: TZ })
export const dayKey = (t: number) => new Date(t).toLocaleDateString('en-CA', { timeZone: TZ })
export const weekday = (t: number) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(new Date(t).toLocaleDateString('en-US', { weekday: 'short', timeZone: TZ }))
export const dayTime = (t: number) => `${day(t)}, ${clock(t)}`
export const hourIn = (tz: string, t = Date.now()) => Number(new Date(t).toLocaleString('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: tz || TZ }))
/** Until someone types a name, a customer is called by their number. */
export const unnamed = (n: string) => /^[+(\d]/.test(n)
export const firstName = (n: string, fallback = n) => unnamed(n) || n === 'Hidden number' ? fallback : n.split(' ')[0]
export const initials = (n: string) => unnamed(n) ? '#' : n.split(/\s+/).map(x => x[0]).slice(0, 2).join('').toUpperCase()
/** UI hint only. The call service must enforce DNC, hours and spend limits again on the server. */
export const callBlock = (c: { dnc: boolean; tz: string; name: string }): { hard: boolean; why: string } | null => {
  if (c.dnc) return { hard: true, why: `${c.name} is on the do-not-call list.` }
  if (!c.tz) return [TZ, 'America/Los_Angeles'].every(z => hourIn(z) >= 8 && hourIn(z) < 21) ? null : { hard: false, why: `We do not know ${c.name}’s time zone, and it is outside 8 AM to 9 PM on one of the coasts.` }
  const h = hourIn(c.tz)
  return h < 8 || h >= 21 ? { hard: false, why: `It is ${clock(Date.now(), c.tz)} where ${firstName(c.name, 'this customer')} lives. Sales calls are allowed from 8 AM to 9 PM local time.` } : null
}
const csvCell = (v: unknown) => { let s = String(v ?? ''); if (/^[=+\-@\t]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"` }
export function downloadCsv(name: string, head: string[], rows: unknown[][]) {
  const a = document.createElement('a'), url = URL.createObjectURL(new Blob(['﻿' + [head, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv' }))
  a.href = url; a.download = name + '.csv'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000)
}
