import { useCallback, useEffect, useRef, useState } from 'react'
import { Mic, Plus, Square, Upload } from 'lucide-react'
import { Btn, Dialog, Field, Page, Seg, Table } from '../components/ui'
import { ago, fmtDur, fmtPhone } from '../lib'
import { toast, useStore } from '../store'
import { api, ApiError } from './api'
import { Listen } from './DeptEditor'

export interface Sound { id: string; name: string; seconds: number; saysRecorded: boolean; by: string | null; at: string }
const MAX = 55, RATE = 8000
/** Any format the browser can play becomes the one format a phone line uses. */
async function toPhone(data: ArrayBuffer): Promise<{ wav: Blob; seconds: number }> {
  const ctx = new AudioContext(); let a: AudioBuffer
  try { a = await ctx.decodeAudioData(data) } catch { throw new Error('This file is not a sound the browser can read. Try MP3, M4A or WAV.') } finally { void ctx.close() }
  if (a.duration > MAX + .5) throw new Error(`Keep it under ${MAX} seconds. This one is ${Math.round(a.duration)} seconds long.`); if (a.duration < .5) throw new Error('This recording is too short.')
  const off = new OfflineAudioContext(1, Math.min(MAX, a.duration) * RATE, RATE), src = off.createBufferSource(); src.buffer = a; src.connect(off.destination); src.start()
  const x = (await off.startRendering()).getChannelData(0), peak = x.reduce((m, v) => Math.max(m, Math.abs(v)), 0); if (peak < .003) throw new Error('There is no sound in this recording. Check the microphone.')
  const gain = Math.min(8, .8 / peak), v = new DataView(new ArrayBuffer(44 + x.length * 2)), str = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)))
  str(0, 'RIFF'); v.setUint32(4, 36 + x.length * 2, true); str(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, RATE, true); v.setUint32(28, RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, x.length * 2, true)
  x.forEach((s, i) => v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s * gain)) * 32767, true)); return { wav: new Blob([v.buffer], { type: 'audio/wav' }), seconds: x.length / RATE }
}

/** Record with the microphone or pick a file, listen, name it, save. */
export function NewSound({ script, greeting, onClose, onSaved }: { script?: string; greeting?: boolean; onClose: () => void; onSaved: (s: Sound) => void }) {
  const [name, setName] = useState(''), [got, setGot] = useState<{ wav: Blob; seconds: number; url: string }>(), [says, setSays] = useState(false), [on, setOn] = useState(0), [now, setNow] = useState(0), [err, setErr] = useState(''), [busy, setBusy] = useState(false), rec = useRef<MediaRecorder>(null), file = useRef<HTMLInputElement>(null), mic = useStore(s => s.settings['me.mic'] as string | undefined)
  const stop = () => { if (rec.current?.state === 'recording') rec.current.stop() }, take = async (b: Blob) => { try { const x = await toPhone(await b.arrayBuffer()); setGot({ ...x, url: URL.createObjectURL(x.wav) }); setErr('') } catch (e) { setErr((e as Error).message) } }
  useEffect(() => () => stop(), []); useEffect(() => () => { if (got) URL.revokeObjectURL(got.url) }, [got])
  useEffect(() => { if (!on) return; const t = setInterval(() => { setNow(Date.now()); if (Date.now() - on > MAX * 1000) stop() }, 200); return () => clearInterval(t) }, [on])
  const start = async () => {
    setErr(''); setGot(undefined)
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: mic ? { deviceId: { ideal: mic } } : true }), r = rec.current = new MediaRecorder(s), parts: Blob[] = []
      r.ondataavailable = e => parts.push(e.data); r.onstop = () => { s.getTracks().forEach(t => t.stop()); setOn(0); void take(new Blob(parts, { type: r.mimeType })) }; r.start(); setNow(Date.now()); setOn(Date.now())
    } catch { setErr('No access to the microphone. Allow it in the address bar, then try again.') }
  }
  const save = async () => {
    setBusy(true); setErr('')
    try {
      const r = await fetch(`/api/sounds?name=${encodeURIComponent(name.trim())}&saysRecorded=${says ? 'yes' : 'no'}`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: got!.wav }), j = await r.json().catch(() => ({})); if (!r.ok) throw new ApiError('sound', j.message ?? 'The recording could not be saved. Try again.')
      toast('Recording saved.'); onSaved({ id: j.id, name: name.trim(), seconds: got!.seconds, saysRecorded: says, by: null, at: new Date().toISOString() })
    } catch (e) { setErr((e as Error).message); setBusy(false) }
  }
  return <Dialog title="New recording" onClose={onClose} foot={<Btn kind="primary" disabled={!got || !name.trim() || busy || (greeting && !says)} onClick={() => void save()}>Save recording</Btn>}>
    {script && <section className="stack"><b>Read this aloud, or say it your own way</b><p>{script}</p></section>}
    <div className="row">{on ? <><Btn kind="danger" icon={Square} onClick={stop}>Stop</Btn><span role="timer" className="tnum">{fmtDur((now - on) / 1000)} of {fmtDur(MAX)}</span></> : <><Btn icon={Mic} onClick={() => void start()}>{got ? 'Record again' : 'Record'}</Btn><Btn icon={Upload} onClick={() => file.current?.click()}>Choose a file</Btn></>}<input ref={file} type="file" accept="audio/*" hidden aria-label="Sound file" onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (!f) return; if (f.size > 30e6) return setErr('This file is too large.'); if (!name) setName(f.name.replace(/\.[^.]+$/, '').slice(0, 80)); void take(f) }} /></div>
    {got && <><audio controls src={got.url} aria-label="Your recording" style={{ width: '100%' }} /><small>This is how it sounds on a phone line.</small></>}
    <Field label="Name"><input maxLength={80} placeholder="Main greeting" value={name} onChange={e => setName(e.target.value)} /></Field>
    <label className="row nowrap"><input type="checkbox" checked={says} onChange={e => setSays(e.target.checked)} />It tells callers that the call may be recorded</label>{greeting && !says && <small>A greeting has to say it. Several states require it.</small>}{err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}</Dialog>
}

