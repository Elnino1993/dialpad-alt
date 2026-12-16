import { useCallback, useEffect, useState } from 'react'
import { Plus } from 'lucide-react'
import { Btn, Dialog, Empty, Field, Page, Seg, Table, Tag, Toggle, type Tone } from '../components/ui'
import type { Activity } from '../data/types'
import { dayTime, fmtDur } from '../lib'
import { ME } from '../mode'
import { CallCard } from '../pages/Inbox'
import { contactOf, deptName, toast, useStore, userName, inTeam } from '../store'
import { api } from './api'

interface Card { id: string; name: string; items: string[]; deptId: string | null }
interface Review { id: string; reviewerId: string; cardName: string; checks: { item: string; met: boolean }[]; note: string; at: number; seen: boolean }
export const scoreTone = (n: number): Tone => n >= 80 ? 'good' : n >= 60 ? 'warn' : 'bad'
const fresh = (): Card => ({ id: '', name: '', items: [], deptId: null })

function ReviewForm({ a, cards, old, onDone }: { a: Activity; cards: Card[]; old?: Review; onDone: () => void }) {
  const first = cards.find(c => c.name === old?.cardName) ?? cards.find(c => c.deptId === a.deptId) ?? cards.find(c => !c.deptId) ?? cards[0]
  const [cardId, setCardId] = useState(first?.id ?? ''), [met, setMet] = useState<string[]>(old?.checks.filter(c => c.met).map(c => c.item) ?? []), [note, setNote] = useState(old?.note ?? ''), [busy, setBusy] = useState(false), card = cards.find(c => c.id === cardId)
  const save = async () => { setBusy(true); try { await api(`/calls/${a.id}/review`, { cardName: card!.name, checks: card!.items.map(item => ({ item, met: met.includes(item) })), note }); toast(`Review sent to ${userName(a.agentId)}.`); onDone() } catch (e) { toast((e as Error).message) } finally { setBusy(false) } }
  return <><h3>Your review</h3>{!card ? <p className="dim">Create a checklist first.</p> : <>{cards.length > 1 && <Field label="Checklist"><select value={cardId} onChange={e => { setCardId(e.target.value); setMet([]) }}>{cards.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>}
    {card.items.map(t => <label className="row nowrap" key={t}><input type="checkbox" checked={met.includes(t)} onChange={e => setMet(e.target.checked ? [...met, t] : met.filter(x => x !== t))} />{t}</label>)}
    <Field label="Feedback"><textarea maxLength={2000} placeholder="What went well, and one thing to try next time" value={note} onChange={e => setNote(e.target.value)} /></Field><div><Btn kind="primary" disabled={busy} onClick={() => void save()}>{old ? 'Update review' : 'Send review'}</Btn></div></>}</>
}
const Given = ({ r }: { r: Review }) => <section className="stack"><h3>Feedback from {userName(r.reviewerId)}</h3>{r.note && <p>{r.note}</p>}<ul style={{ margin: 0, paddingLeft: 0, listStyle: 'none' }}>{r.checks.map(c => <li className="row nowrap" key={c.item}><Tag tone={c.met ? 'good' : 'bad'}>{c.met ? 'Yes' : 'No'}</Tag>{c.item}</li>)}</ul></section>

export default function LiveCoaching() {
  const acts = useStore(s => s.activities), users = useStore(s => s.users), depts = useStore(s => s.depts), changed = useStore(s => s.reloads), boss = users.find(u => u.id === ME)?.role !== 'Agent'
  const [d, setD] = useState<{ cards: Card[]; reviews: Review[] }>(), [err, setErr] = useState(''), [tab, setTab] = useState<'calls' | 'cards'>('calls'), [who, setWho] = useState(''), [open, setOpen] = useState<string>(), [edit, setEdit] = useState<Card>(), [items, setItems] = useState('')
  const load = useCallback(() => api<{ cards: Card[]; reviews: Review[] }>('/coaching').then(x => { setD(x); setErr('') }).catch(e => setErr(e.message)), []), reviewedCount = acts.filter(a => a.reviewed).length
  useEffect(() => { void load() }, [load, changed, reviewedCount])
  if (!d) return <Page title="Coaching">{err ? <Empty title="Coaching did not load">{err} <Btn onClick={() => void load()}>Try again</Btn></Empty> : <p className="dim">Loading</p>}</Page>
  const of = (id: string) => d.reviews.find(r => r.id === id), rows = acts.filter(a => a.kind === 'call' && a.status === 'answered' && a.agentId && (boss ? !who || a.agentId === who : a.agentId === ME) && (a.score != null || a.recorded || of(a.id))), call = rows.find(a => a.id === open), r = call && of(call.id)
  const show = (a: Activity) => { setOpen(a.id); const x = of(a.id); if (x && !x.seen && a.agentId === ME) void api(`/calls/${a.id}/review/seen`, {}).then(load).catch(() => {}) }
  const saveCard = async () => { if (!edit) return; const b = { name: edit.name.trim(), items: [...new Set(items.split('\n').map(x => x.trim()).filter(x => x.length > 1))].slice(0, 15), deptId: edit.deptId }; try { await api('/scorecards' + (edit.id && '/' + edit.id), b, edit.id ? 'PUT' : 'POST'); setEdit(undefined); await load(); toast('Checklist saved. It applies to new calls.') } catch (e) { toast((e as Error).message) } }
  const start = (c: Card) => { setItems(c.items.join('\n')); setEdit(c) }
  return <Page wide title="Coaching" intro={boss ? 'Review real calls against a short checklist and leave feedback.' : 'Your calls, how they went, and feedback from your supervisor.'} actions={boss && <><Seg label="View" value={tab} onChange={setTab} options={[['calls', 'Calls'], ['cards', 'Checklists']]} />{tab === 'cards' && <Btn kind="primary" icon={Plus} onClick={() => start(fresh())}>New checklist</Btn>}</>}>
    {tab === 'calls' ? <>{boss && <div><select aria-label="Person" value={who} onChange={e => setWho(e.target.value)}><option value="">Everyone</option>{users.filter(u => inTeam(u.id)).map(u => <option key={u.id} value={u.id}>{u.name}</option>)}</select></div>}
      <Table rows={rows} empty="No recorded conversations in the last 14 days" onRow={show} cols={[...(boss ? [{ key: 'w', label: 'Person', sort: (a: Activity) => userName(a.agentId), render: (a: Activity) => userName(a.agentId) }] : []), { key: 'c', label: 'Customer', render: a => contactOf(a.contactId)?.name }, { key: 'at', label: 'Call', sort: a => a.at, render: a => `${dayTime(a.at)}, ${fmtDur(a.secs ?? 0)}` },
        { key: 's', label: 'Automatic score', num: true, sort: a => a.score ?? -1, render: a => a.score != null ? <Tag tone={scoreTone(a.score)}>{a.score}</Tag> : '' }, { key: 'r', label: 'Review', render: a => { const x = of(a.id); return !x ? <span className="dim">None yet</span> : <>{x.checks.filter(c => c.met).length} of {x.checks.length} met {!x.seen && a.agentId === ME && <Tag tone="info">New</Tag>}</> } }]} /></>
      : d.cards.length ? <section className="panel">{d.cards.map(c => <div className="setrow" key={c.id} style={{ cursor: 'default' }}><span><b>{c.name}</b><small>{c.deptId ? `For ${deptName(c.deptId)}` : 'For all departments'}. {c.items.join(', ')}</small></span><Btn aria-label={`Edit ${c.name}`} onClick={() => start(c)}>Edit</Btn></div>)}</section> : <Empty title="No checklists yet">Write down what a good call includes. Reviews and automatic scores use this list.</Empty>}
    {call && <Dialog side title={`${userName(call.agentId)}, ${contactOf(call.contactId)?.name ?? 'call'}`} onClose={() => setOpen(undefined)}><CallCard a={call} />{call.agentId === ME ? r ? <Given r={r} /> : <p className="dim">No feedback yet.</p> : <ReviewForm key={call.id + (r?.at ?? '')} a={call} cards={d.cards} old={r} onDone={() => { setOpen(undefined); void load() }} />}</Dialog>}
    {edit && <Dialog title={edit.id ? 'Edit checklist' : 'New checklist'} onClose={() => setEdit(undefined)} foot={<>{edit.id && <Btn kind="quiet" onClick={() => void api('/scorecards/' + edit.id, undefined, 'DELETE').then(() => { setEdit(undefined); void load(); toast('Checklist deleted. Earlier reviews stay.') }).catch(e => toast(e.message))}>Delete</Btn>}<Btn kind="primary" disabled={!edit.name.trim() || !items.trim()} onClick={() => void saveCard()}>Save checklist</Btn></>}>
      <Field label="Name"><input autoFocus maxLength={80} value={edit.name} onChange={e => setEdit({ ...edit, name: e.target.value })} /></Field><Field label="Used for"><select value={edit.deptId ?? ''} onChange={e => setEdit({ ...edit, deptId: e.target.value || null })}><option value="">All departments</option>{depts.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
      <Field label="What a good call includes, one per line" hint="Up to 15 points that can be heard on the call."><textarea rows={8} placeholder={'Asked about stairs and large items\nGave a price\nAgreed the next step'} value={items} onChange={e => setItems(e.target.value)} /></Field></Dialog>}</Page>
}

interface Ai { enabled: boolean; maxPerDay: number; ceiling: number; spentToday: number; spentMonth: number; doneMonth: number; waiting: number; failed: number; connected: boolean; live: boolean; liveServer: boolean }
/** Admin page: switch on, limit, spending. */
export function Summaries() {
  const [d, setD] = useState<Ai>(), [max, setMax] = useState(''), [err, setErr] = useState(''), [ask, setAsk] = useState(false)
  const load = (first = false) => void api<Ai>('/admin/ai').then(x => { setD(x); if (first) setMax(String(x.maxPerDay)); setErr('') }).catch(e => setErr(e.message)); useEffect(() => load(true), [])
  const save = async (p: object, done: string) => { try { await api('/admin/ai', p, 'PATCH'); load(); toast(done) } catch (e) { toast((e as Error).message) } }, usd = (n: number) => '$' + n.toFixed(2)
  return <Page title="Call summaries" intro="After each call: what was said, what to do next, and the answers to your checklist.">{err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}{d && <>
    {!d.connected && <div className="banner" role="status"><span>The service is not connected yet. The system operator has to enter the Anthropic API key on the server.</span></div>}
    <section className="panel"><Toggle label="Summarize calls automatically" hint="The text of each conversation is sent to Anthropic. It includes names, addresses and phone numbers people say aloud. Card numbers are removed, and sound recordings stay on your server." value={d.enabled} onChange={on => on ? setAsk(true) : void save({ enabled: false }, 'Summaries are off.')} />
      <label className="setrow"><span><b>Spend per day, US dollars</b><small>At this amount the rest waits until the next day. Up to {usd(d.ceiling)}.</small></span><span className="row nowrap"><input inputMode="decimal" style={{ width: 90 }} aria-label="Spend per day" value={max} onChange={e => setMax(e.target.value.replace(/[^\d.]/g, ''))} /><Btn disabled={!max || Number.isNaN(+max) || +max === d.maxPerDay} onClick={() => void save({ maxPerDay: +max }, 'Limit saved.')}>Save</Btn></span></label></section>
    <section className="panel"><Toggle label="Live text during calls" hint={d.liveServer ? 'The agent, and a supervisor who listens, see what both sides say a few seconds later. Only on recorded calls, and not while the recording is paused. It stays on this server and is not saved.' : 'This server does not run live text yet. The system operator has to switch it on.'} value={d.live} onChange={on => void save({ live: on }, on ? 'Live text is on for new calls.' : 'Live text is off. It stops now on calls in progress.')} /></section>
    <section className="panel pad stack"><h2>{usd(d.spentToday)} in the last 24 hours</h2><p>{d.doneMonth} calls summarized and {usd(d.spentMonth)} spent in the last 30 days{d.waiting ? `, ${d.waiting} waiting` : ''}{d.failed ? `, ${d.failed} failed` : ''}. Suggested answers during calls count toward the same spending.</p></section></>}
    {ask && <Dialog title="Send conversation texts to Anthropic?" onClose={() => setAsk(false)} foot={<><Btn onClick={() => setAsk(false)}>Not now</Btn><Btn kind="primary" onClick={() => { setAsk(false); void save({ enabled: true }, 'Summaries are on for new calls.') }}>Switch on</Btn></>}><p>From now on the text of every new conversation is sent to Anthropic, an outside company, to be summarized. Check that your privacy notice to customers mentions this. You can switch it off at any time.</p></Dialog>}</Page>
}
