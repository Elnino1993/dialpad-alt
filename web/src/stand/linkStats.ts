/** One look at the browser's receive statistics. Counters only grow; jitter and round trip are the values at that moment. A missing field is null. */
export interface Sample { at: number; received: number | null; lost: number | null; jitterMs: number | null; rttMs: number | null }
export interface Measure { lossPct: number | null; jitterMs: number | null; rttMs: number | null; unstable: boolean }
/** The agent is warned when over the last 10 seconds loss, jitter or round trip reaches these; the warning goes after 10 quiet seconds. */
export const WARN = { seconds: 10, lossPct: 5, jitterMs: 50, rttMs: 400 }

const mean = (v: (number | null)[]) => { const x = v.filter((n): n is number => n !== null && Number.isFinite(n)); return x.length ? x.reduce((a, b) => a + b, 0) / x.length : null }
const r1 = (n: number | null) => n === null ? null : Math.round(n * 10) / 10

/** Loss between the first and last sample, the mean of jitter and round trip. Fewer than two samples with counters: no loss, nothing unstable on that account. */
export function measure(samples: Sample[]): Measure {
  const c = samples.filter(s => s.received !== null && s.lost !== null), a = c[0], b = c.at(-1)
  let lossPct: number | null = null
  if (a && b && b !== a) { const got = b.received! - a.received!, lost = b.lost! - a.lost!; if (got >= 0 && lost >= 0 && got + lost > 0) lossPct = lost / (got + lost) * 100 }
  const jitterMs = mean(samples.map(s => s.jitterMs)), rttMs = mean(samples.map(s => s.rttMs))
  return { lossPct: r1(lossPct), jitterMs: r1(jitterMs), rttMs: r1(rttMs), unstable: (lossPct ?? 0) >= WARN.lossPct || (jitterMs ?? 0) >= WARN.jitterMs || (rttMs ?? 0) >= WARN.rttMs }
}
/** The samples of the last 10 seconds. */
export const recent = (samples: Sample[], now: number) => samples.filter(s => s.at > now - WARN.seconds * 1000)

/** Reads what it can from getStats; anything unusual gives null fields, never an error. */
export async function look(pc: RTCPeerConnection, now: number): Promise<Sample | null> {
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
