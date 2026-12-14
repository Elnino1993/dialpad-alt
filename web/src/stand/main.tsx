import { StrictMode, useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { CircleDot, Delete, Grid3x3, LogOut, Mic, MicOff, Pause, Phone, PhoneOff, Play } from 'lucide-react'
import '@fontsource-variable/hanken-grotesk'
import '../styles.css'
import { BRAND } from '../brand'
import { dispositions } from '../data/mock'
import { Btn, Dialog, Field, IconBtn, Table, Tag, useTick, type Tone } from '../components/ui'
import { fmtDur, fmtPhone, toE164 } from '../lib'
import type { LiveCall } from '../phone/PhoneClient'
import { api, ApiError } from '../live/api'
import { Login } from '../live/Login'
import { ApiPhone, type Link } from './ApiPhone'

interface Me { user: { id: string; name: string; email: string; role: string }; away: boolean; numbers: { e164: string; local_pool: boolean; department: string | null }[] }
interface Row { id: string; direction: 'in' | 'out'; customer: string; line: string; status: string; started_at: string; answered_at: string | null; ended_at: string | null; hangup_cause: string | null; outcome: string | null; note: string | null; cost_estimate: number; person: string | null; recording: 'call' | 'voicemail' | null }
const RESULT: Record<string, [string, Tone]> = { active: ['In progress', 'info'], answered: ['Answered', 'good'], missed: ['Missed', 'bad'], abandoned: ['Caller hung up', 'warn'], voicemail: ['Voicemail', 'info'], 'no-answer': ['No answer', 'mute'], busy: ['Busy', 'mute'], failed: ['Failed', 'bad'], cancelled: ['Cancelled', 'mute'], interrupted: ['Interrupted', 'bad'] }
const PHASE: Record<string, string> = { connecting: 'Opening your microphone', ringing: 'Ringing', notice: 'Playing the recording notice' }
const text = (e: unknown) => e instanceof Error ? e.message : 'Something went wrong. Try again.'
const Keys = ({ onKey }: { onKey: (d: string) => void }) => <div className="keys">{'123456789*0#'.split('').map(k => <button type="button" key={k} onClick={() => onKey(k)}>{k}</button>)}</div>

function Strip({ phone, call, onDone }: { phone: ApiPhone; call: LiveCall; onDone: () => void }) {
  useTick(); const [keys, setKeys] = useState(false), [out, setOut] = useState(''), [note, setNote] = useState(''), [err, setErr] = useState('')
  if (call.state === 'ended') {
    const talked = !!call.connectedAt, save = async () => { try { await api(`/calls/${call.id}/outcome`, { outcome: out, note }); onDone() } catch (e) { setErr(text(e)) } }
    return <section className="strip done" aria-label="Wrap up call"><div className="who"><b>{fmtPhone(call.number)}</b><small>{talked ? `Call ended, ${fmtDur((call.endedAt! - call.connectedAt!) / 1000)}` : RESULT[call.endedBy ?? '']?.[0] ?? 'Call ended'}</small></div><div className="wrap"><div className="chips" role="group" aria-label="Call outcome">{dispositions.map(x => <button type="button" className="chip" key={x} aria-pressed={out === x} onClick={() => setOut(x)}>{x}</button>)}</div><div className="row nowrap"><input style={{ flex: 1 }} aria-label="Call note" placeholder="Add a note" maxLength={2000} value={note} onChange={e => setNote(e.target.value)} /><Btn kind="primary" disabled={!out} onClick={() => void save()}>Save outcome</Btn><Btn onClick={onDone}>Skip</Btn></div>{err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}</div></section>
  }
  if (call.state === 'ringing-in') return <section className="strip ringing" role="alert" aria-label="Incoming call"><div className="who"><b>{fmtPhone(call.number)}</b><small>Calling {fmtPhone(call.line)}</small></div><span className="push row"><Btn kind="call" icon={Phone} onClick={() => phone.answer()}>Answer</Btn><Btn kind="danger" icon={PhoneOff} onClick={() => phone.hangup()}>Decline</Btn></span></section>
  const live = call.state === 'active' || call.state === 'held'
  return <><section className={`strip ${call.state}`} aria-label="Current call"><div className="who"><b>{fmtPhone(call.number)}</b><small>From {fmtPhone(call.line)}</small></div><span className="time tnum">{live ? fmtDur((Date.now() - (call.connectedAt ?? call.startedAt)) / 1000) : ''}</span>{!live && <span>{PHASE[phone.phase] ?? 'Calling'}</span>}{call.state === 'held' && <Tag>On hold</Tag>}{live && <span className="rec">{call.recording ? <><i />Recording</> : 'Not recording'}</span>}{keys && <span className="tnum">{call.digits}</span>}
    <span className="push row">{live && <><IconBtn label={call.muted ? 'Unmute' : 'Mute'} icon={call.muted ? MicOff : Mic} on={call.muted} onClick={() => phone.setMuted(!call.muted)} /><IconBtn label={call.state === 'held' ? 'Resume call' : 'Hold'} icon={call.state === 'held' ? Play : Pause} on={call.state === 'held'} onClick={() => phone.setHeld(call.state !== 'held')} /><IconBtn label={call.recording ? 'Pause recording' : 'Resume recording'} icon={CircleDot} on={!call.recording} onClick={() => phone.setRecording(!call.recording)} /><IconBtn label="Keypad" icon={Grid3x3} on={keys} onClick={() => setKeys(!keys)} /></>}<Btn kind="danger" icon={PhoneOff} onClick={() => phone.hangup()}>End call</Btn></span></section>
    {keys && live && <div className="pop" style={{ right: 20, bottom: 20, width: 230 }}><Keys onKey={d => phone.sendDigit(d)} /></div>}</>
}
function Stand({ me, onOut }: { me: Me; onOut: () => void }) {
  const ref = useRef<ApiPhone>(null), [call, setCall] = useState<LiveCall | null>(null), [link, setLink] = useState<Link>({ server: false, phone: false }), [err, setErr] = useState(''), [ready, setReady] = useState(false), [away, setAway] = useState(me.away)
  const [num, setNum] = useState(''), [from, setFrom] = useState(''), [rows, setRows] = useState<Row[]>(), [late, setLate] = useState<string>(), [why, setWhy] = useState(''), [play, setPlay] = useState<string>()
  const load = useCallback(() => api<Row[]>('/calls').then(setRows).catch(e => { if ((e as ApiError).code === 'signin') onOut(); else setErr(text(e)) }), [onOut])
  useEffect(() => { void load() }, [load, call?.state])
  useEffect(() => () => ref.current?.stop(), [])
  useEffect(() => { const warn = (e: BeforeUnloadEvent) => { if (ref.current?.busy) e.preventDefault() }; addEventListener('beforeunload', warn); return () => removeEventListener('beforeunload', warn) }, [])
  const open = async () => {
    setErr('')
    try { (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks().forEach(t => t.stop()) } catch { return setErr('No access to the microphone. Plug one in, allow it in the address bar, then try again.') }
    const p = ref.current = new ApiPhone(setErr); p.subscribe(c => { setCall(c); setLink(p.link) }); p.start(); setReady(true)
  }
  const dial = async (overrideReason?: string) => {
    const d = num.replace(/\D/g, ''), to = toE164(num); setErr('')
    if (d !== '911' && !to) return setErr('Enter a 10-digit US number.')
    try { await ref.current!.place({ number: d === '911' ? '911' : to, line: from || undefined, overrideReason }); setLate(undefined); setWhy('') } catch (e) { if ((e as ApiError).code === 'hours') setLate(text(e)); else { setLate(undefined); setErr(text(e)) } }
  }
  const presence = async (v: boolean) => { try { await api('/presence', { status: v ? 'break' : 'available' }); setAway(v) } catch (e) { setErr(text(e)) } }
  const out = async () => { ref.current?.stop(); await api('/logout', {}).catch(() => {}); onOut() }
  const online = link.server && link.phone, live = !!call && call.state !== 'ended'
  return <div className="main" style={{ height: '100%' }}><header className="top"><b>{BRAND}</b><span className="dim">{me.user.name}</span><span className="grow" />{ready && <span className="presence" role="status"><i className={`dot ${online ? (away ? 'break' : 'available') : ''}`} />{online ? (away ? 'Not taking calls' : 'Ready for calls') : link.elsewhere ? 'In use elsewhere' : 'Connecting the phone'}</span>}{ready && <Btn onClick={() => void presence(!away)}>{away ? 'Take calls' : 'Pause calls'}</Btn>}<IconBtn label="Sign out" icon={LogOut} disabled={live} onClick={() => void out()} /></header>
    {call && <Strip key={call.id} phone={ref.current!} call={call} onDone={() => { ref.current!.clear(); void load() }} />}
    <div className="view"><div className="page wide"><div className="banner"><span><b>Test system.</b> It cannot call 911. Use a mobile phone in an emergency. Call only your own numbers for now.</span></div>{(err || link.error) && <p role="alert" className="banner">{err || link.error}</p>}
      <div className="two" style={{ gridTemplateColumns: 'minmax(260px,320px) minmax(0,1fr)' }}><section className="panel pad stack"><h2>New call</h2>{!ready ? <><p>The browser will ask for your microphone.</p><Btn kind="primary" icon={Mic} onClick={() => void open()}>Turn on the phone</Btn></> : <form className="stack" onSubmit={e => { e.preventDefault(); void dial() }}><div className="row nowrap"><input className="dialinput" inputMode="tel" aria-label="Phone number" placeholder="Enter a US number" value={num} onChange={e => setNum(e.target.value)} /><IconBtn label="Delete last digit" icon={Delete} onClick={() => setNum(num.slice(0, -1))} /></div><Keys onKey={k => setNum(num + k)} /><Field label="Show as"><select value={from} onChange={e => setFrom(e.target.value)}><option value="">Best match for their area code</option>{me.numbers.map(n => <option key={n.e164} value={n.e164}>{fmtPhone(n.e164)}{n.department ? `, ${n.department}` : ''}</option>)}</select></Field><Btn type="submit" kind="call" icon={Phone} disabled={!online || !!call}>Call</Btn></form>}</section>
        <section className="stack"><h2>Calls</h2>{!rows ? <p className="dim">Loading calls</p> : <Table rows={rows} empty="No calls yet" cols={[{ key: 'c', label: 'Customer', render: r => <b>{fmtPhone(r.customer)}</b> }, { key: 'd', label: 'Direction', render: r => r.direction === 'in' ? 'Incoming' : 'Outgoing' }, { key: 's', label: 'Result', render: r => <span title={r.hangup_cause ?? ''}><Tag tone={RESULT[r.status]?.[1]}>{RESULT[r.status]?.[0] ?? r.status}</Tag></span> }, { key: 't', label: 'Time', sort: r => r.started_at, render: r => new Date(r.started_at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) }, { key: 'l', label: 'Length', num: true, render: r => r.answered_at && r.ended_at ? fmtDur((+new Date(r.ended_at) - +new Date(r.answered_at)) / 1000) : '' }, { key: 'p', label: 'Person', render: r => r.person ?? '' }, { key: 'o', label: 'Outcome', render: r => r.outcome ?? '' }, { key: 'r', label: 'Recording', render: r => !r.recording || !r.ended_at ? '' : play === r.id ? <audio controls autoPlay src={`/api/recordings/${r.id}`} onError={() => { setPlay(undefined); setErr('This recording is not available.') }} /> : <Btn kind="quiet" icon={Play} onClick={() => setPlay(r.id)}>{r.recording === 'voicemail' ? 'Voicemail' : 'Listen'}</Btn> }]} />}</section></div></div></div>
    {late && <Dialog title="Outside calling hours" onClose={() => setLate(undefined)} foot={<><Btn onClick={() => setLate(undefined)}>Do not call</Btn><Btn kind="primary" disabled={!why} onClick={() => void dial(why)}>Call now</Btn></>}><p>{late}</p><Field label="Why is it fine to call now?" hint="The reason is written to the audit log."><select value={why} onChange={e => setWhy(e.target.value)}><option value="">Choose a reason</option><option>This is our own test phone</option><option>Customer asked to be called at this time</option></select></Field></Dialog>}</div>
}
function App() {
  const [me, setMe] = useState<Me | null>(), [err, setErr] = useState('')
  const load = useCallback(() => { setErr(''); api<Me>('/me').then(setMe).catch(e => (e as ApiError).code === 'signin' ? setMe(null) : setErr(text(e))) }, [])
  const out = useCallback(() => setMe(null), [])
  useEffect(load, [load])
  if (err) return <main className="login"><form onSubmit={e => { e.preventDefault(); load() }}><h1>The server did not answer</h1><p>{err}</p><Btn type="submit" kind="primary">Try again</Btn></form></main>
  return me === undefined ? null : me ? <Stand me={me} onOut={out} /> : <Login onIn={load} />
}
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)
