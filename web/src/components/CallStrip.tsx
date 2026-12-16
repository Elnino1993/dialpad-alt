import { useState } from 'react'
import { ArrowRightLeft, CircleDot, CircleParking, UserMinus, UserPlus, Grid3x3, Mic, MicOff, Pause, Phone, PhoneOff, Play, Voicemail } from 'lucide-react'
import { dispositions } from '../data/mock'
import { fmtDur, fmtPhone, toE164, unnamed } from '../lib'
import { ME, mode } from '../mode'
import { phone, type TransferTarget } from '../phone/PhoneClient'
import { byPhone, contactOf, deptName, finishWrapUp, pickUpParked, set, toast, userName, useStore } from '../store'
import { Btn, Dialog, IconBtn, PRESENCE, SearchBox, Tag, useTick } from './ui'

export const Keys = ({ onKey }: { onKey: (d: string) => void }) => <div className="keys">{'123456789*0#'.split('').map(k => <button type="button" key={k} onClick={() => onKey(k)}>{k}</button>)}</div>

function Transfer({ onClose, onMobile }: { onClose: () => void; onMobile?: boolean }) {
  const users = useStore(s => s.users), depts = useStore(s => s.depts), [q, setQ] = useState('')
  const go = async (t: TransferTarget) => { try { await phone.transfer(t); onClose(); toast(`Call transferred to ${t.name}.`) } catch (e) { toast((e as Error).message) } }
  const ask = async (t: TransferTarget) => { try { await phone.bringIn!(t); onClose() } catch (e) { toast((e as Error).message) } }, outside = toE164(q), live = mode.live && !onMobile
  const add = async (t: TransferTarget) => { try { await phone.addToCall!(t); onClose(); toast(`Calling ${t.name}. They join the conversation when they answer.`) } catch (e) { toast((e as Error).message) } }, group = !!useStore(s => s.call?.room)
  const hit = (n: string) => n.toLowerCase().includes(q.toLowerCase())
  return <Dialog title={group ? 'Add someone to the call' : live ? 'Transfer or add someone' : 'Transfer call'} onClose={onClose}><SearchBox placeholder={live ? 'Person, department or phone number' : 'Search people and departments'} value={q} onChange={setQ} />{live && <small>{group ? 'They join the conversation as soon as they answer.' : '“Ask first”: the customer hears music while you talk. “Add to call”: they join the conversation at once, up to 7 people.'}</small>}
    {live && outside && <div className="row"><b>{fmtPhone(outside)}</b><small>Outside number</small><span className="push row nowrap">{!group && <Btn onClick={() => void ask({ name: fmtPhone(outside), phone: outside })}>Ask first</Btn>}<Btn icon={UserPlus} onClick={() => void add({ name: fmtPhone(outside), phone: outside })}>Add to call</Btn></span></div>}
    {!group && depts.filter(d => hit(d.name)).map(d => <div className="row" key={d.id}><b>{d.name}</b><small>{d.memberIds.length} people</small><Btn className="push" aria-label={`Transfer to ${d.name}`} onClick={() => void go({ name: d.name, deptId: d.id })}>Transfer</Btn></div>)}
    {users.filter(u => u.id !== ME && hit(u.name)).map(u => <div className="row" key={u.id}><i className={`dot ${u.presence}`} /><b>{u.name}</b><small>{PRESENCE[u.presence]}</small><span className="push row nowrap">{live && !group && <Btn aria-label={`Ask ${u.name} first`} disabled={u.presence !== 'available'} onClick={() => void ask({ name: u.name, userId: u.id })}>Ask first</Btn>}{live && <Btn aria-label={`Add ${u.name} to the call`} disabled={u.presence !== 'available'} onClick={() => void add({ name: u.name, userId: u.id })}>Add to call</Btn>}{!group && <Btn aria-label={`Transfer to ${u.name}`} disabled={u.presence !== 'available'} onClick={() => void go({ name: u.name, userId: u.id })}>Transfer</Btn>}</span></div>)}</Dialog>
}
function WrapUp() {
  const call = useStore(s => s.call)!, [d, setD] = useState(call.endedBy === 'voicemail' ? 'Left voicemail' : call.connectedAt ? '' : 'No answer'), [note, setNote] = useState(''), [busy, setBusy] = useState(false)
  const save = async () => { setBusy(true); try { await finishWrapUp(d, note); toast(d === 'Do not call' ? 'Saved. This number is now blocked for calls.' : 'Outcome saved.') } catch (e) { toast((e as Error).message) } finally { setBusy(false) } }
  return <section className="strip done" aria-label="Wrap up call"><div className="who"><b>{call.name}</b><small>Call ended, {fmtDur(call.connectedAt ? (call.endedAt! - call.connectedAt) / 1000 : 0)}</small></div>
    <div className="wrap"><div className="chips" role="group" aria-label="Call outcome">{dispositions.map(x => <button type="button" className="chip" key={x} aria-pressed={d === x} onClick={() => setD(x)}>{x}</button>)}</div>
      <div className="row nowrap"><input style={{ flex: 1 }} aria-label="Call note" placeholder="Add a note for the next person" value={note} onChange={e => setNote(e.target.value)} /><Btn kind="primary" disabled={!d || busy} onClick={() => void save()}>Save outcome</Btn></div></div></section>
}
export function CallStrip() {
  const call = useStore(s => s.call), [keys, setKeys] = useState(false), [xfer, setXfer] = useState(false); useTick()
  if (!call) return null
  if (call.state === 'ended') return <WrapUp key={call.id} />
  const c = contactOf(call.contactId), info = c?.from && c.to ? [c.size, `${c.from} to ${c.to}`].filter(Boolean).join(', ') : ''
  if (call.intercom) return <section className={`strip ${call.state === 'ringing-in' ? 'ringing' : 'active'}`} aria-label="Colleague" role={call.state === 'ringing-in' ? 'alert' : undefined}><div className="who"><b>{userName(call.by)}</b><small>{call.state === 'ringing-in' ? 'is calling you. A colleague, not a customer.' : call.state === 'active' ? 'Your colleague. This talk is not recorded.' : 'Calling'}</small></div><span className="time tnum">{call.state === 'active' ? fmtDur((Date.now() - call.connectedAt!) / 1000) : ''}</span><span className="push row">{call.state === 'ringing-in' ? <Btn kind="call" icon={Phone} onClick={() => phone.answer()}>Answer</Btn> : call.state === 'active' && <IconBtn label={call.muted ? 'Unmute' : 'Mute'} icon={call.muted ? MicOff : Mic} on={call.muted} onClick={() => phone.setMuted(!call.muted)} />}<Btn kind="danger" icon={PhoneOff} onClick={() => phone.hangup()}>{call.state === 'ringing-in' ? 'Decline' : 'End call'}</Btn></span></section>
  if (call.state === 'ringing-in') return <section className="strip ringing" aria-label="Incoming call" role="alert"><div className="who"><b>{call.name}</b><small>{!unnamed(call.name) && `${fmtPhone(call.number)}, `}{call.offer ? 'was promised a call back. We dial when you take it.' : call.guest ? `${userName(call.by)} wants to talk to you about this customer` : `calling ${deptName(call.deptId) || fmtPhone(call.line)}`}</small></div>{call.need && <Tag tone="info">{call.need}</Tag>}<span>{info}</span><span className="push row"><Btn kind="call" icon={Phone} onClick={() => phone.answer()}>{call.offer ? 'Call now' : 'Answer'}</Btn><Btn kind="danger" icon={PhoneOff} onClick={() => phone.hangup('declined')}>{call.offer ? 'Not now' : 'Decline'}</Btn></span></section>
  const live = call.state === 'active' || call.state === 'held', t = call.third, act = (what: 'back' | 'together' | 'hand-over') => void phone.third!(what).catch((e: Error) => toast(e.message))
  const mute = <IconBtn label={call.muted ? 'Unmute' : 'Mute'} icon={call.muted ? MicOff : Mic} on={call.muted} onClick={() => phone.setMuted(!call.muted)} />
  if (call.guest) return <section className="strip active" aria-label="Current call"><div className="who"><b>{userName(call.by)}</b><small>{call.room ? `group call with ${call.name}${call.room.length > 1 ? ` and ${call.room.length - 1} more` : ''}` : `about ${call.name}`}</small></div><span className="time tnum">{call.connectedAt ? fmtDur((Date.now() - call.connectedAt) / 1000) : ''}</span><span className="push row">{mute}<Btn kind="danger" icon={PhoneOff} onClick={() => phone.hangup()}>Leave call</Btn></span></section>
  if (t && t.state !== 'together') return <section className="strip active" aria-label="Current call"><div className="who"><b>{t.state === 'ringing' ? `Calling ${t.name}` : `You are talking to ${t.name}`}</b><small>{call.name} hears music and cannot hear you</small></div><span className="push row">{mute}<Btn onClick={() => act('back')}>Back to customer</Btn>{t.state === 'talking' && <><Btn onClick={() => act('together')}>Talk together</Btn>{t.userId && <Btn kind="primary" onClick={() => act('hand-over')}>Hand over call</Btn>}</>}</span></section>
  return <><section className={`strip ${call.state}`} aria-label="Current call"><div className="who"><b>{call.name}</b><small>{!unnamed(call.name) && `${fmtPhone(call.number)} `}from {fmtPhone(call.line)}</small></div>
    <span className="time tnum">{live ? fmtDur((Date.now() - call.connectedAt!) / 1000) : call.phase === 'notice' ? '' : 'Calling'}</span>{call.phase === 'notice' && !call.unrecorded && <span>Playing the recording notice</span>}{call.state === 'held' && <Tag>On hold</Tag>}{live && <span className="rec">{call.unrecorded ? 'Not recorded' : call.recording ? <><i />Recording</> : 'Recording paused'}</span>}{keys && call.digits && <span className="tnum">{call.digits}</span>}
    {live && call.onMobile && <Tag>On your mobile</Tag>}{live && call.onDesk && <Tag>On your desk phone</Tag>}{t && <Tag tone="info">With {t.name}</Tag>}
    <span className="push row">{live && <>
      {!(call.onMobile || call.onDesk) && <><IconBtn label={call.muted ? 'Unmute' : 'Mute'} icon={call.muted ? MicOff : Mic} on={call.muted} onClick={() => phone.setMuted(!call.muted)} />
      <IconBtn label={call.state === 'held' ? 'Resume call' : 'Hold'} icon={call.state === 'held' ? Play : Pause} on={call.state === 'held'} onClick={() => phone.setHeld(call.state !== 'held')} /></>}
      {!call.unrecorded && <IconBtn label={call.recording ? 'Pause recording' : 'Resume recording'} icon={CircleDot} on={!call.recording} onClick={() => phone.setRecording(!call.recording)} />}
      {!(call.onMobile || call.onDesk) && <IconBtn label="Keypad" icon={Grid3x3} on={keys} onClick={() => setKeys(!keys)} />}
      {t ? <><Btn onClick={() => act('back')}>Remove {t.name}</Btn>{t.userId && <Btn onClick={() => act('hand-over')}>Hand over call</Btn>}{mode.live && <IconBtn label="Add someone to the call" icon={UserPlus} onClick={() => setXfer(true)} />}</> : call.room ? <IconBtn label="Add someone to the call" icon={UserPlus} onClick={() => setXfer(true)} /> : <>{mode.live && <IconBtn label="Park call" icon={CircleParking} onClick={() => void phone.park!().then(n => toast(`Parked as number ${n}. Anyone can pick it up.`)).catch((e: Error) => toast(e.message))} />}<IconBtn label="Transfer" icon={ArrowRightLeft} onClick={() => setXfer(true)} /></>}
      {call.dir === 'out' && !t && <IconBtn label="Drop recorded voicemail" icon={Voicemail} onClick={() => void (async () => { try { await phone.dropVoicemail(); toast('The message is being left. Pick an outcome to finish.') } catch (e) { toast((e as Error).message) } })()} />}</>}
      <Btn kind="danger" icon={PhoneOff} onClick={() => { setKeys(false); phone.hangup() }}>End call</Btn></span></section>
    {call.room && call.room.length > 0 && <section className="roomlist" aria-label="People in this call">{call.room.map(m => <span className="row nowrap" key={m.key}><b>{m.userId ? userName(m.userId) : m.name}</b><small>{m.state === 'ringing' ? 'Ringing' : m.muted ? 'Muted' : m.phone ? 'Outside number' : 'Colleague'}</small>{m.state === 'in' && <IconBtn label={m.muted ? `Let ${m.name} speak` : `Mute ${m.name}`} icon={m.muted ? MicOff : Mic} on={m.muted} onClick={() => void phone.roomMember!(m.key, m.muted ? 'unmute' : 'mute').catch((e: Error) => toast(e.message))} />}<IconBtn label={`Remove ${m.name} from the call`} icon={UserMinus} onClick={() => void phone.roomMember!(m.key, 'remove').catch((e: Error) => toast(e.message))} /></span>)}</section>}
    {keys && live && !t && <div className="pop" style={{ right: 20, bottom: 20, width: 230 }}><Keys onKey={d => phone.sendDigit(d)} /></div>}
    {xfer && live && <Transfer onMobile={call.onMobile} onClose={() => setXfer(false)} />}</>
}
/** Customers on hold for whoever is free. Everyone in the company sees them. */
export function ParkedCalls() {
  const list = useStore(s => s.parked), call = useStore(s => s.call); useTick()
  if (!list.length) return null
  return <section className="parked" aria-label="Parked calls">{list.map(p => <div className="row nowrap" key={p.id}><Tag tone="info">Parked {p.slot}</Tag><b>{byPhone(p.customer)?.name ?? fmtPhone(p.customer)}</b><small>{fmtDur((Date.now() - p.since) / 1000)}, by {userName(p.by)}</small>{p.ringing ? <small>Ringing</small> : <Btn disabled={!!call && call.state !== 'ended'} aria-label={`Pick up parked call ${p.slot}`} onClick={() => pickUpParked(p.id)}>Pick up</Btn>}</div>)}</section>
}
export function BlockedDial({ onOverride }: { onOverride: (reason: string) => void }) {
  const p = useStore(s => s.pendingDial), [why, setWhy] = useState('')
  if (!p) return null
  const close = () => { setWhy(''); set({ pendingDial: null }) }
  return <Dialog title={p.hard ? 'This number cannot be called' : 'Outside calling hours'} onClose={close} foot={<><Btn onClick={close}>{p.hard ? 'Close' : 'Do not call'}</Btn>{!p.hard && <Btn kind="primary" disabled={!why} onClick={() => { onOverride(why); setWhy('') }}>Call now</Btn>}</>}>
    <p>{p.why}</p>{!p.hard && <Field2 value={why} onChange={setWhy} />}</Dialog>
}
const Field2 = ({ value, onChange }: { value: string; onChange: (v: string) => void }) => <label className="field"><span>Why is it fine to call now?</span><select value={value} onChange={e => onChange(e.target.value)}><option value="">Choose a reason</option><option>Customer asked to be called at this time</option><option>Customer is on a booked move</option><option>This is our own test phone</option></select><small>The reason is written to the audit log.</small></label>