/** A message for callers: read aloud by the computer, or a recording of a person. */
export function VoiceText({ label, hint, value, placeholder, greeting, onChange, onError, rows }: { label: string; hint?: string; value: string; placeholder?: string; greeting?: boolean; rows?: number; onChange: (v: string) => void; onError: (m: string) => void }) {
  const [list, setList] = useState<Sound[]>(), [add, setAdd] = useState(false), own = value.startsWith('sound:'), typed = useRef(own ? '' : value), id = value.slice(6), usable = list?.filter(s => !greeting || s.saysRecorded || s.id === id)
  useEffect(() => { if (own && !list) void api<Sound[]>('/sounds').then(setList).catch(e => onError(e.message)) }, [own, list]) // eslint-disable-line react-hooks/exhaustive-deps
  const toSound = () => { if (!own) typed.current = value; void api<Sound[]>('/sounds').then(x => { setList(x); const first = x.find(s => !greeting || s.saysRecorded); if (first) onChange('sound:' + first.id); else setAdd(true) }).catch(e => onError(e.message)) }
  return <div className="stack" style={{ gap: 8 }}><div className="row"><b>{label}</b><span className="push"><Seg label={`${label}: voice`} value={own ? 'own' : 'text'} onChange={v => v === 'own' ? toSound() : onChange(typed.current)} options={[['text', 'Read aloud'], ['own', 'Recording']]} /></span></div>
    {own ? <div className="row nowrap"><select style={{ flex: 1 }} aria-label={`${label}: recording`} value={id} onChange={e => onChange('sound:' + e.target.value)}>{!usable && <option value={id}>Loading</option>}{usable && !usable.some(s => s.id === id) && <option value={id}>Deleted recording</option>}{usable?.map(s => <option key={s.id} value={s.id}>{s.name}, {fmtDur(s.seconds)}</option>)}</select><Btn icon={Plus} onClick={() => setAdd(true)}>New</Btn></div>
      : <><textarea aria-label={label} rows={rows} maxLength={600} placeholder={placeholder} value={value} onChange={e => onChange(e.target.value)} />{hint && <small>{hint}</small>}</>}
    <div><Listen text={value || placeholder || ''} onError={onError} /></div>
    {add && <NewSound script={typed.current || placeholder} greeting={greeting} onClose={() => setAdd(false)} onSaved={s => { setAdd(false); setList([...(list ?? []), s]); onChange('sound:' + s.id) }} />}</div>
}

