/**
 * Turns recordings into text on this server. A separate program with the lowest priority, so it can never disturb a call.
 * The customer and the agent are recorded in separate channels, so who said what is known and not guessed.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, open, readFile, rm } from 'node:fs/promises'
import { availableParallelism, tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { connect, type Db } from './db.ts'

export interface Line { who: 'customer' | 'agent'; at: number; text: string }
interface Segment { offsets: { from: number; to: number }; text: string }
/** One channel of a recording to whisper's segments. */
export type Hear = (file: string, channel: number, vocabulary: string) => Promise<Segment[]>

/** Card and account numbers do not belong in searchable text. Phone numbers, up to 11 digits, stay. */
export const hideNumbers = (s: string) => s.replace(/\d(?:[ .,-]{0,2}\d){11,}/g, '[number removed]')
/** "[BLANK_AUDIO]", "(music)" and similar remarks are not speech. */
export const clean = (s: string) => s.replace(/\[[^\]]*\]|\([^)]*\)|[♪*]/g, ' ').replace(/\s+/g, ' ').trim()

/** Puts both sides in order and joins what one person said without a break. */
export function dialogue(sides: { who: Line['who']; segments: Segment[] }[]): Line[] {
  const all = sides.flatMap(s => s.segments.map(x => ({ who: s.who, at: x.offsets.from / 1000, end: x.offsets.to / 1000, text: clean(x.text) }))).filter(x => /[\p{L}\p{N}]/u.test(x.text)).sort((a, b) => a.at - b.at), out: typeof all = []
  for (const x of all) { const last = out.at(-1); if (last?.who === x.who && x.at - last.end < 3 && last.text.length < 400) { last.text += ' ' + x.text; last.end = x.end } else out.push({ ...x }) }
  return out.map(x => ({ who: x.who, at: Math.round(x.at * 10) / 10, text: hideNumbers(x.text) }))
}
async function channels(file: string) { const f = await open(file); try { const b = Buffer.alloc(24); await f.read(b, 0, 24, 0); if (b.toString('latin1', 0, 4) !== 'RIFF') throw new Error('not a WAV file'); return b.readUInt16LE(22) } finally { await f.close() } }

/** One job. Returns false when there is nothing to do. */
export async function transcribeNext(db: Db, recordingsDir: string, hear: Hear, done: (tenantId: string, callId: string) => Promise<unknown> = async () => {}): Promise<boolean> {
  const j = (await db.system('select * from transcript_claim()'))[0]; if (!j) return false
  const save = (sql: string, p: unknown[]) => db.tenant(j.tenant_id, q => q(sql, p))
  try {
    const file = path.resolve(recordingsDir, j.path); if (!file.startsWith(path.resolve(recordingsDir) + path.sep)) throw new Error('recording outside its folder')
    const n = await channels(file), sides = [{ who: 'customer' as const, segments: await hear(file, 1, j.vocabulary) }, ...(n > 1 ? [{ who: 'agent' as const, segments: await hear(file, 2, j.vocabulary) }] : [])]
    const lines = dialogue(sides); await save("update transcripts set status = 'done', done_at = now(), lines = $2, body = $3 where call_id = $1", [j.call_id, JSON.stringify(lines), lines.map(l => l.text).join('\n')])
  } catch (e) {
    console.error('transcript:', j.call_id, (e as Error).message)
    await save("update transcripts set status = case when attempts >= 3 then 'failed' else 'waiting' end where call_id = $1", [j.call_id])
    await new Promise(r => setTimeout(r, 1000))
  }
  await done(j.tenant_id, j.call_id).catch(e => console.error('transcript notice:', e.message)); return true
}

const run = (cmd: string, args: string[], timeout: number) => new Promise<void>((ok, no) => execFile(cmd, args, { timeout, maxBuffer: 4 << 20 }, (e, _o, err) => e ? no(new Error(`${path.basename(cmd)}: ${err.trim().split('\n').at(-1) || e.message}`)) : ok()))
export function whisper(dir: string, threads: number): Hear {
  return async (file, channel, vocabulary) => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'sy-text-'))
    try {
      await run('sox', ['-G', file, '-r', '16000', '-b', '16', tmp + '/in.wav', 'remix', String(channel)], 120_000)
      // A full sentence, because the model copies the style of the hint: a bare list costs punctuation.
      const words = vocabulary.replace(/\s+/g, ' ').trim().slice(0, 600)
      await run(dir + '/whisper-cli', ['-m', dir + '/model.bin', '-t', String(threads), '--vad', '-vm', dir + '/vad.bin', '-vsd', '400', '-sns', '-np', '-oj', '-of', tmp + '/out', ...(words ? ['--prompt', `Glossary: ${words.replace(/[.\s]+$/, '')}.`, '--carry-initial-prompt'] : []), tmp + '/in.wav'], 3 * 3600_000)
      return (JSON.parse(await readFile(tmp + '/out.json', 'utf8')) as { transcription: Segment[] }).transcription
    } finally { await rm(tmp, { recursive: true, force: true }) }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = (k: string) => process.env[k] ?? (console.error(`Missing ${k} in the environment`), process.exit(1))
  const db = connect(env('DATABASE_URL')), dir = env('RECORDINGS_DIR'), secret = env('DIRECTORY_SECRET'), threads = Number(process.env.TRANSCRIBE_THREADS) || Math.max(1, Math.floor(availableParallelism() / 2)), hear = whisper(process.env.WHISPER_DIR ?? '/opt/whisper', threads)
  const tell = (tenantId: string, callId: string) => fetch('http://127.0.0.1:8081/transcribed', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from('freeswitch:' + secret).toString('base64') }, body: JSON.stringify({ tenantId, callId }), signal: AbortSignal.timeout(5000) })
  let on = true; for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => { on = false; setTimeout(() => process.exit(0), 1000) }) // an unfinished job is taken again later
  console.log(`Transcription is running with ${threads} threads`)
  while (on) { const busy = await transcribeNext(db, dir, hear, tell).catch(e => { console.error('transcription:', e.message); return false }); if (!busy) await new Promise(r => setTimeout(r, 5000)) }
}
