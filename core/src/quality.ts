import type { Db, Query, Row } from './db.ts'
import type { Headers } from './esl.ts'

/** MOS on the usual 1–5 scale. Packet loss in percent (measured by the browser only) lowers a side however good its MOS looks. Calls with less talk than shortSeconds are not judged. */
export const QUALITY = {
  good: 4.0, noise: 3.6, lossNoise: 3, lossPoor: 8, shortSeconds: 10,
  grades: { good: 'Good', noise: 'Some noise', poor: 'Poor', short: 'Too short to judge' },
  faults: { agent: 'Your connection', customer: 'Customer or carrier', both: 'Both sides' },
} as const
export type Grade = 'good' | 'noise' | 'poor'
export type Fault = 'agent' | 'customer' | 'both'
export type Side = 'customer' | 'agent' | 'third' | 'client'
export interface LegQuality { mos: number | null; lossPct: number | null; jitterMs: number | null; rttMs: number | null; codec: string | null; packets: number | null }

const RANK: Grade[] = ['good', 'noise', 'poor']
/** Without a MOS (some codecs do not report one) the loss alone decides; with neither there is nothing to judge. */
export function grade(mos: number | null, lossPct: number | null): Grade | null {
  if (mos === null && lossPct === null) return null
  const byMos: Grade = mos === null ? 'good' : mos >= QUALITY.good ? 'good' : mos >= QUALITY.noise ? 'noise' : 'poor'
  const byLoss: Grade = lossPct === null ? 'good' : lossPct >= QUALITY.lossPoor ? 'poor' : lossPct >= QUALITY.lossNoise ? 'noise' : 'good'
  return RANK[Math.max(RANK.indexOf(byMos), RANK.indexOf(byLoss))]
}

const num = (v: string | undefined, max: number) => { if (v === undefined || v.trim() === '') return null; const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : null }
const round = (n: number) => Math.round(n * 100) / 100
/**
 * What FreeSWITCH measured on a leg it received sound on, judged by its MOS alone: FreeSWITCH already folds loss and jitter into it.
 * Its skip count and jitter variance are not kept, the variance is not in milliseconds. Loss and jitter come only from the browser (side 'client').
 * null for a leg without a usable MOS: unanswered, closed before any packet came, or a codec that reports none.
 * The meaning of these variables is taken from FreeSWITCH's documentation; check it against a real hangup event on the stand.
 */
export function parseLeg(h: Headers): LegQuality | null {
  const packets = num(h['variable_rtp_audio_in_packet_count'], 2 ** 31 - 1), mos = num(h['variable_rtp_audio_in_mos'], 99)
  if (!packets || mos === null || mos < 1 || mos > 5) return null // without packets any MOS is a default, not a measurement
  return { mos: round(mos), lossPct: null, jitterMs: null, rttMs: null, codec: h['variable_rtp_use_codec_name']?.trim().slice(0, 40) || null, packets: Math.round(packets) }
}

/** Fire and forget: a failed write is logged and never disturbs the call. */
export function saveLeg(db: Db, at: { tenantId: string; callId: string; side: Side; userId?: string | null }, q: LegQuality) {
  return db.tenant(at.tenantId, x => x('insert into call_quality (tenant_id, call_id, side, user_id, mos, loss_pct, jitter_ms, rtt_ms, codec, packets) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
    [at.tenantId, at.callId, at.side, at.userId ?? null, q.mos, q.lossPct, q.jitterMs, q.rttMs, q.codec, q.packets])).catch(e => console.error('call quality:', (e as Error).message))
}

export interface QualityRow { side: Side; mos: number | string | null; loss_pct: number | string | null }
/**
 * The call's grade is its worst side. The fault looks only at the person's connection (their leg and their browser) and the customer's;
 * the customer is blamed only when the person's side was measured too, otherwise nothing says it was not both.
 * null when nothing was measured; 'short' when the talk was too short to judge.
 */
export function verdict(rows: QualityRow[], talkSeconds: number | null): { grade: Grade | 'short'; fault: Fault | null } | null {
  const graded = rows.map(r => ({ side: r.side, g: grade(r.mos === null ? null : Number(r.mos), r.loss_pct === null ? null : Number(r.loss_pct)) })).filter(r => r.g)
  if (!graded.length) return null
  if (talkSeconds === null || talkSeconds < QUALITY.shortSeconds) return { grade: 'short', fault: null }
  const worst = RANK[Math.max(...graded.map(r => RANK.indexOf(r.g!)))]
  const mine: Side[] = ['agent', 'client'], poor = (sides: Side[]) => graded.some(r => sides.includes(r.side) && r.g === 'poor')
  const agent = poor(mine), customer = poor(['customer']) && graded.some(r => mine.includes(r.side))
  return { grade: worst, fault: agent && customer ? 'both' : agent ? 'agent' : customer ? 'customer' : null }
}

export interface CallQuality { grade: Grade | 'short'; label: string; fault: Fault | null; faultLabel: string | null; sides: { side: Side; userId: string | null; mos: number | null; lossPct: number | null; jitterMs: number | null; rttMs: number | null; codec: string | null }[] }
const SIDES = 'select call_id, side, user_id "userId", mos::float, loss_pct::float "lossPct", jitter_ms::float "jitterMs", rtt_ms::float "rttMs", codec from call_quality where call_id = any($1) order by side, at'
export const sound = (v: { grade: Grade | 'short'; fault: Fault | null }) => ({ label: QUALITY.grades[v.grade], faultLabel: v.fault ? QUALITY.faults[v.fault] : null })
/** Adds `quality` to finished call rows: the verdict the call card shows, or null when nothing was measured. Notes and texts pass through untouched. */
export async function withQuality(q: Query, rows: Row[]): Promise<Row[]> {
  const ids = rows.filter(r => r.kind === 'call').map(r => r.id), mine = new Set(ids), by = new Map<string, Row[]>()
  if (ids.length) for (const r of await q(SIDES, [ids])) by.set(r.call_id, [...by.get(r.call_id) ?? [], r])
  return rows.map(r => {
    if (!mine.has(r.id)) return r
    const sides = by.get(r.id) ?? [], v = sides.length ? verdict(sides.map(x => ({ side: x.side, mos: x.mos, loss_pct: x.lossPct })), r.secs ?? null) : null
    return { ...r, quality: v && { ...v, ...sound(v), sides: sides.map(({ call_id, ...x }) => x) as CallQuality['sides'] } }
  })
}
