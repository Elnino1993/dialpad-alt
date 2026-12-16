import { useCallback, useEffect, useState } from 'react'
import { Download, Lock, LockOpen, Mic, MicOff, PhoneOff, Plus, UserMinus } from 'lucide-react'
import { Btn, Dialog, Empty, Field, Page, Table, Tag, Toggle } from '../components/ui'
import { onRoom, set, toast, useStore } from '../store'
import { mode } from '../mode'
import type { RoomView } from '../stand/ApiPhone'
import { api } from './api'

interface Room { id: string; name: string; code: string; ownerId: string; ownerName: string; waitForHost: boolean; record: boolean; size: number; hasHostPin: boolean; lockedUntil: string | null; mayEdit: boolean; live: RoomView | null }
interface Data { rooms: Room[]; admin: boolean; max: number; people: { id: string; name: string }[] }
type Edit = Omit<Room, 'code' | 'ownerName' | 'hasHostPin' | 'lockedUntil' | 'mayEdit' | 'live'> & { guestPin: string; hostPin: string }
const PIN = /^\d{4,8}$/, digits = (s: string) => s.replace(/\D/g, '').slice(0, 8)
const code = (c: string) => `${c.slice(0, 3)} ${c.slice(3)}`

/** Standing conference rooms. Everyone in the company sees the rooms and their numbers, to pass them on; admins and each room's owner change them. */
export function RoomsPage() {
  const [d, setD] = useState<Data>(), [err, setErr] = useState(''), [edit, setEdit] = useState<Edit>(), [busy, setBusy] = useState(false), [gone, setGone] = useState<Room>(), [pins, setPins] = useState<Room>()
  // What the server knows now replaces what the event stream brought before this page was open.
  const load = useCallback(() => api<Data>('/rooms').then(x => { setD(x); setErr(''); set(s => { const rooms = { ...s.rooms }; for (const r of x.rooms) if (r.live) rooms[r.id] = r.live; else delete rooms[r.id]; return { rooms } }) }).catch(e => setErr(e.message)), [])
  const live = useStore(s => s.rooms), phone = useStore(s => s.link?.phone), inside = Object.values(live).find(v => v.you), [joining, setJoining] = useState('')
  const join = async (r: Room) => { setJoining(r.id); try { await mode.joinRoom(r.id); toast(`Joining ${r.name}. Your browser answers by itself.`) } catch (e) { toast((e as Error).message) } finally { setJoining('') } }
  useEffect(() => { void load() }, [load])
  const go = async (work: () => Promise<unknown>, done: string) => { setBusy(true); try { await work(); setEdit(undefined); setGone(undefined); setPins(undefined); await load(); toast(done) } catch (e) { toast((e as Error).message) } finally { setBusy(false) } }
  const open = (r: Room) => setEdit({ id: r.id, name: r.name, ownerId: r.ownerId, waitForHost: r.waitForHost, record: r.record, size: r.size, guestPin: '', hostPin: '' })
  const fresh = () => setEdit({ id: '', name: '', ownerId: d?.people[0]?.id ?? '', waitForHost: false, record: false, size: 10, guestPin: '', hostPin: '' })
  const room = edit?.id ? d?.rooms.find(r => r.id === edit.id) : undefined
  const pinsOk = !!edit && (!!edit.id || (PIN.test(edit.guestPin) && (!edit.hostPin || (PIN.test(edit.hostPin) && edit.hostPin !== edit.guestPin))))
  const ready = !!edit && !!edit.name.trim() && !!edit.ownerId && edit.size >= 2 && edit.size <= 25 && pinsOk
  const save = () => {
    if (!edit) return; const b = { name: edit.name.trim(), waitForHost: edit.waitForHost, record: edit.record, size: edit.size, ...(d?.admin ? { ownerId: edit.ownerId } : {}) }
    void go(async () => { if (edit.id) return api('/rooms/' + edit.id, b, 'PATCH'); const r = await api<{ code: string }>('/rooms', { ...b, ownerId: edit.ownerId, guestPin: edit.guestPin, ...(edit.hostPin ? { hostPin: edit.hostPin } : {}) }); toast(`Room number ${code(r.code)}.`) }, 'Room saved.')
  }
  const newCode = (r: Room) => void go(async () => { const x = await api<{ code: string }>(`/rooms/${r.id}/code`, {}); toast(`New room number ${code(x.code)}.`) }, 'The old room number no longer works.')
  const shown = d?.rooms.filter(r => live[r.id] && (live[r.id].you || live[r.id].control)) ?? []
  return <Page wide title="Rooms" intro="Standing conference rooms. Outside people call the rooms line, then enter the room number and the PIN. A room’s owner and admins change it."
    actions={d?.admin && <Btn kind="primary" icon={Plus} disabled={d.rooms.length >= d.max || !d.people.length} onClick={fresh}>Add room</Btn>}>
    {shown.map(r => <InRoom key={r.id} room={r} v={live[r.id]} />)}
    {err ? <Empty title="Rooms did not load">{err} <Btn onClick={() => void load()}>Try again</Btn></Empty> : !d ? <p className="dim">Loading</p> : <>
      <Table rows={d.rooms} empty={d.admin ? 'No rooms yet. Add one, then mark a number as the rooms line in Admin, Phone numbers.' : 'No rooms yet. Admins add them.'} onRow={r => r.mayEdit ? open(r) : undefined} cols={[
        { key: 'n', label: 'Room', sort: r => r.name, render: r => <b>{r.name}</b> }, { key: 'c', label: 'Room number', sort: r => r.code, render: r => <span style={{ fontVariantNumeric: 'tabular-nums' }}>{code(r.code)}</span> },
        { key: 'o', label: 'Owner', sort: r => r.ownerName, render: r => r.ownerName }, { key: 's', label: 'People', num: true, sort: r => r.size, render: r => `up to ${r.size}` },
        { key: 'f', label: '', render: r => <span className="row nowrap">{r.lockedUntil && <Tag tone="bad">Dial-in locked</Tag>}{r.waitForHost && <Tag>Waits for the host</Tag>}{r.record && <Tag tone="warn">Records</Tag>}</span> },
        { key: 'j', label: '', render: r => live[r.id]?.you ? <Tag tone="good">You are in</Tag> : <span title={!phone ? 'Your phone is not connected here.' : inside ? 'Leave your room first.' : undefined}><Btn kind="call" disabled={!phone || !!inside || !!joining} onClick={e => { e.stopPropagation(); void join(r) }}>{joining === r.id ? 'Joining' : 'Join'}</Btn></span> }]} />
      {d.rooms.length >= d.max && <p className="dim">A company can have up to {d.max} rooms. Delete one to add another.</p>}</>}
    {edit && <Dialog side title={edit.id ? edit.name || 'Room' : 'Add room'} onClose={() => setEdit(undefined)} foot={<>{edit.id && d?.admin && room && <Btn kind="quiet" disabled={busy} onClick={() => setGone(room)}>Delete</Btn>}<Btn kind="primary" disabled={busy || !ready} onClick={save}>Save room</Btn></>}>
      <Field label="Name"><input autoFocus maxLength={80} placeholder="Weekly planning" value={edit.name} onChange={e => setEdit({ ...edit, name: e.target.value })} /></Field>
      {d?.admin ? <Field label="Owner" hint="The owner can change the room and joins as a host."><select value={edit.ownerId} onChange={e => setEdit({ ...edit, ownerId: e.target.value })}>{room && !d.people.some(p => p.id === room.ownerId) && <option value={room.ownerId}>{room.ownerName}, no longer here</option>}{d.people.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>
        : <p className="dim">Owner: {room?.ownerName}. Only admins can give the room to someone else.</p>}
      <Field label="Most people at once" hint="From 2 to 25."><input type="number" min={2} max={25} style={{ width: 100 }} value={edit.size} onChange={e => setEdit({ ...edit, size: Math.round(+e.target.value) })} /></Field>
      <Toggle label="Wait for the host" hint="Guests hear music until a host joins." value={edit.waitForHost} onChange={waitForHost => setEdit({ ...edit, waitForHost })} />
      <Toggle label="Record" hint="Everyone hears a recording notice when they join." value={edit.record} onChange={record => setEdit({ ...edit, record })} />
      {!edit.id ? <PinFields guest={edit.guestPin} host={edit.hostPin} onGuest={guestPin => setEdit({ ...edit, guestPin })} onHost={hostPin => setEdit({ ...edit, hostPin })} />
        : room && <section className="stack"><p><b>Room number {code(room.code)}</b><br /><small className="dim">Host PIN {room.hasHostPin ? 'set' : 'not set'}. PINs are not shown after saving.</small></p>
          <div className="row"><Btn disabled={busy} onClick={() => setPins(room)}>Set new PINs</Btn><Btn disabled={busy} onClick={() => newCode(room)}>Make a new room number</Btn></div></section>}
      {room && <Recordings room={room} />}</Dialog>}
    {pins && <NewPins room={pins} busy={busy} onClose={() => setPins(undefined)} onSave={b => void go(() => api(`/rooms/${pins.id}/pins`, b, 'PUT'), 'PINs saved.')} />}
    {gone && <Dialog title={`Delete ${gone.name}?`} onClose={() => setGone(undefined)} foot={<><Btn onClick={() => setGone(undefined)}>Keep it</Btn><Btn kind="danger" disabled={busy} onClick={() => void go(() => api('/rooms/' + gone.id, undefined, 'DELETE'), 'Room deleted.')}>Delete</Btn></>}><p>Room number {code(gone.code)} will no longer work.</p></Dialog>}</Page>
}

function PinFields({ guest, host, onGuest, onHost, hostHint }: { guest: string; host: string; onGuest: (v: string) => void; onHost: (v: string) => void; hostHint?: string }) {
  const bad = (v: string) => v !== '' && !PIN.test(v)
  return <><Field label="Guest PIN" hint={bad(guest) ? 'Use 4 to 8 digits.' : '4 to 8 digits. Everyone who calls in needs it.'}><input inputMode="numeric" autoComplete="off" style={{ width: 140 }} value={guest} onChange={e => onGuest(digits(e.target.value))} /></Field>
    <Field label="Host PIN" hint={bad(host) ? 'Use 4 to 8 digits.' : host && host === guest ? 'Use a PIN different from the guest PIN.' : hostHint ?? 'Optional. Callers with this PIN join as hosts.'}><input inputMode="numeric" autoComplete="off" style={{ width: 140 }} value={host} onChange={e => onHost(digits(e.target.value))} /></Field></>
}

function NewPins({ room, busy, onClose, onSave }: { room: Room; busy: boolean; onClose: () => void; onSave: (b: { guestPin?: string; hostPin?: string | null }) => void }) {
  const [guest, setGuest] = useState(''), [host, setHost] = useState(''), [drop, setDrop] = useState(false)
  const ok = (!guest || PIN.test(guest)) && (!host || PIN.test(host)) && (!guest || guest !== host) && (!!guest || !!host || drop)
  const b = { ...(guest ? { guestPin: guest } : {}), ...(drop ? { hostPin: null } : host ? { hostPin: host } : {}) }
  return <Dialog title={`New PINs for ${room.name}`} onClose={onClose} foot={<Btn kind="primary" disabled={busy || !ok} onClick={() => onSave(b)}>Save PINs</Btn>}>
    <p className="dim">Leave a field empty to keep that PIN. A new guest PIN also opens dial-in again if wrong PINs locked it.</p>
    <PinFields guest={guest} host={drop ? '' : host} onGuest={setGuest} onHost={v => { setDrop(false); setHost(v) }} hostHint="Optional. Leave empty to keep the host PIN." />
    {room.hasHostPin && <label className="row nowrap"><input type="checkbox" checked={drop} onChange={e => { setDrop(e.target.checked); setHost('') }} />Take the host PIN away. Callers then join only as guests.</label>}</Dialog>
}

/** The meeting as it goes on: who is in, who talks, and for hosts the controls. */
function InRoom({ room, v }: { room: Room; v: RoomView }) {
  const [busy, setBusy] = useState(false), [ending, setEnding] = useState(false)
  const act = async (action: string, key?: string) => { setBusy(true); try { await api(`/rooms/${room.id}/control`, { action, ...(key ? { key } : {}) }) } catch (e) { toast((e as Error).message) } finally { setBusy(false); setEnding(false) } }
  const leave = async () => { setBusy(true); try { await mode.leaveRoom(room.id); onRoom({ ...v, you: null, control: false, members: [] }) } catch (e) { toast((e as Error).message) } finally { setBusy(false) } }
  return <section className="stack" style={{ background: 'var(--surface)', border: '1px solid var(--line)', borderRadius: 11, padding: 14 }} aria-label={`Meeting in ${room.name}`}>
    <div className="row"><b>{room.name}</b>{v.locked && <Tag tone="warn">Locked</Tag>}{!v.hostIn && <Tag>No host in yet</Tag>}<small className="dim">{v.members.length} {v.members.length === 1 ? 'person' : 'people'}</small>
      <span className="push row nowrap">{v.control && <><Btn disabled={busy} icon={MicOff} onClick={() => void act('mute-others')}>{v.you ? 'Mute everyone else' : 'Mute everyone'}</Btn><Btn disabled={busy} icon={v.locked ? LockOpen : Lock} onClick={() => void act(v.locked ? 'unlock' : 'lock')}>{v.locked ? 'Unlock' : 'Lock'}</Btn><Btn kind="danger" disabled={busy} onClick={() => setEnding(true)}>End for everyone</Btn></>}
        {v.you && <Btn kind="danger" icon={PhoneOff} disabled={busy} onClick={() => void leave()}>Leave</Btn>}</span></div>
    <div className="list" style={{ padding: 0 }}>{v.members.map(m => <div key={m.key} className="row nowrap" style={{ padding: '6px 0' }}>
      <span aria-label={m.talking ? 'Talking' : undefined} title={m.talking ? 'Talking' : undefined} style={{ width: 8, height: 8, borderRadius: 4, background: m.talking ? 'var(--live)' : 'transparent', border: '1px solid var(--line2)', flex: 'none' }} />
      <span>{m.name}{m.key === v.you && ' (you)'}</span>{m.host && <Tag tone="good">Host</Tag>}{m.muted && <Tag>Muted</Tag>}{m.waiting && <Tag>Joining</Tag>}
      {v.control && m.key !== v.you && !m.waiting && <span className="push row nowrap"><Btn kind="quiet" disabled={busy} icon={m.muted ? Mic : MicOff} onClick={() => void act(m.muted ? 'unmute' : 'mute', m.key)}>{m.muted ? 'Unmute' : 'Mute'}</Btn><Btn kind="quiet" disabled={busy} icon={UserMinus} onClick={() => void act('remove', m.key)}>Remove</Btn></span>}</div>)}</div>
    {ending && <Dialog title={`End the meeting in ${room.name}?`} onClose={() => setEnding(false)} foot={<><Btn onClick={() => setEnding(false)}>Keep it going</Btn><Btn kind="danger" disabled={busy} onClick={() => void act('end')}>End for everyone</Btn></>}><p>Everyone in the room is disconnected, callers too.</p></Dialog>}</section>
}

/** One file per meeting, for the room's owner and the admins. */
function Recordings({ room }: { room: Room }) {
  const [list, setList] = useState<{ id: string; startedAt: string; endedAt: string }[]>(), [play, setPlay] = useState('')
  useEffect(() => { void api<{ recordings: { id: string; startedAt: string; endedAt: string }[] }>(`/rooms/${room.id}/recordings`).then(x => setList(x.recordings)).catch(() => setList([])) }, [room.id])
  const when = (s: string) => new Date(s).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  if (!list?.length) return room.record ? <p className="dim">No recordings yet.</p> : null
  return <section className="stack"><b>Recordings</b>{list.map(r => { const src = `/api/rooms/${room.id}/recordings/${r.id}`; return <div key={r.id} className="stack" style={{ gap: 4 }}>
    <div className="row nowrap"><span>{when(r.startedAt)}, {Math.max(1, Math.round((+new Date(r.endedAt) - +new Date(r.startedAt)) / 60000))} min</span><span className="push row nowrap">{play !== r.id && <Btn kind="quiet" onClick={() => setPlay(r.id)}>Listen</Btn>}<a className="btn quiet" href={src} download aria-label="Download"><Download size={16} aria-hidden /></a></span></div>
    {play === r.id && <audio controls autoPlay src={src} onError={() => { setPlay(''); toast('This recording is not available.') }} style={{ width: '100%', height: 36 }} />}</div> })}</section>
}