export function SoundsPage() {
  const [list, setList] = useState<Sound[]>(), [err, setErr] = useState(''), [add, setAdd] = useState(false), load = useCallback(() => void api<Sound[]>('/sounds').then(x => { setList(x); setErr('') }).catch(e => setErr(e.message)), [])
  useEffect(load, [load])
  return <Page title="Recordings for callers" intro="Use a real voice instead of the computer. Choose a recording in a department, in the voicemail message or in your own number." actions={<Btn kind="primary" icon={Plus} onClick={() => setAdd(true)}>New recording</Btn>}>{err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}
    {list && <Table rows={list} empty="No recordings yet. The computer reads your texts aloud." cols={[{ key: 'n', label: 'Name', sort: s => s.name, render: s => <b>{s.name}</b> }, { key: 'l', label: 'Length', num: true, render: s => fmtDur(s.seconds) }, { key: 'r', label: 'Mentions recording', render: s => s.saysRecorded ? 'Yes' : 'No' }, { key: 'a', label: '', render: s => <span className="row nowrap"><Listen text={'sound:' + s.id} onError={setErr} /><Btn kind="quiet" aria-label={`Delete ${s.name}`} onClick={() => void api('/sounds/' + s.id, undefined, 'DELETE').then(() => { load(); toast('Recording deleted.') }).catch(e => toast(e.message))}>Delete</Btn></span> }]} />}
    {add && <NewSound onClose={() => setAdd(false)} onSaved={() => { setAdd(false); load() }} />}</Page>
}

export interface Blocked { id: string; phone: string; hits: number; lastAt: string | null; at: string; by: string | null }
export function BlockedPage({ d, run }: { d: { blocked: Blocked[]; company: { hiddenCallers: string } }; run: (f: () => Promise<unknown>, done?: string) => Promise<boolean> }) {
  const [phone, setPhone] = useState(''), [add, setAdd] = useState(false), h = d.company.hiddenCallers
  return <Page title="Blocked callers" intro="Their calls are refused before anyone’s phone rings. You can also block someone on their contact card." actions={<Btn kind="primary" icon={Plus} onClick={() => { setPhone(''); setAdd(true) }}>Block a number</Btn>}>
    <section className="panel"><label className="setrow"><span><b>Calls from hidden numbers</b><small>Some real customers hide their number, so voicemail is safer than refusing.</small></span><select value={h} onChange={e => void run(() => api('/admin/hidden-callers', { hidden: e.target.value }, 'PATCH'), 'Saved.')}><option value="ring">Ring as usual</option><option value="voicemail">Send to voicemail</option><option value="refuse">Refuse</option></select></label></section>
    <Table rows={d.blocked} empty="Nobody is blocked" cols={[{ key: 'p', label: 'Number', render: b => <b>{fmtPhone(b.phone)}</b> }, { key: 'h', label: 'Refused calls', num: true, sort: b => b.hits }, { key: 'l', label: 'Last tried', render: b => b.lastAt ? ago(Date.parse(b.lastAt)) : 'Never' }, { key: 'b', label: 'Blocked by', render: b => b.by ?? '' }, { key: 'a', label: '', render: b => <Btn kind="quiet" aria-label={`Unblock ${fmtPhone(b.phone)}`} onClick={() => void run(() => api('/admin/blocked/' + b.phone, undefined, 'DELETE'), 'This number can call again.')}>Unblock</Btn> }]} />
    {add && <Dialog title="Block a number" onClose={() => setAdd(false)} foot={<Btn kind="danger" disabled={!phone.trim()} onClick={() => void run(async () => { await api('/admin/blocked', { phone }); setAdd(false) }, 'Calls from this number are refused now.')}>Block</Btn>}><Field label="Number"><input autoFocus inputMode="tel" value={phone} onChange={e => setPhone(e.target.value)} /></Field></Dialog>}</Page>
}
