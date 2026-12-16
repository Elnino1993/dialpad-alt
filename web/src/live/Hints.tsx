import { useCallback, useEffect, useState } from 'react'
import { Plus } from 'lucide-react'
import { Btn, Dialog, Empty, Field, Page, Seg, Table, Tag } from '../components/ui'
import { toast } from '../store'
import { api } from './api'

type Kind = 'hint' | 'alarm'
interface Card { id: string; kind: Kind; name: string; phrases: string[]; text: string; deptId: string | null; mine: boolean }
interface Data { cards: Card[]; depts: { id: string; name: string }[]; max: number; /** May keep cards for all departments: an admin. */ all: boolean }
const KIND: [Kind, string][] = [['hint', 'Hint for the agent'], ['alarm', 'Alarm for supervisors']]
const split = (s: string) => [...new Set(s.split(/[\n,]+/).map(x => x.trim().replace(/\s+/g, ' ')).filter(Boolean))]

/** Words the customer says on a call: a hint for the agent, or an alarm for the supervisors of the agent's department. Admins keep all cards, supervisors those of their departments. */
export function HintsPage() {
  const [d, setD] = useState<Data>(), [err, setErr] = useState(''), [edit, setEdit] = useState<Card>(), [words, setWords] = useState(''), [busy, setBusy] = useState(false), [gone, setGone] = useState<Card>()
  const load = useCallback(() => api<Data>('/hints').then(x => { setD(x); setErr('') }).catch(e => setErr(e.message)), [])
  useEffect(() => { void load() }, [load])
  const dept = (id: string | null) => id ? d?.depts.find(x => x.id === id)?.name ?? 'Another department' : 'All departments', admin = !!d?.all
  const open = (c: Card) => { setWords(c.phrases.join('\n')); setEdit(c) }
  const fresh = () => open({ id: '', kind: 'hint', name: '', phrases: [], text: '', deptId: admin ? null : d?.depts[0]?.id ?? null, mine: true })
  const go = async (work: () => Promise<unknown>, done: string) => { setBusy(true); try { await work(); setEdit(undefined); setGone(undefined); await load(); toast(done) } catch (e) { toast((e as Error).message) } finally { setBusy(false) } }
  const phrases = split(words), bad = phrases.find(p => p.length < 2 || p.length > 60)
  const save = () => { if (!edit) return; const b = { kind: edit.kind, name: edit.name.trim(), phrases, text: edit.kind === 'hint' ? edit.text.trim() : '', deptId: edit.deptId }; void go(() => edit.id ? api('/hints/' + edit.id, b, 'PUT') : api('/hints', b), 'Card saved. It applies to calls from now on.') }
  const ready = !!edit && !!edit.name.trim() && phrases.length > 0 && phrases.length <= 30 && !bad && (edit.kind === 'alarm' || !!edit.text.trim())
  return <Page wide title="Hints and alarms" intro="When a customer says one of these words on a call with live text, the agent sees a short hint, or the supervisors of the agent’s department get an alarm with a button to listen. Each card at most once per call."
    actions={d && (admin || d.depts.length > 0) && <Btn kind="primary" icon={Plus} disabled={d.cards.length >= d.max} onClick={fresh}>Add card</Btn>}>
    {err ? <Empty title="Cards did not load">{err} <Btn onClick={() => void load()}>Try again</Btn></Empty> : !d ? <p className="dim">Loading</p> : <>
      {!admin && !d.depts.length && <p className="dim">You are not in a department, so you can only read these cards.</p>}
      <Table rows={d.cards} empty="No cards yet. Add words like “lawyer” or “cancel” to be told when a customer says them." onRow={c => c.mine ? open(c) : undefined} cols={[
        { key: 'name', label: 'Card', sort: c => c.name, render: c => <span><b>{c.name}</b>{c.text && <small style={{ display: 'block' }}>{c.text}</small>}</span> },
        { key: 'kind', label: 'Kind', sort: c => c.kind, render: c => c.kind === 'alarm' ? <Tag tone="bad">Alarm</Tag> : <Tag tone="info">Hint</Tag> },
        { key: 'p', label: 'Words', render: c => c.phrases.join(', ') }, { key: 'd', label: 'For', sort: c => dept(c.deptId), render: c => dept(c.deptId) },
        { key: 'a', label: '', render: c => c.mine ? null : <span className="dim">Admins change it</span> }]} />
      {d.cards.length >= d.max && <p className="dim">A company can have up to {d.max} cards. Delete one to add another.</p>}</>}
    {edit && <Dialog side title={edit.id ? edit.name || 'Card' : 'Add card'} onClose={() => setEdit(undefined)} foot={<>{edit.id && <Btn kind="quiet" disabled={busy} onClick={() => setGone(edit)}>Delete</Btn>}<Btn kind="primary" disabled={busy || !ready} onClick={save}>Save card</Btn></>}>
      <Seg label="Kind" value={edit.kind} options={KIND} onChange={kind => setEdit({ ...edit, kind })} />
      <Field label="Name"><input autoFocus maxLength={80} placeholder={edit.kind === 'alarm' ? 'Legal threat' : 'Stairs and elevators'} value={edit.name} onChange={e => setEdit({ ...edit, name: e.target.value })} /></Field>
      <Field label="Words or phrases, one per line" hint={bad ? `“${bad}” must be 2 to 60 characters.` : `Any of them, as whole words, in any case. Up to 30. ${phrases.length ? `${phrases.length} now.` : ''}`}><textarea rows={6} placeholder={edit.kind === 'alarm' ? 'lawyer\ncancel my order\ncomplaint' : 'stairs\nthird floor\nelevator'} value={words} onChange={e => setWords(e.target.value)} /></Field>
      {edit.kind === 'hint' && <Field label="Hint the agent sees" hint="Up to 200 characters."><textarea rows={3} maxLength={200} placeholder="Ask which floor, and whether there is an elevator." value={edit.text} onChange={e => setEdit({ ...edit, text: e.target.value })} /></Field>}
      <Field label="For calls of" hint="The department of the agent on the call."><select value={edit.deptId ?? ''} onChange={e => setEdit({ ...edit, deptId: e.target.value || null })}>{admin && <option value="">All departments</option>}{d?.depts.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field></Dialog>}
    {gone && <Dialog title={`Delete ${gone.name}?`} onClose={() => setGone(undefined)} foot={<><Btn onClick={() => setGone(undefined)}>Keep it</Btn><Btn kind="danger" disabled={busy} onClick={() => void go(() => api('/hints/' + gone.id, undefined, 'DELETE'), 'Card deleted.')}>Delete</Btn></>}><p>These words will no longer bring {gone.kind === 'alarm' ? 'an alarm' : 'a hint'} on calls.</p></Dialog>}</Page>
}
