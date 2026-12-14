import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Download, MessageSquare, Phone, Plus, SkipForward, Upload } from 'lucide-react'
import { Btn, Dialog, Empty, Field, IconBtn, Page, SearchBox, Seg, Table, Tag, type Tone } from '../components/ui'
import { ME, mode } from '../mode'
import type { Contact } from '../data/types'
import { ago, callBlock, clock, day, downloadCsv, firstName, fmtPhone, toE164, unnamed } from '../lib'
import { addContacts, addList, contactOf, deptName, dialContact, finishItem, patchCallback as patch, sendSms, toast, useStore, userName } from '../store'
import { ContactPanel } from './Inbox'

const why: Record<string, [string, Tone]> = { missed: ['Nobody answered', 'bad'], abandoned: ['Hung up waiting', 'warn'], voicemail: ['Left voicemail', 'info'], callback: ['Asked for a call back', 'warn'] }

export function Callbacks() {
  const all = useStore(s => s.callbacks), users = useStore(s => s.users), call = useStore(s => s.call), go = useNavigate()
  const [f, setF] = useState<'open' | 'mine' | 'none' | 'done'>('open')
  const rows = all.filter(c => contactOf(c.contactId) && (f === 'done' ? c.done : !c.done && (f === 'open' || (f === 'mine' ? c.ownerId === ME : !c.ownerId)))).sort((a, b) => a.at - b.at)
  return <Page wide title="Callbacks" intro="Everyone who called and did not reach a person. The longest wait is on top."
    actions={<Seg label="Show" value={f} onChange={setF} options={[['open', 'All open'], ['none', 'No owner'], ['mine', 'Mine'], ['done', 'Done']]} />}>
    <Table rows={rows} empty={f === 'done' ? 'Nothing finished yet' : 'No one is waiting for a call back'} cols={[
      { key: 'who', label: 'Customer', sort: r => contactOf(r.contactId)!.name, render: r => { const c = contactOf(r.contactId)!; return <button type="button" className="person rowlink" onClick={() => go('/inbox/' + c.id)}><span><b>{c.name}</b>{!unnamed(c.name) && <small>{fmtPhone(c.phone)}</small>}</span></button> } },
      { key: 'at', label: 'Waiting', sort: r => -r.at, render: r => r.done ? <span className="dim">{day(r.at)}</span> : <b>{ago(r.at)}</b> },
      { key: 'reason', label: 'What happened', render: r => <Tag tone={why[r.reason]?.[1]}>{why[r.reason]?.[0] ?? r.reason}</Tag> },
      { key: 'dept', label: 'Called', render: r => deptName(r.deptId) },
      { key: 'att', label: 'Tries', num: true, sort: r => r.attempts, render: r => r.attempts },
      { key: 'own', label: 'Owner', render: r => <select aria-label={`Owner for ${contactOf(r.contactId)!.name}`} value={r.ownerId ?? ''} onChange={e => patch(r.id, { ownerId: e.target.value || undefined })}><option value="">No owner</option>{users.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}</select> },
      { key: 'act', label: '', render: r => {
        const c = contactOf(r.contactId)!
        return <span className="row nowrap">
          {!mode.live && <IconBtn label={r.textedBack ? `${c.name} was already texted` : `Text ${c.name}: sorry we missed you`} icon={MessageSquare} disabled={r.textedBack || c.dnc} onClick={() => { sendSms(c.id, `Hi ${c.name.split(' ')[0]}, sorry we missed your call. When is a good time to call you back?`); patch(r.id, { textedBack: true }); toast(`Text sent to ${c.name}.`) }} />}
          <Btn icon={Phone} disabled={!!call || c.dnc} onClick={() => dialContact(c)}>Call back</Btn>
          <Btn kind="quiet" onClick={() => { patch(r.id, { done: !r.done }); if (!r.done) toast('Marked as done.', () => patch(r.id, { done: false })) }}>{r.done ? 'Reopen' : 'Done'}</Btn></span>
      } },
    ]} /></Page>
}

const stageTone: Record<string, Tone> = { New: 'info', Quoted: 'warn', Booked: 'good', Lost: 'mute' }

