/** Amounts arrive in cents. Prices per minute may have fractions of a cent. */
export const dollars = (cents: number) => '$' + (cents / 100).toFixed(2)
export const perMin = (cents: number) => { const s = (cents / 100).toFixed(5).replace(/0+$/, ''); return '$' + s + '0'.repeat(Math.max(0, 2 - (s.split('.')[1]?.length ?? 0))) + '/min' }
export const day = (iso: string | number | Date) => new Date(iso).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
/** Payment fails, then outgoing calls stop after this many days. */
export const HOLD_DAYS = 7
export const holdDate = (failedAt: string) => new Date(Date.parse(failedAt) + HOLD_DAYS * 864e5)
export interface PlanInfo { id: string; name: string; seatCents: number; minutesPerSeat: number; overageCentsPerMin: number; numberCents: number; numbersIncluded: number; trialDays: number; aiCentsPerMin?: number | null }
export function planLines(p: PlanInfo, trial = true) {
  return [`${dollars(p.seatCents)} per person a month, with ${p.minutesPerSeat.toLocaleString('en-US')} minutes each`, `Extra minutes ${perMin(p.overageCentsPerMin)}`, `${dollars(p.numberCents)} per phone number a month${p.numbersIncluded ? `, ${p.numbersIncluded} included` : ''}`, ...(trial && p.trialDays ? [`${p.trialDays} days free to start`] : [])]
}
