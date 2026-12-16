/**
 * Watches the system and tells a person when something breaks. A separate program started every minute by systemd,
 * so it still works when the call service does not. If the whole server dies, the missing heartbeat is the alarm.
 */
import { readFile, rename, statfs, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

export interface Check { name: string; ok: boolean; text: string }
export interface Status { database: boolean; telephony: boolean; liveCalls: number; failedCalls: number; recentCalls: number; spending: { company: string; percent: number }[]; text?: { waiting: number; oldestHours: number; failed: number }; links?: { late: number; broken: number }; ai?: { waiting: number; oldestHours: number; failed: number }; /** Only on a server with LIVE_TEXT=1. dropped: phrases that waited too long, full: calls refused at LIVE_MAX, both in the last 15 minutes. */ live?: { streams: number; queue: number; dropped: number; full: number; engine: boolean } }
interface Env { statusUrl: string; dataDir: string; backupFile: string; stateFile: string; telegramToken?: string; telegramChat?: string; webhook?: string; heartbeat?: string; host: string }
type State = Record<string, { bad: number; told: number }>
const REMIND = 6 * 3600_000

export async function checks(e: Env, get: typeof fetch = fetch): Promise<Check[]> {
  const out: Check[] = [], add = (name: string, ok: boolean, bad: string, good = 'Working') => out.push({ name, ok, text: ok ? good : bad })
  const s = await get(e.statusUrl, { signal: AbortSignal.timeout(8000) }).then(r => r.ok ? r.json() as Promise<Status> : null).catch(() => null)
  add('Call service', !!s, 'Not answering. Incoming calls go to the fallback number, outgoing calls do not work.')
  if (s) {
    add('Database', s.database, 'Not answering. Calls are not saved.'); add('FreeSWITCH', s.telephony, 'Not connected. No calls are possible.')
    add('Outgoing calls', s.recentCalls < 5 || s.failedCalls / s.recentCalls < .5, `${s.failedCalls} of the last ${s.recentCalls} calls failed. Check the carrier.`, `${s.recentCalls} in the last 15 minutes, ${s.failedCalls} failed`)
    if (s.text) add('Transcription', s.text.oldestHours < 24 && s.text.failed < 10, s.text.failed >= 10 ? `${s.text.failed} recordings failed in the last day.` : `The oldest recording has been waiting for ${Math.round(s.text.oldestHours)} hours. The server cannot keep up, or the program is not running.`, `${s.text.waiting} waiting`)
    if (s.ai && (s.ai.waiting || s.ai.failed)) add('Call summaries', s.ai.oldestHours < 12 && s.ai.failed < 10, s.ai.failed >= 10 ? `${s.ai.failed} calls failed in the last day.` : `A call has been waiting for ${Math.round(s.ai.oldestHours)} hours. Check the API key, the credit of the Anthropic account and the daily limit.`, `${s.ai.waiting} waiting`)
    if (s.live) add('Live text', s.live.engine && !s.live.dropped && !s.live.full, !s.live.engine ? 'The speech engine (switchyard-whisper) is not answering. Agents see "Live text is paused". Calls are not affected.' : s.live.full ? `${s.live.full} calls got no live text in the last 15 minutes because LIVE_MAX calls already had it.` : `${s.live.dropped} phrases were dropped in the last 15 minutes: the speech engine cannot keep up. Lower LIVE_MAX or give it more processor time.`, `${s.live.streams} calls, ${s.live.queue} phrases waiting`)
    if (s.links) add('Other systems', !s.links.late && !s.links.broken, s.links.broken ? 'A CRM has to be connected again: Admin, CRM.' : `${s.links.late} messages have been waiting for more than two hours.`)
    for (const x of s.spending) if (x.percent >= 80) add(`Spending, ${x.company}`, false, `${Math.round(x.percent)}% of the daily limit is used. At 100% outgoing calls stop. If nobody expected this, it may be fraud.`)
  }
  const disk = await statfs(e.dataDir).catch(() => null), free = disk ? disk.bavail / disk.blocks * 100 : 0
  add('Disk space', !!disk && free > 15, disk ? `Only ${free.toFixed(0)}% is free. Recordings will stop when it is full.` : 'Could not be read.', `${free.toFixed(0)}% free`)
  const b = await readFile(e.backupFile, 'utf8').then(x => JSON.parse(x) as { at: string; offsite: boolean; verified?: string }).catch(() => null), hours = b ? (Date.now() - Date.parse(b.at)) / 3600_000 : Infinity
  add('Backup', hours < 30, b ? `The last one was ${Math.round(hours)} hours ago.` : 'There has never been one.', `${Math.round(hours)} hours ago`)
  if (b) { add('Backup location', b.offsite, 'Copies are kept only on this server. If it is lost, so are they.', 'On another server'); const days = b.verified ? (Date.now() - Date.parse(b.verified)) / 86400_000 : Infinity; add('Backup test', days < 9, b.verified ? `Last restored for a test ${Math.round(days)} days ago.` : 'Never restored for a test, so it is not known to work.', `Restored for a test ${Math.round(days)} days ago`) }
  return out
}
/** Speaks up after two bad checks in a row, reminds every six hours, and says when it is over. */
export function messages(list: Check[], old: State, now = Date.now()): { text: string[]; state: State } {
  const state: State = {}, text: string[] = []
  for (const c of list) {
    const was = old[c.name]
    if (c.ok) { if (was?.told) text.push(`OK again: ${c.name}. ${c.text}`); continue }
    const s = state[c.name] = { bad: (was?.bad ?? 0) + 1, told: was?.told ?? 0 }
    if (s.bad >= 2 && now - s.told > REMIND) { text.push(`PROBLEM: ${c.name}. ${c.text}`); s.told = now }
  }
  // While the service is down some checks disappear; keep them, so they are not announced twice.
  for (const [k, v] of Object.entries(old)) if (!list.some(c => c.name === k) && !k.startsWith('Spending')) state[k] = v
  return { text, state }
}
async function send(e: Env, text: string) {
  const post = (url: string, body: object) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) }).then(r => { if (!r.ok) throw new Error('alert was refused: ' + r.status) }), ways: Promise<void>[] = []
  if (e.telegramToken && e.telegramChat) ways.push(post(`https://api.telegram.org/bot${e.telegramToken}/sendMessage`, { chat_id: e.telegramChat, text }))
  if (e.webhook) ways.push(post(e.webhook, { text }))
  if (!ways.length) { console.log(text); return true }
  const r = await Promise.allSettled(ways); for (const x of r) if (x.status === 'rejected') console.error('alert not delivered:', (x.reason as Error).message.replace(/bot[^/]+/, 'bot***'))
  return r.some(x => x.status === 'fulfilled')
}
export function watchEnv(v: NodeJS.ProcessEnv = process.env): Env {
  return { statusUrl: 'http://127.0.0.1:8081/status', dataDir: v.RECORDINGS_DIR ?? '/var/lib/switchyard/recordings', backupFile: v.BACKUP_STATUS ?? '/var/lib/switchyard/backup.json', stateFile: v.WATCH_STATE ?? '/var/lib/switchyard/watch/state.json', telegramToken: v.ALERT_TELEGRAM_TOKEN, telegramChat: v.ALERT_TELEGRAM_CHAT, webhook: v.ALERT_WEBHOOK, heartbeat: v.HEARTBEAT_URL, host: v.DOMAIN ?? 'switchyard' }
}
export async function watchOnce(e: Env) {
  const list = await checks(e), old = await readFile(e.stateFile, 'utf8').then(x => JSON.parse(x) as State).catch(() => ({})), m = messages(list, old)
  // If nobody could be told, try again in a minute instead of staying silent for six hours.
  const delivered = !m.text.length || await send(e, `${e.host}\n${m.text.join('\n')}`)
  await writeFile(e.stateFile + '.new', JSON.stringify(delivered ? m.state : Object.fromEntries(Object.entries(m.state).map(([k, s]) => [k, { bad: s.bad, told: (old as State)[k]?.told ?? 0 }])))); await rename(e.stateFile + '.new', e.stateFile)
  if (e.heartbeat) await fetch(e.heartbeat, { signal: AbortSignal.timeout(10_000) }).catch(() => console.error('heartbeat not delivered'))
  return list
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'test') { const ok = await send(watchEnv(), `${watchEnv().host}\nTest: alerts from this server reach you.`); console.log(ok ? 'Sent. Check that it arrived.' : 'Not delivered.'); process.exitCode = ok ? 0 : 1 }
  else for (const c of await watchOnce(watchEnv())) if (process.argv[2] === 'show') console.log(c.ok ? 'ok   ' : 'BAD  ', c.name + ':', c.text)
}
