import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Plus } from 'lucide-react'
import { Btn, Dialog, Field, Page, Table } from '../components/ui'
import { dayTime, fmtPhone } from '../lib'
import { toast, useStore } from '../store'
import { api } from './api'

interface Address { id: string; label: string; line1: string; line2: string; city: string; state: string; zip: string; check?: 'waiting' | 'valid' | 'invalid'; reason?: string | null }
interface NumberRow { e164: string; addressId: string | null; byHand: boolean; state: string | null; stateText: string | null; reason: string | null }
interface Data { notice: { version: number; text: string }; accepted: { at: string; by: string | null; version: number; current: boolean } | null; mayAccept: boolean; addresses: Address[]
  offices: { id: string; name: string; addressId: string | null }[]; people: { id: string; name: string; officeId: string | null; addressId: string | null }[]; devices: { id: string; name: string; mac: string; addressId: string | null }[]; numbers: NumberRow[] }
const STATES = 'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR'.split(' ')
const one = (a: Address) => `${a.line1}${a.line2 ? ', ' + a.line2 : ''}, ${a.city}, ${a.state} ${a.zip}`
const EMPTY = { label: '', line1: '', line2: '', city: '', state: 'FL', zip: '' }

/** Shown to the company owner on every screen until the notice is accepted. Calls are not blocked by it. */
export function E911Banner() {
  const [needed, setNeeded] = useState(false), changed = useStore(s => s.reloads)
  useEffect(() => { void api<{ needed: boolean }>('/admin/e911/status').then(x => setNeeded(x.needed)).catch(() => {}) }, [changed])
  return needed ? <div className="banner" role="status" style={{ borderRadius: 0 }}><span>Calls to 911 do not work on this service yet. Read the notice and accept it.</span><Link className="btn plain" to="/admin/e911">Open 911 addresses</Link></div> : null
}

