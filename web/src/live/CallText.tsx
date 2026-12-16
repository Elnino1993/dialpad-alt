import { useEffect, useRef, useState } from 'react'
import type { Activity } from '../data/types'
import { Btn, Field, Page, Tag, Toggle } from '../components/ui'
import { fmtDur } from '../lib'
import { contactOf, toast, userName } from '../store'
import { api } from './api'

interface Line { who: 'customer' | 'agent'; at: number; text: string }
interface Check { item: string; result: 'yes' | 'no' | 'skip'; at?: number }
/** Recording with its text. Clicking a line plays the conversation from there. */
export function Conversation({ a }: { a: Activity }) {
  const audio = useRef<HTMLAudioElement>(null), [open, setOpen] = useState(false), [lines, setLines] = useState<Line[]>(), [checks, setChecks] = useState<Check[]>([]), [err, setErr] = useState(''), [now, setNow] = useState(-1)
  useEffect(() => { setLines(undefined) }, [a.textState, a.summary])
  useEffect(() => { if (open && a.textState === 'done' && !lines) api<{ lines: Line[]; checks: Check[] | null }>(`/calls/${a.id}/transcript`).then(x => { setLines(x.lines); setChecks(x.checks ?? []); setErr('') }).catch(e => setErr(e.message)) }, [open, a.id, a.textState, lines])
  const play = (at: number) => { const el = audio.current; if (!el) return; const go = () => { el.currentTime = at; void el.play().catch(() => {}) }; if (el.readyState) go(); else { el.addEventListener('loadedmetadata', go, { once: true }); el.load() } }
  const name = (w: Line['who']) => w === 'customer' ? contactOf(a.contactId)?.name ?? 'Customer' : a.agentId ? userName(a.agentId) : 'Agent', current = lines ? lines.findLastIndex(l => l.at <= now) : -1
  return <>{a.notRecorded && <small>Not recorded</small>}{a.recorded && <audio ref={audio} controls preload="none" src={`/api/recordings/${a.id}`} aria-label="Recording" style={{ width: '100%', height: 36 }} onTimeUpdate={e => setNow(e.currentTarget.currentTime)} />}
    {(a.textState === 'waiting' || a.textState === 'running') && <small>The text will appear here by itself.</small>}{a.textState === 'failed' && <small>This recording could not be turned into text.</small>}
    {a.score != null && <details onToggle={e => e.currentTarget.open && setOpen(true)}><summary>Automatic score: {a.score} of 100</summary><ul style={{ margin: '8px 0 0', padding: 0, listStyle: 'none', display: 'grid', gap: 6 }}>{checks.map(c => <li className="row nowrap" key={c.item}><Tag tone={c.result === 'yes' ? 'good' : c.result === 'no' ? 'bad' : 'mute'}>{{ yes: 'Yes', no: 'No', skip: 'Not scored' }[c.result]}</Tag><span>{c.item}</span>{c.at !== undefined && <button type="button" className="btn quiet" aria-label={`Play ${c.item}`} onClick={() => play(c.at!)}>{fmtDur(c.at)}</button>}</li>)}</ul><small>Made by a computer. Listen to the call before you judge someone’s work.</small></details>}
    {a.textState === 'done' && <details onToggle={e => e.currentTarget.open && setOpen(true)}><summary>Transcript</summary>{err ? <p role="alert">{err}</p> : !lines ? <p className="dim">Loading</p> : !lines.length ? <p className="dim">Nobody spoke.</p>
      : <div className="stack" style={{ gap: 2, marginTop: 8, maxHeight: 420, overflowY: 'auto' }}>{lines.map((l, i) => <button type="button" key={i} className="textline" aria-current={i === current || undefined} onClick={() => play(l.at)}><time>{fmtDur(l.at)}</time><span><b>{name(l.who)}</b> {l.text}</span></button>)}<small>Made by a computer, so names and numbers can be wrong. Check the recording before relying on them.</small></div>}</details>}</>
}
/** "…we have a [[piano]] and…" from the server. */
export const Snippet = ({ text }: { text: string }) => <small>{text.split(/\[\[|\]\]/).map((x, i) => i % 2 ? <mark key={i}>{x}</mark> : x)}</small>

interface Info { installed: boolean; transcribe: boolean; vocabulary: string; waiting: number; failed: number; done: number }
export function Transcription() {
  const [d, setD] = useState<Info>(), [words, setWords] = useState(''), [err, setErr] = useState('')
  const load = (first = false) => void api<Info>('/admin/transcription').then(x => { setD(x); if (first) setWords(x.vocabulary); setErr('') }).catch(e => setErr(e.message))
  useEffect(() => { load(true); const t = setInterval(load, 15_000); return () => clearInterval(t) }, [])
  const save = async (p: object, done: string) => { try { await api('/admin/transcription', p, 'PATCH'); load(); toast(done) } catch (e) { toast((e as Error).message) } }
  return <Page title="Transcription" intro="Recordings are turned into text on your own server. Nothing is sent to another company.">{err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}{d && <>{!d.installed && <p className="dim">Transcription is not installed on this server. The system operator can add it.</p>}
    <section className="panel"><Toggle label="Turn recordings into text" hint="The text belongs to the recording and is deleted together with it." disabled={!d.installed && !d.transcribe} value={d.transcribe} onChange={transcribe => void save({ transcribe }, transcribe ? 'New calls will get a transcript.' : 'New calls will not get a transcript.')} /></section>
    <section className="panel pad stack"><Field label="Names to listen for" hint="Unusual names only: your company, people, places. Separate them with commas. Everyday words make the text worse."><textarea rows={4} maxLength={600} placeholder="Harbor & Pine, Coral Gables, Okeechobee" value={words} onChange={e => setWords(e.target.value)} /></Field><div><Btn kind="primary" disabled={words.trim() === d.vocabulary} onClick={() => void save({ vocabulary: words }, 'Names saved. They apply to new calls.')}>Save names</Btn></div></section>
    <section className="panel pad stack"><h2>Progress</h2><p>{d.done} finished in the last 24 hours, {d.waiting} waiting{d.failed ? `, ${d.failed} failed` : ''}.</p>{d.failed > 0 && <div><Btn onClick={() => void api('/admin/transcription/retry', {}).then(() => { load(); toast('They are in line again.') }).catch(e => toast(e.message))}>Try the failed ones again</Btn></div>}</section></>}</Page>
}
