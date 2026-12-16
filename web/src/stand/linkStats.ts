/** One look at the browser's receive statistics. Counters only grow, until a new stream starts them again; jitter and round trip are the values at that moment. A missing field is null. */
export interface Sample { at: number; received: number | null; lost: number | null; jitterMs: number | null; rttMs: number | null }
export interface Measure { lossPct: number | null; jitterMs: number | null; rttMs: number | null }
/** The agent is warned when a 2-second look shows loss, jitter or round trip at these; the warning goes after 10 seconds without one. */
export const WARN = { seconds: 10, lossPct: 5, jitterMs: 50, rttMs: 400 }

const mean = (v: (number | null)[]) => { const x = v.filter((n): n is number => n !== null && Number.isFinite(n)); return x.length ? x.reduce((a, b) => a + b, 0) / x.length : null }
const r1 = (n: number | null) => n === null ? null : Math.round(n * 10) / 10
const counted = (s: Sample) => s.received !== null && s.lost !== null
/** Packets between two samples with counters. Fewer received than before means a new stream (a reset or a new SSRC), whose counters are all new. */
function step(a: Sample, b: Sample) {
  const fresh = b.received! < a.received!
  return { got: fresh ? b.received! : b.received! - a.received!, lost: fresh ? b.lost! : Math.max(0, b.lost! - a.lost!) }
}
const pct = (got: number, lost: number) => got + lost > 0 ? lost / (got + lost) * 100 : null

/** Loss summed over every step between samples, the mean of jitter and round trip. Fewer than two samples with counters: no loss. */
export function measure(samples: Sample[]): Measure {
  const c = samples.filter(counted); let got = 0, lost = 0
  for (let i = 1; i < c.length; i++) { const d = step(c[i - 1], c[i]); got += d.got; lost += d.lost }
  return { lossPct: r1(pct(got, lost)), jitterMs: r1(mean(samples.map(s => s.jitterMs))), rttMs: r1(mean(samples.map(s => s.rttMs))) }
}
/** The warning on screen. Each look is judged alone: loss since the last look with counters, jitter and round trip now. A missing look counts as quiet. */
export class Warning {
  private last?: Sample
  private lastBad = 0
  /** Whether to warn now. */
  tick(s: Sample | null, now: number) {
    if (s) {
      const d = this.last && counted(s) ? step(this.last, s) : null, loss = d ? pct(d.got, d.lost) ?? 0 : 0
      if (loss >= WARN.lossPct || (s.jitterMs ?? 0) >= WARN.jitterMs || (s.rttMs ?? 0) >= WARN.rttMs) this.lastBad = now
      if (counted(s)) this.last = s
    }
    return this.lastBad > 0 && now - this.lastBad < WARN.seconds * 1000
  }
}

/** Reads what it can from getStats; anything unusual gives null fields, never an error. */
export async function look(pc: { getStats?: () => Promise<{ forEach(f: (r: Record<string, unknown>) => void): void }> }, now: number): Promise<Sample | null> {
  try {
    if (typeof pc.getStats !== 'function') return null
    let received: number | null = null, lost: number | null = null, jitter: number | null = null, rtt: number | null = null, pair: number | null = null
    const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null
    ;(await pc.getStats()).forEach((r: Record<string, unknown>) => {
      if (r.type === 'inbound-rtp' && (r.kind ?? r.mediaType) === 'audio') { received = num(r.packetsReceived); lost = num(r.packetsLost); jitter = num(r.jitter) }
      else if (r.type === 'remote-inbound-rtp' && (r.kind ?? r.mediaType) === 'audio') rtt = num(r.roundTripTime)
      else if (r.type === 'candidate-pair' && (r.nominated || r.state === 'succeeded') && r.selected !== false) pair = num(r.currentRoundTripTime) ?? pair
    })
    const sec = (v: number | null) => v === null ? null : v * 1000
    return { at: now, received, lost, jitterMs: sec(jitter), rttMs: sec(pair ?? rtt) }
  } catch { return null }
}
