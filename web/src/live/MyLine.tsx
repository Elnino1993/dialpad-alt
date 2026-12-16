import { useEffect, useState } from 'react'
import { Btn, Empty, Field, Toggle } from '../components/ui'
import { fmtPhone } from '../lib'
import { toast, useStore } from '../store'
import { api } from './api'
import { WeekHours, WORKWEEK, type Week } from './DeptEditor'
import { VoiceText } from './Sounds'

interface Line { ringOn: 'auto' | 'app' | 'desk' | 'both'; hasDesk: boolean; shift: Week | null; ringSecs: number; hours: Week | null; greeting: string; missedTo: string | null; mobile: string; mobileMode: 'off' | 'missed' | 'both'; mailMissed: boolean; numbers: string[]; tz: string; defaultGreeting: string }
/** When this person works. Outside these hours department calls skip them, the same as "Off shift". */
export function MyShift() {
  const [d, setD] = useState<Line>(), [w, setW] = useState<Week | null>(null), [err, setErr] = useState(''), [busy, setBusy] = useState(false)
  useEffect(() => { void api<Line>('/me/line').then(x => { setD(x); setW(x.shift) }).catch(e => setErr(e.message)) }, [])
  if (!d) return err ? <Empty title="Settings did not load">{err}</Empty> : <p className="dim">Loading</p>
  const save = async () => { setBusy(true); setErr(''); try { const x = await api<Line>('/me/line', { shift: w }, 'PATCH'); setD(x); setW(x.shift); toast(w ? 'Saved. Outside these hours department calls skip you.' : 'Saved. Department calls reach you whenever you are available.') } catch (e) { setErr((e as Error).message) } finally { setBusy(false) } }
  return <><section className="panel pad stack"><h2>When I work</h2><div className="seg" role="group" aria-label="Working hours"><button type="button" aria-pressed={!w} onClick={() => setW(null)}>Whenever I am available</button><button type="button" aria-pressed={!!w} onClick={() => setW(d.shift ?? WORKWEEK)}>On a schedule</button></div>
    {w && <WeekHours value={w} tz={d.tz} onChange={setW} />}<small>Outside these hours you show as off shift and department calls skip you. Calls to your own number follow My number.</small></section>
    {err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}<div><Btn kind="primary" disabled={busy || JSON.stringify(w) === JSON.stringify(d.shift)} onClick={() => void save()}>Save</Btn></div></>
}
/** The switch for mail about missed calls and voicemails. Saved at once and sends nothing else of the line settings. */
export function MailMissed() {
  const [on, setOn] = useState<boolean>(), [err, setErr] = useState('')
  useEffect(() => { void api<Line>('/me/line').then(x => setOn(x.mailMissed)).catch(e => setErr(e.message)) }, [])
  const save = async (mailMissed: boolean) => { setErr(''); try { setOn((await api<Line>('/me/line', { mailMissed }, 'PATCH')).mailMissed); toast(mailMissed ? 'Saved. We mail you about missed calls and voicemails.' : 'Saved. No more mail about missed calls.') } catch (e) { setErr((e as Error).message) } }
  return <section className="panel">{on !== undefined && <Toggle label="Mail me about missed calls and voicemails" hint="Calls to your number and to your departments. At most 20 mails an hour." value={on} onChange={v => void save(v)} />}{err && <p role="alert" className="pad" style={{ color: 'var(--bad)' }}>{err}</p>}</section>
}
/** A person's own number: when it rings, where, and what happens when nobody answers. */
export function MyLine() {
  const [d, setD] = useState<Line>(), [err, setErr] = useState(''), [busy, setBusy] = useState(false), depts = useStore(s => s.depts), changed = useStore(s => s.reloads), [dirty, setDirty] = useState(false)
  const take = (x: Line) => setD({ ...x, mobile: x.mobile && fmtPhone(x.mobile) }), load = () => void api<Line>('/me/line').then(x => { take(x); setErr('') }).catch(e => setErr(e.message))
  useEffect(() => { if (!dirty) load() }, [changed]) // eslint-disable-line react-hooks/exhaustive-deps -- unsaved input must survive a change made by someone else
  if (!d) return err ? <Empty title="Settings did not load">{err} <Btn onClick={load}>Try again</Btn></Empty> : <p className="dim">Loading</p>
  const set = (p: Partial<Line>) => { setD({ ...d, ...p }); setDirty(true) }
  const save = async () => {
    setBusy(true); setErr('')
    try { take(await api<Line>('/me/line', { ringSecs: d.ringSecs, hours: d.hours, greeting: d.greeting, missedTo: d.missedTo, mobile: d.mobile, mobileMode: d.mobileMode }, 'PATCH')); setDirty(false); toast('Saved.') } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
  }
  const ring = async (ringOn: Line['ringOn']) => { setErr(''); try { take(await api<Line>('/me/line', { ringOn }, 'PATCH')); toast('Saved.') } catch (e) { setErr((e as Error).message) } }
  return <>{d.hasDesk && <section className="panel pad stack"><h2>Where my calls ring</h2><div className="seg" role="group" aria-label="Where my calls ring">{([['auto', 'Desk phone while it is on'], ['desk', 'Only the desk phone'], ['app', 'Only the app'], ['both', 'Both at once']] as const).map(([k, l]) => <button type="button" key={k} aria-pressed={d.ringOn === k} onClick={() => void ring(k)}>{l}</button>)}</div><small>{{ auto: 'When your desk phone is off, calls ring in the app.', desk: 'The app never rings. When the desk phone is off, you get no department calls.', app: 'The desk phone stays quiet, but you can still dial out on it.', both: 'Whichever you answer first takes the call. The other stops ringing.' }[d.ringOn]}</small></section>}<p>{d.numbers.length ? <>Customers reach you directly at <b>{d.numbers.map(fmtPhone).join(', ')}</b>.</> : 'You have no number of your own yet. An admin can give you one. These settings already apply when a colleague transfers a call to you.'}</p>
    <section className="panel pad stack"><h2>When it rings</h2><div className="seg" role="group" aria-label="Hours"><button type="button" aria-pressed={!d.hours} onClick={() => set({ hours: null })}>Always</button><button type="button" aria-pressed={!!d.hours} onClick={() => set({ hours: WORKWEEK })}>On a schedule</button></div>{d.hours && <WeekHours value={d.hours} tz={d.tz} onChange={hours => set({ hours })} />}
      <Field label={`Ring me for ${d.ringSecs} seconds`}><input type="range" min={10} max={45} step={5} value={d.ringSecs} onChange={e => set({ ringSecs: +e.target.value })} /></Field></section>
    <section className="panel pad stack"><h2>My mobile</h2><Field label="Forward calls"><select value={d.mobileMode} onChange={e => set({ mobileMode: e.target.value as Line['mobileMode'] })}><option value="off">Never</option><option value="missed">When I do not answer here or the app is closed</option><option value="both">Always ring my mobile as well</option></select></Field>
      {d.mobileMode !== 'off' && <><Field label="Mobile number" hint="You will hear a short message. Press 1 to take the call."><input inputMode="tel" autoComplete="tel" value={d.mobile} onChange={e => set({ mobile: e.target.value })} /></Field><small>Your mobile shows the company number, not the customer’s. These calls are recorded too and count toward the company’s daily limit.</small></>}</section>
    <section className="panel pad stack"><h2>When I do not answer</h2><Field label="Send the customer to"><select value={d.missedTo ?? ''} onChange={e => set({ missedTo: e.target.value || null })}><option value="">My voicemail</option>{depts.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
      {!d.missedTo && <><VoiceText label="Voicemail greeting" placeholder={d.defaultGreeting} value={d.greeting} onChange={greeting => set({ greeting })} onError={setErr} /></>}</section>
    {err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}<div><Btn kind="primary" disabled={busy || !dirty} onClick={() => void save()}>Save</Btn></div></>
}
