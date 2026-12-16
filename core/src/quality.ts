import type { Db } from './db.ts'
import type { Headers } from './esl.ts'

/** MOS on the usual 1–5 scale. Packet loss in percent lowers a side however good its MOS looks. Calls with less talk than shortSeconds are not judged. */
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
/** What FreeSWITCH measured on a leg it received sound on. null for a leg that carried no sound: unanswered, or closed before any packet came. */
export function parseLeg(h: Headers): LegQuality | null {
  const packets = num(h['variable_rtp_audio_in_packet_count'], 2 ** 31 - 1), skipped = num(h['variable_rtp_audio_in_skip_packet_count'], 2 ** 31 - 1)
  const rawMos = num(h['variable_rtp_audio_in_mos'], 5), pct = num(h['variable_rtp_audio_in_quality_percentage'], 100)
  if (!packets) return null // no packets: any MOS or percentage FreeSWITCH reports is a default, not a measurement
  const mos = rawMos !== null && rawMos >= 1 ? round(rawMos) : null
  const lossPct = skipped !== null ? round(Math.min(100, skipped / (packets + skipped) * 100)) : null
  const jitter = num(h['variable_rtp_audio_in_jitter_max_variance'], 99999.99), codec = h['variable_rtp_use_codec_name']?.trim().slice(0, 40) || null
  if (mos === null && lossPct === null && pct === null) return null
  return { mos, lossPct, jitterMs: jitter === null ? null : round(jitter), rttMs: null, codec, packets: Math.round(packets) }
}

/** Fire and forget: a failed write is logged and never disturbs the call. */
export function saveLeg(db: Db, at: { tenantId: string; callId: string; side: Side; userId?: string | null }, q: LegQuality) {
  return db.tenant(at.tenantId, x => x('insert into call_quality (tenant_id, call_id, side, user_id, mos, loss_pct, jitter_ms, rtt_ms, codec, packets) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
    [at.tenantId, at.callId, at.side, at.userId ?? null, q.mos, q.lossPct, q.jitterMs, q.rttMs, q.codec, q.packets])).catch(e => console.error('call quality:', (e as Error).message))
}

export interface QualityRow { side: Side; mos: number | string | null; loss_pct: number | string | null }
/**
 * The call's grade is its worst side. The fault looks only at the person's connection (their leg and their browser) and the customer's.
 * null when nothing was measured; 'short' when the talk was too short to judge.
 */
export function verdict(rows: QualityRow[], talkSeconds: number | null): { grade: Grade | 'short'; fault: Fault | null } | null {
  const graded = rows.map(r => ({ side: r.side, g: grade(r.mos === null ? null : Number(r.mos), r.loss_pct === null ? null : Number(r.loss_pct)) })).filter(r => r.g)
  if (!graded.length) return null
  if (talkSeconds === null || talkSeconds < QUALITY.shortSeconds) return { grade: 'short', fault: null }
  const worst = RANK[Math.max(...graded.map(r => RANK.indexOf(r.g!)))]
  const poor = (sides: Side[]) => graded.some(r => sides.includes(r.side) && r.g === 'poor'), agent = poor(['agent', 'client']), customer = poor(['customer'])
  return { grade: worst, fault: agent && customer ? 'both' : agent ? 'agent' : customer ? 'customer' : null }
}