export function Contacts() {
  const contacts = useStore(s => s.contacts), call = useStore(s => s.call), go = useNavigate()
  const [q, setQ] = useState(''), [stage, setStage] = useState('All'), [open, setOpen] = useState<string>(), [add, setAdd] = useState(false)
  const k = q.toLowerCase(), c = contacts.find(x => x.id === open)
  const rows = contacts.filter(x => (stage === 'All' || (stage === 'DNC' ? x.dnc : x.stage === stage)) && (!k || [x.name, x.email, x.city, fmtPhone(x.phone), x.phone].some(v => v.toLowerCase().includes(k))))
  const importCsv = async (file?: File) => {
    if (!file) return
    const [head, ...lines] = (await file.text()).replace(/^﻿/, '').split(/\r?\n/).filter(Boolean).map(l => l.split(',').map(x => x.trim().replace(/^"|"$/g, '')))
    const ni = head?.findIndex(h => /name/i.test(h)) ?? -1, pi = head?.findIndex(h => /phone/i.test(h)) ?? -1
    if (ni < 0 || pi < 0) return toast('The file needs a "name" and a "phone" column in the first row.')
    const good = lines.filter(l => l[ni] && toE164(l[pi] ?? '')).map(l => ({ name: l[ni].slice(0, 120), phone: l[pi] })).slice(0, 5000)
    if (!good.length) return toast('No valid US numbers in this file.')
    try { const n = await addContacts(good); toast(`${n} added, ${lines.length - n} skipped as duplicate or invalid.`) } catch (e) { toast((e as Error).message) }
  }
  return <Page wide title="Contacts" intro="Customers shared by the whole company." actions={<>
    <label className="btn plain"><Upload size={16} aria-hidden />Import CSV<input className="sr" type="file" accept=".csv,text/csv" onChange={e => { void importCsv(e.target.files?.[0]); e.target.value = '' }} /></label>
    <Btn icon={Download} onClick={() => downloadCsv('contacts', ['Name', 'Phone', 'Email', 'From', 'To', 'Stage', 'Do not call'], rows.map(r => [r.name, fmtPhone(r.phone), r.email, r.from, r.to, r.stage, r.dnc ? 'Yes' : 'No']))}>Export</Btn>
    <Btn kind="primary" icon={Plus} onClick={() => setAdd(true)}>Add contact</Btn></>}>
    <div className="row"><SearchBox placeholder="Name, number, city" value={q} onChange={setQ} /><Seg label="Stage" value={stage} onChange={setStage} options={[['All', 'All'], ['New', 'New'], ['Quoted', 'Quoted'], ['Booked', 'Booked'], ['Lost', 'Lost'], ['DNC', 'Do not call']]} /></div>
    <Table rows={rows} onRow={r => setOpen(r.id)} cols={[
      { key: 'name', label: 'Name', sort: r => r.name }, { key: 'phone', label: 'Phone', render: r => fmtPhone(r.phone) },
      { key: 'route', label: 'Move', render: r => r.from ? `${r.from} to ${r.to}` : <span className="dim">Not set</span> }, { key: 'date', label: 'Moving', sort: r => r.moveDate, render: r => r.moveDate ? day(r.moveDate) : '' },
      { key: 'stage', label: 'Stage', sort: r => r.stage, render: r => r.dnc ? <Tag tone="bad">Do not call</Tag> : <Tag tone={stageTone[r.stage]}>{r.stage}</Tag> },
      { key: 'owner', label: 'Owner', sort: r => userName(r.ownerId), render: r => userName(r.ownerId) },
      { key: 'a', label: '', render: r => <IconBtn label={`Call ${r.name}`} icon={Phone} disabled={!!call || r.dnc} onClick={() => dialContact(r)} /> }]} />
    {c && <Dialog side title={c.name} onClose={() => setOpen(undefined)} foot={<><Btn onClick={() => go('/inbox/' + c.id)}>Open conversation</Btn><Btn kind="call" icon={Phone} disabled={!!call || c.dnc} onClick={() => { setOpen(undefined); dialContact(c) }}>Call</Btn></>}><ContactPanel c={c} /></Dialog>}
    {add && <AddContact onClose={() => setAdd(false)} />}</Page>
}
function AddContact({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState(''), [ph, setPh] = useState(''), [err, setErr] = useState(''), contacts = useStore(s => s.contacts)
  const save = async () => {
    const p = toE164(ph), dup = contacts.find(c => c.phone === p)
    if (!name.trim()) return setErr('Enter a name.')
    if (!p) return setErr('Enter a 10-digit US number.')
    if (dup) return setErr(`${dup.name} already has this number.`)
    try { await addContacts([{ name: name.trim(), phone: p }]); toast('Contact added.'); onClose() } catch (e) { setErr((e as Error).message) }
  }
  return <Dialog title="Add contact" onClose={onClose} foot={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" onClick={() => void save()}>Add contact</Btn></>}>
    <Field label="Name"><input autoFocus value={name} onChange={e => setName(e.target.value)} /></Field><Field label="Phone"><input inputMode="tel" value={ph} onChange={e => setPh(e.target.value)} /></Field>{err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}</Dialog>
}

export function Dialer() {
  const lists = useStore(s => s.lists), call = useStore(s => s.call), contacts = useStore(s => s.contacts)
  const me = useStore(s => s.users.find(u => u.id === ME)), [lid, setLid] = useState(lists[0]?.id), [skip, setSkip] = useState<string[]>([]), [creating, setCreating] = useState(false), [name, setName] = useState(''), [stage, setStage] = useState('New'), [script, setScript] = useState('Hi {first}, this is {agent}. Is now a good time to talk about your move to {to}?')
  const l = lists.find(x => x.id === lid) ?? lists[0] ?? { id: '', name: '', script: '', contactIds: [], done: [] }, left = l.contactIds.filter(id => !l.done.includes(id)), queue = [...left.filter(id => !skip.includes(id)), ...skip.filter(id => left.includes(id))]
  const live = call?.contactId && l.contactIds.includes(call.contactId) ? call.contactId : undefined, c = contactOf(live ?? queue[0]), b = c && callBlock(c)
  const fill = (t: string, x: Contact) => t.replace('{first}', firstName(x.name, 'there')).replace('{agent}', me?.name.split(' ')[0] ?? '').replace('{from}', x.from || 'your city').replace('{to}', x.to || 'your new home')
  const matching = contacts.filter(x => x.stage === stage && !x.dnc && !!toE164(x.phone))
  const create = async () => { try { setLid(await addList(name.trim(), script, matching.map(x => x.id))); setSkip([]); setCreating(false); setName('') } catch (e) { toast((e as Error).message) } }
  const drop = (x: Contact) => finishItem(l.id, x.id)
  return <div className="dialer"><section className="col" aria-label="Call lists" style={{ background: 'var(--surface)' }}><div className="colhead"><div className="row nowrap"><h1>Call lists</h1><IconBtn className="push" label="New list" icon={Plus} onClick={() => setCreating(true)} /></div></div>
    <div className="scroll">{lists.map(x => <button type="button" className="listbtn" key={x.id} aria-current={x.id === lid} onClick={() => { setLid(x.id); setSkip([]) }}><b>{x.name}</b><progress max={x.contactIds.length || 1} value={x.done.length} aria-label={`${x.done.length} of ${x.contactIds.length} called`} /><small>{x.done.length} of {x.contactIds.length} called</small></button>)}</div></section>
    <div style={{ overflow: 'auto' }}>{!c ? lists.length ? <Empty title="This list is finished">Pick another list, or create a new one from contacts.</Empty> : <Empty title="No call lists yet"><Btn icon={Plus} onClick={() => setCreating(true)}>Create the first list</Btn></Empty> : <Page title={c.name} intro={[!unnamed(c.name) && fmtPhone(c.phone), c.city && `${c.city}, ${c.state}`, c.tz && `${clock(Date.now(), c.tz)} their time`].filter(Boolean).join(', ')} actions={<>
      {b?.hard ? <Btn onClick={() => drop(c)}>Remove from list</Btn> : <Btn icon={SkipForward} disabled={!!call || queue.length < 2} onClick={() => setSkip([...skip.filter(x => x !== c.id), c.id])}>Skip</Btn>}
      <Btn kind="call" icon={Phone} disabled={!!call || !!b?.hard} onClick={() => dialContact(c)}>Call {firstName(c.name, 'customer')}</Btn></>}>
      {b && <div className="banner">{b.why}</div>}
      <section className="panel pad stack"><h2>What to say</h2><p className="script">{fill(l.script, c)}</p></section>
      <div className="two"><section className="panel pad stack"><h2>Customer</h2><ContactPanel c={c} /></section>
        <section className="panel"><h2>Up next</h2><div className="list">{queue.filter(x => x !== c.id).slice(0, 8).map(x => { const n = contactOf(x)!; return <div className="row nowrap" key={x}><span><b>{n.name}</b><br /><small>{n.from ? `${n.from} to ${n.to}` : fmtPhone(n.phone)}</small></span><span className="push dim" style={{ whiteSpace: 'nowrap' }}>{n.tz && clock(Date.now(), n.tz)}</span></div> })}{queue.filter(x => x !== c.id).length === 0 && <div className="dim">This is the last one.</div>}</div></section></div></Page>}</div>
    {creating && <Dialog title="New call list" onClose={() => setCreating(false)} foot={<><Btn onClick={() => setCreating(false)}>Cancel</Btn><Btn kind="primary" disabled={!name.trim() || !matching.length} onClick={() => void create()}>Create list</Btn></>}>
      <Field label="List name"><input autoFocus value={name} onChange={e => setName(e.target.value)} /></Field><Field label="Add contacts in stage" hint={`${matching.length} contacts. Do-not-call numbers are left out.`}><select value={stage} onChange={e => setStage(e.target.value)}>{['New', 'Quoted', 'Booked', 'Lost'].map(x => <option key={x}>{x}</option>)}</select></Field><Field label="What to say" hint="{first}, {agent}, {from} and {to} are filled in for each customer."><textarea maxLength={2000} value={script} onChange={e => setScript(e.target.value)} /></Field></Dialog>}</div>
}