export function E911Page() {
  const [d, setD] = useState<Data>(), [err, setErr] = useState(''), [edit, setEdit] = useState<Partial<Address> & typeof EMPTY>(), [gone, setGone] = useState<Address>(), [bad, setBad] = useState('')
  const load = useCallback(() => api<Data>('/admin/e911').then(x => { setD(x); setErr('') }).catch(e => setErr(e.message)), [])
  useEffect(() => { void load() }, [load])
  const act = async (f: () => Promise<unknown>, done: string) => { try { await f(); toast(done); await load(); return true } catch (e) { toast((e as Error).message); return false } }
  const assign = (kind: string, id: string, addressId: string) => void act(() => api('/admin/e911/assign', { kind, id, addressId: addressId || null }, 'PUT'), 'Saved.')
  const pick = (kind: string, id: string, value: string | null, label: string) => <select aria-label={label} value={value ?? ''} onChange={e => assign(kind, id, e.target.value)}><option value="">No address</option>{d?.addresses.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}</select>
  const save = async () => { if (!edit) return; setBad(''); const { id, ...b } = edit; try { await api(id ? '/admin/e911/addresses/' + id : '/admin/e911/addresses', b, id ? 'PUT' : 'POST'); setEdit(undefined); toast('Address saved.'); await load() } catch (e) { setBad((e as Error).message) } }
  const valid = !!edit && edit.label.trim() && edit.line1.trim() && edit.city.trim() && /^\d{5}(-\d{4})?$/.test(edit.zip)
  const f = (k: keyof typeof EMPTY, label: string, hint?: string, max = 100) => <Field label={label} hint={hint}><input maxLength={max} value={edit![k]} onChange={e => setEdit({ ...edit!, [k]: e.target.value })} /></Field>
  const carrierText = (x: Address) => x.check === 'valid' ? 'Found' : x.check === 'invalid' ? <span style={{ color: 'var(--bad)' }}>{x.reason ?? 'Not found'}</span> : <small className="dim">Checked when a number uses it</small>
  const numberText = (x: NumberRow) => x.byHand ? <small className="dim">Sent by the operator</small> : !x.state ? <small className="dim">No address</small> : <>{x.state === 'failed' ? <span style={{ color: 'var(--bad)' }}>{x.stateText}</span> : x.stateText}{x.reason && <div><small>{x.reason}</small></div>}</>
  return <Page wide title="911 addresses" intro="The address of each office, person, desk phone and number. A person’s own address is used before the address of their office. Each number’s address is sent to our carrier, which checks it first.">{err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}{d && <>
    <section className="panel pad stack"><h2>Calls to 911</h2><p>{d.notice.text}</p>
      {d.accepted?.current ? <small>Accepted by {d.accepted.by ?? 'a former owner'} on {dayTime(Date.parse(d.accepted.at))}.</small> : d.mayAccept ? <div><Btn kind="primary" onClick={() => void act(() => api('/admin/e911/accept', { version: d.notice.version }), 'Notice accepted.')}>I have read this and accept</Btn></div> : <small>Not accepted yet. Only the owner of the company can accept it.</small>}</section>
    <section className="stack"><div className="row"><h2>Addresses</h2><Btn className="push" kind="primary" icon={Plus} onClick={() => { setBad(''); setEdit({ ...EMPTY }) }}>Add address</Btn></div>
      <Table rows={d.addresses} empty="No addresses yet" onRow={x => { setBad(''); setEdit({ ...x }) }} cols={[{ key: 'label', label: 'Name', sort: x => x.label, render: x => <b>{x.label}</b> }, { key: 'where', label: 'Address', render: one }, { key: 'check', label: 'Carrier check', render: carrierText }]} /></section>
    <section className="stack"><h2>Numbers</h2><Table rows={d.numbers.map(x => ({ ...x, id: x.e164 }))} empty="No numbers" cols={[{ key: 'n', label: 'Number', sort: x => x.e164, render: x => fmtPhone(x.e164) }, { key: 'a', label: 'Address', render: x => pick('number', x.e164, x.addressId, `Address of ${fmtPhone(x.e164)}`) }, { key: 's', label: 'At the carrier', render: numberText }]} /></section>
    <section className="stack"><h2>Offices</h2><Table rows={d.offices} empty="No offices. Add them under Offices." cols={[{ key: 'n', label: 'Office', render: x => x.name }, { key: 'a', label: 'Address', render: x => pick('office', x.id, x.addressId, `Address of ${x.name}`) }]} /></section>
    <section className="stack"><h2>People</h2><Table rows={d.people} empty="No people" cols={[{ key: 'n', label: 'Person', sort: x => x.name, render: x => x.name }, { key: 'a', label: 'Own address', render: x => pick('person', x.id, x.addressId, `Address of ${x.name}`) },
      { key: 'o', label: 'Used for 911', render: x => { const a = d.addresses.find(y => y.id === (x.addressId ?? d.offices.find(o => o.id === x.officeId)?.addressId)); return a ? a.label : <span style={{ color: 'var(--bad)' }}>None</span> } }]} /></section>
    <section className="stack"><h2>Desk phones</h2><Table rows={d.devices} empty="No desk phones" cols={[{ key: 'n', label: 'Phone', render: x => x.name || x.mac }, { key: 'a', label: 'Address', render: x => pick('device', x.id, x.addressId, `Address of ${x.name || x.mac}`) }]} /></section></>}
    {edit && <Dialog title={edit.id ? edit.label : 'Add address'} onClose={() => setEdit(undefined)} foot={<>{edit.id && <Btn kind="quiet" onClick={() => { const x = d?.addresses.find(y => y.id === edit.id); setEdit(undefined); if (x) setGone(x) }}>Delete</Btn>}<Btn kind="primary" disabled={!valid} onClick={() => void save()}>Save</Btn></>}>
      {bad && <p role="alert" style={{ color: 'var(--bad)' }}>{bad}</p>}{f('label', 'Name', 'For example Main office.', 80)}{f('line1', 'Street address')}{f('line2', 'Suite, floor or room', 'What a responder needs to find the right door.', 60)}{f('city', 'City', undefined, 60)}
      <Field label="State"><select value={edit.state} onChange={e => setEdit({ ...edit, state: e.target.value })}>{STATES.map(s => <option key={s}>{s}</option>)}</select></Field><Field label="ZIP code" hint="5 digits, or 5+4."><input inputMode="numeric" maxLength={10} value={edit.zip} onChange={e => setEdit({ ...edit, zip: e.target.value })} /></Field></Dialog>}
    {gone && <Dialog title={`Delete ${gone.label}?`} onClose={() => setGone(undefined)} foot={<><Btn onClick={() => setGone(undefined)}>Keep it</Btn><Btn kind="danger" onClick={() => { const x = gone; setGone(undefined); void act(() => api('/admin/e911/addresses/' + x.id, undefined, 'DELETE'), 'Address deleted.') }}>Delete</Btn></>}><p>Offices, people and phones that use it will have no address.</p></Dialog>}
  </Page>
}
