import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { Download, Ear, MessageCircle, Phone, Plus, Users } from 'lucide-react'
import { Avatar, Btn, Dialog, Empty, Field, IconBtn, Page, PRESENCE, SearchBox, Seg, Table, Tag, useTick, type Tone } from '../components/ui'
import type { Activity, User } from '../data/types'
import { day, dayKey, dayTime, downloadCsv, fmtDur, fmtHours, fmtPhone, hourIn, TZ, weekday } from '../lib'
import { api } from '../live/api'
import { Snippet } from '../live/CallText'
import { monitor } from '../live/MonitorStrip'
import { ME, mode } from '../mode'
import { applyPatch, callColleague, contactOf, get, deptName, inTeam, toast, useSetting, useStore, userName } from '../store'
import { CallCard, callTitle } from './Inbox'

const DAY = 864e5
const average = (l: Activity[]) => { const r = l.filter(a => a.rating); return r.length ? r.reduce((s, a) => s + a.rating!, 0) / r.length : 0 }
const pct = (a: number, b: number) => b ? Math.round(a / b * 100) : 0
const presenceTone: Record<string, Tone> = { available: 'good', 'on-call': 'info', 'wrap-up': 'warn', break: 'warn', offline: 'mute' }
const rank: Record<string, number> = { 'on-call': 0, 'wrap-up': 1, available: 2, break: 3, offline: 4 }

export function Live() {
  useTick()
  const users = useStore(s => s.users), depts = useStore(s => s.depts), contacts = useStore(s => s.contacts), acts = useStore(s => s.activities), cbs = useStore(s => s.callbacks), queue = useStore(s => s.queue)
  const [dept, setDept] = useState('all'), [mon, setMon] = useState<[User, 'Listening' | 'Whispering' | 'Joined']>()
  const myRole = users.find(u => u.id === ME)?.role, offices = useStore(s => s.offices), [office, setOffice] = useState('')
  const team = users.filter(u => (dept === 'all' || u.deptIds.includes(dept)) && (!office || u.officeId === office))
  const inc = acts.filter(a => a.kind === 'call' && a.dir === 'in' && Date.now() - a.at < DAY && (dept === 'all' || a.deptId === dept)), ans = inc.filter(a => a.status === 'answered')
  const open = cbs.filter(c => !c.done && (dept === 'all' || c.deptId === dept)).length
  const line = queue.filter(w => dept === 'all' || w.deptId === dept)
  const who = (u: User) => contacts[(+u.id.slice(1) * 5) % contacts.length], secs = (t: number) => fmtDur((Date.now() - t) / 1000)
  return <Page wide title="Live board" intro="Who is talking, who is free, and who is still waiting." actions={<>{offices.length > 0 && <select aria-label="Office" value={office} onChange={e => setOffice(e.target.value)}><option value="">All offices</option>{offices.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</select>}<select aria-label="Department" value={dept} onChange={e => setDept(e.target.value)}><option value="all">All departments</option>{depts.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</select></>}>
    <div className="figures"><div><b>{team.filter(u => u.presence === 'on-call').length}</b>on a call</div><div><b>{team.filter(u => u.presence === 'available').length}</b>free to answer</div><div className={open > 5 ? 'bad' : ''}><b>{open}</b>waiting for a callback</div><div><b>{pct(ans.length, inc.length)}%</b>answered, last 24 hours</div><div><b>{ans.length ? Math.round(ans.reduce((n, a) => n + (a.waitSecs ?? 0), 0) / ans.length) : 0}s</b>average wait</div></div>
    {line.length > 0 && <section className="panel pad" aria-label="Waiting in line"><h2>{line.length} {line.length === 1 ? 'customer is' : 'customers are'} waiting in line</h2><div className="list">{line.map((w, i) => <div className="row nowrap" key={w.id}><span className="tnum" style={{ width: 20 }}>{i + 1}</span><span><b>{contacts.find(c => c.phone === w.customer)?.name ?? fmtPhone(w.customer)}</b><br /><small>{deptName(w.deptId)}{w.later && ', hung up, will be called back'}</small></span><span className="push"><Tag tone={Date.now() - w.since > 60_000 ? 'bad' : 'warn'}>{secs(w.since)}</Tag></span></div>)}</div></section>}
    <div className="two"><Table rows={[...team].sort((a, b) => rank[a.presence] - rank[b.presence])} cols={[
      { key: 'n', label: 'Person', sort: u => u.name, render: u => <span className="person"><Avatar name={u.name} presence={u.presence} /><span><b>{u.name}</b><small>{[u.extension && `Ext. ${u.extension}`, ...u.deptIds.map(deptName)].filter(Boolean).join(', ')}</small></span></span> },
      { key: 's', label: 'Status', sort: u => rank[u.presence], render: u => <Tag tone={presenceTone[u.presence]}>{PRESENCE[u.presence]}</Tag> },
      { key: 't', label: 'For', num: true, render: u => u.presence === 'offline' ? '' : secs(u.since) },
      ...(mode.live ? [] : [{ key: 'w', label: 'Talking to', render: (u: User) => u.presence === 'on-call' && u.id !== ME ? who(u).name : '' }]),
      ...(mode.live ? [{ key: 'p', label: '', render: (u: User) => u.presence === 'available' && u.id !== ME ? <IconBtn label={`Call ${u.name}`} icon={Phone} onClick={() => callColleague(u.id)} /> : '' }] : []),
      ...(mode.live && myRole === 'Agent' ? [] : [{ key: 'a', label: '', render: (u: User) => u.presence === 'on-call' && u.id !== ME && inTeam(u.id) ? <span className="row nowrap" style={{ gap: 0 }}><IconBtn label={`Listen to ${u.name}`} icon={Ear} onClick={() => mode.live ? monitor(u.id, 'listen') : setMon([u, 'Listening'])} /><IconBtn label={`Whisper to ${u.name}`} icon={MessageCircle} onClick={() => mode.live ? monitor(u.id, 'whisper') : setMon([u, 'Whispering'])} /><IconBtn label={`Join call with ${u.name}`} icon={Users} onClick={() => mode.live ? monitor(u.id, 'join') : setMon([u, 'Joined'])} /></span> : '' }])]} />
      <section className="panel"><h2>Departments now</h2><div className="list">{depts.filter(d => dept === 'all' || d.id === dept).map(d => { const free = users.filter(u => d.memberIds.includes(u.id) && u.presence === 'available').length; return <div className="row nowrap" key={d.id}><span><b>{d.name}</b><br /><small>{fmtPhone(d.number)}</small></span><span className="push">{free ? <Tag tone="good">{free} free</Tag> : <Tag tone="bad">Nobody free</Tag>}</span></div> })}</div></section></div>
    {mon && <Dialog title={`${mon[1]}: ${mon[0].name}`} onClose={() => setMon(undefined)} foot={<Btn kind="danger" onClick={() => setMon(undefined)}>Leave call</Btn>}><p>{mon[0].name} is talking to {who(mon[0]).name}, {secs(mon[0].since)}.</p><Seg label="Mode" value={mon[1]} onChange={v => setMon([mon[0], v])} options={[['Listening', 'Listen'], ['Whispering', 'Whisper'], ['Joined', 'Join']]} /><p className="dim">{{ Listening: 'Nobody can hear you.', Whispering: `Only ${mon[0].name.split(' ')[0]} hears you. The customer does not.`, Joined: 'Both sides hear you.' }[mon[1]]} Demo, no live audio.</p></Dialog>}</Page>
}

const statTone = (a: Activity): Tone => a.status === 'answered' ? 'good' : a.dir === 'in' ? 'bad' : 'mute'
export function HistoryPage() {
  const acts = useStore(s => s.activities), users = useStore(s => s.users), depts = useStore(s => s.depts), go = useNavigate()
  const [q, setQ] = useState(''), [dir, setDir] = useState('all'), [st, setSt] = useState(''), [who, setWho] = useState(''), [dp, setDp] = useState(''), [days, setDays] = useState('7'), [open, setOpen] = useState<Activity>()
  const k = q.toLowerCase(), [said, setSaid] = useState<Record<string, string>>({})
  // A link from a mail: #/history/<call id> opens that call. A call this person may not see is simply not in their list, so they get the list.
  const { id } = useParams()
  useEffect(() => { if (!id) return; const a = acts.find(x => x.id === id && x.kind === 'call'); if (a) setOpen(a); go('/history', { replace: true }) }, [id]) // eslint-disable-line react-hooks/exhaustive-deps -- only when the address changes
  // Words spoken on calls are searched on the server, up to a year back.
  useEffect(() => {
    if (!mode.live || q.trim().length < 3) return setSaid({})
    let old = false; const t = setTimeout(() => void api<{ hits: { id: string; snippet: string }[]; activities: Activity[] }>('/calls/search?q=' + encodeURIComponent(q.trim())).then(r => { if (old) return; const have = new Set(get().activities.map(a => a.id)); applyPatch({ activities: r.activities.filter(a => !have.has(a.id)) }) // what is on screen is newer than a search answer;
       setSaid(Object.fromEntries(r.hits.map(h => [h.id, h.snippet]))) }).catch(e => toast(e.message)), 300)
    return () => { old = true; clearTimeout(t) }
  }, [q])
  const rows = useMemo(() => acts.filter(a => {
    if (a.kind !== 'call' || (Date.now() - a.at >= +days * DAY && !said[a.id]) || (dir !== 'all' && a.dir !== dir) || (st && a.status !== st) || (who && a.agentId !== who) || (dp && a.deptId !== dp)) return false
    const c = contactOf(a.contactId)
    return !k || !!said[a.id] || [c?.name, c?.phone, c && fmtPhone(c.phone), a.summary, a.transcript?.map(t => t[1]).join(' ')].some(x => x?.toLowerCase().includes(k))
  }), [acts, days, dir, st, who, dp, k, said])
  const exportRows = () => downloadCsv('calls', ['Time', 'Direction', 'Customer', 'Phone', 'Person', 'Department', 'Result', 'Seconds', 'Outcome', 'Customer rating'], rows.map(a => { const c = contactOf(a.contactId); return [new Date(a.at).toISOString(), a.dir, c?.name, fmtPhone(c?.phone ?? ''), a.agentId ? userName(a.agentId) : '', deptName(a.deptId), a.status, Math.round(a.secs ?? 0), a.disposition, a.rating] }))
  return <Page wide title="Call history" intro="Search names, numbers and words said on the call." actions={<Btn icon={Download} onClick={exportRows}>Export {rows.length} calls</Btn>}>
    <div className="row"><SearchBox placeholder="Name, number or spoken words" value={q} onChange={setQ} /><Seg label="Direction" value={dir} onChange={setDir} options={[['all', 'All'], ['in', 'Incoming'], ['out', 'Outgoing']]} />
      <select aria-label="Result" value={st} onChange={e => setSt(e.target.value)}><option value="">Any result</option><option value="answered">Answered</option><option value="missed">Missed</option><option value="abandoned">Hung up waiting</option><option value="voicemail">Voicemail</option><option value="callback">Asked for a call back</option><option value="no-answer">No answer</option><option value="busy">Busy</option><option value="failed">Did not go through</option></select>
      <select aria-label="Person" value={who} onChange={e => setWho(e.target.value)}><option value="">Everyone</option>{users.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}</select>
      <select aria-label="Department" value={dp} onChange={e => setDp(e.target.value)}><option value="">All departments</option>{depts.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</select>
      <select aria-label="Period" value={days} onChange={e => setDays(e.target.value)}><option value="1">Last 24 hours</option><option value="7">Last 7 days</option><option value="14">Last 14 days</option></select></div>
    <Table rows={rows} onRow={setOpen} cols={[
      { key: 'c', label: 'Customer', sort: a => contactOf(a.contactId)?.name ?? '', render: a => said[a.id] ? <span><b>{contactOf(a.contactId)?.name}</b><br /><Snippet text={said[a.id]} /></span> : contactOf(a.contactId)?.name }, { key: 'r', label: 'Result', render: a => <Tag tone={statTone(a)}>{callTitle(a)}</Tag> },
      { key: 'at', label: 'Time', sort: a => a.at, render: a => dayTime(a.at) }, { key: 'd', label: 'Length', num: true, sort: a => a.secs ?? 0, render: a => a.secs ? fmtDur(a.secs) : '' },
      { key: 'w', label: 'Person', sort: a => userName(a.agentId), render: a => a.agentId ? userName(a.agentId) : <span className="dim">Nobody</span> }, { key: 'dp', label: 'Department', render: a => deptName(a.deptId) },
      { key: 'o', label: 'Outcome', render: a => a.disposition ?? '' }, { key: 's', label: 'Score', num: true, sort: a => a.score ?? -1, render: a => a.score ?? '' }, ...(acts.some(a => a.rating) ? [{ key: 'rt', label: 'Customer rating', num: true, sort: (a: Activity) => a.rating ?? 0, render: (a: Activity) => a.rating ? <Tag tone={a.rating > 3 ? 'good' : a.rating === 3 ? 'warn' : 'bad'}>{a.rating} of 5</Tag> : '' }] : [])]} />
    {open && <Dialog side title={contactOf(open.contactId)?.name ?? 'Call'} onClose={() => setOpen(undefined)} foot={<Btn onClick={() => go('/inbox/' + open.contactId)}>Open conversation</Btn>}><CallCard a={acts.find(a => a.id === open.id) ?? open} /><dl className="facts"><dt>Date</dt><dd>{dayTime(open.at)}</dd><dt>Our number</dt><dd>{fmtPhone(open.line)}</dd>{!!open.waitSecs && <><dt>Waited</dt><dd>{Math.round(open.waitSecs)}s</dd></>}{!!open.score && <><dt>Score</dt><dd>{open.score} of 100</dd></>}</dl></Dialog>}</Page>
}

const HOURS = Array.from({ length: 12 }, (_, i) => i + 8), DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
export function Analytics() {
  const acts = useStore(s => s.activities), users = useStore(s => s.users), depts = useStore(s => s.depts), [days, setDays] = useState<'7' | '14'>('7'), [dept, setDept] = useState('')
  const keys = Array.from({ length: +days }, (_, i) => Date.now() - (+days - 1 - i) * DAY), first = dayKey(keys[0])
  const range = acts.filter(a => dayKey(a.at) >= first && (!dept || a.deptId === dept)), calls = range.filter(a => a.kind === 'call'), inc = calls.filter(a => a.dir === 'in'), out = calls.filter(a => a.dir === 'out')
  const n = (l: Activity[], s: string) => l.filter(a => a.status === s).length, ans = n(inc, 'answered')
  const bars = keys.map(t => { const k = dayKey(t), l = calls.filter(a => dayKey(a.at) === k), ia = l.filter(a => a.dir === 'in' && a.status === 'answered').length, o = l.filter(a => a.dir === 'out').length; return { t, ia, o, im: l.length - ia - o, all: l.length } })
  const max = Math.max(1, ...bars.map(b => b.all)), rated = calls.filter(a => a.rating)
  const lead = users.map(u => { const l = calls.filter(a => a.agentId === u.id), talk = l.filter(a => a.status === 'answered'), secs = talk.reduce((s, a) => s + (a.secs ?? 0), 0); return { id: u.id, name: u.name, calls: l.length, out: l.filter(a => a.dir === 'out').length, inn: l.filter(a => a.dir === 'in').length, secs, avg: talk.length ? secs / talk.length : 0, booked: l.filter(a => a.disposition === 'Booked').length, rated: l.filter(a => a.rating).length, rating: average(l) } }).filter(r => r.calls).sort((a, b) => b.calls - a.calls)
  const short = out.filter(a => ['answered', 'voicemail'].includes(a.status!) && (a.secs ?? 0) <= 6).length, connected = n(out, 'answered') + n(out, 'voicemail')
  const parts: [string, number][] = [['Answered', ans], ['Nobody answered', n(inc, 'missed')], ['Hung up waiting', n(inc, 'abandoned')], ['Left voicemail', n(inc, 'voicemail')]]
  const exportRows = () => downloadCsv('team', ['Person', 'Calls', 'Outgoing', 'Incoming', 'Talk seconds', 'Booked', 'Customer rating', 'Ratings'], lead.map(r => [r.name, r.calls, r.out, r.inn, Math.round(r.secs), r.booked, r.rated ? r.rating.toFixed(1) : '', r.rated]))
  return <Page wide title="Analytics" actions={<><select aria-label="Department" value={dept} onChange={e => setDept(e.target.value)}><option value="">All departments</option>{depts.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</select><Seg label="Period" value={days} onChange={setDays} options={[['7', '7 days'], ['14', '14 days']]} /><Btn icon={Download} onClick={exportRows}>Export</Btn></>}>
    <div className="figures"><div><b>{calls.length}</b>calls</div><div className={pct(ans, inc.length) < 70 ? 'bad' : ''}><b>{pct(ans, inc.length)}%</b>of incoming answered</div><div><b>{fmtHours(lead.reduce((s, r) => s + r.secs, 0))}</b>talk time</div><div><b>{pct(n(out, 'answered'), out.length)}%</b>of outgoing reached</div>{rated.length > 0 && <div className={average(rated) < 3.5 ? 'bad' : ''}><b>{average(rated).toFixed(1)}</b>customer rating, {rated.length} {rated.length === 1 ? 'answer' : 'answers'}</div>}<div><b>{range.filter(a => a.kind === 'sms').length}</b>texts</div><div className={pct(short, connected) >= 15 ? 'bad' : ''}><b>{pct(short, connected)}%</b>6 seconds or shorter</div></div>
    <div className="two"><section className="panel pad"><div className="row"><h2>Calls per day</h2><div className="legend push"><span><i className="k-miss" />Incoming, not answered</span><span><i className="k-ans" />Incoming, answered</span><span><i className="k-out" />Outgoing</span></div></div>
      <div className="bars" role="img" aria-label={bars.map(b => `${day(b.t)}: ${b.all} calls, ${b.im} not answered`).join('; ')}>{bars.map(b => <div className="bar" key={b.t} title={`${day(b.t)}: ${b.o} outgoing, ${b.ia} answered, ${b.im} not answered`}><span style={{ padding: '0 0 3px' }}>{b.all}</span><i className="k-miss" style={{ height: `${b.im / max * 76}%` }} /><i className="k-ans" style={{ height: `${b.ia / max * 76}%` }} /><i className="k-out" style={{ height: `${b.o / max * 76}%` }} /><span>{days === '7' ? day(b.t) : +dayKey(b.t).slice(8)}</span></div>)}</div></section>
      <section className="panel pad stack"><h2>What happened to {inc.length} incoming calls</h2>{parts.map(([t, v]) => <div className="meter" key={t}><span>{t}</span><div><i style={{ width: `${pct(v, inc.length)}%`, background: t === 'Answered' ? undefined : '#d2564c' }} /></div><span>{v} ({pct(v, inc.length)}%)</span></div>)}</section></div>
    <section className="panel pad stack"><h2>When calls go unanswered</h2><div style={{ overflow: 'auto' }}><div className="heat" style={{ minWidth: 620 }}><span />{HOURS.map(h => <span key={h} style={{ textAlign: 'center' }}>{h > 12 ? h - 12 : h} {h > 11 ? 'PM' : 'AM'}</span>)}{[1, 2, 3, 4, 5, 6, 0].map(w => <div key={w} style={{ display: 'contents' }}><span>{DAYS[w]}</span>{HOURS.map(h => { const l = inc.filter(a => weekday(a.at) === w && hourIn(TZ, a.at) === h), m = l.filter(a => a.status !== 'answered').length; return <b key={h} title={l.length ? `${m} of ${l.length} not answered` : 'No incoming calls'} style={{ background: l.length ? `color-mix(in srgb,#d2564c ${Math.min(60, m * 18)}%,var(--bg))` : 'var(--sunk)' }}>{m || ''}</b> })}</div>)}</div></div><small>Unanswered calls by hour, Eastern time.</small></section>
    <h2>People</h2><Table rows={lead} cols={[{ key: 'name', label: 'Person', sort: r => r.name, render: r => <b>{r.name}</b> }, { key: 'calls', label: 'Calls', num: true, sort: r => r.calls }, { key: 'out', label: 'Outgoing', num: true, sort: r => r.out }, { key: 'inn', label: 'Incoming', num: true, sort: r => r.inn }, { key: 'secs', label: 'Talk time', num: true, sort: r => r.secs, render: r => fmtHours(r.secs) }, { key: 'avg', label: 'Average call', num: true, sort: r => r.avg, render: r => fmtDur(r.avg) }, { key: 'booked', label: 'Booked', num: true, sort: r => r.booked }, ...(rated.length ? [{ key: 'rating', label: 'Customer rating', num: true, sort: (r: (typeof lead)[number]) => r.rating, render: (r: (typeof lead)[number]) => r.rated ? `${r.rating.toFixed(1)} (${r.rated})` : '' }] : [])]} /></Page>
}

interface Card { id: string; name: string; items: string[] }
interface Review { checks: boolean[]; note: string; card: string }
const starter: Card[] = [{ id: 'k1', name: 'First sales call', items: ['Said the call is recorded', 'Confirmed addresses and date', 'Asked about stairs and large items', 'Gave a firm price', 'Agreed the next step'] }, { id: 'k2', name: 'Customer care', items: ['Found the booking', 'Repeated the problem back', 'Gave a time for the answer'] }]
export function Coaching() {
  const acts = useStore(s => s.activities), [tab, setTab] = useState<'review' | 'cards'>('review'), [cards, setCards] = useSetting<Card[]>('scorecards', starter), [marks, setMarks] = useSetting<Record<string, Review>>('reviews', {})
  const [open, setOpen] = useState<Activity>(), [cur, setCur] = useState<Review>({ checks: [], note: '', card: '' }), [edit, setEdit] = useState<Card>()
  const cardOf = (id: string) => cards.find(c => c.id === id) ?? cards[0], card = cardOf(cur.card), exists = edit && cards.some(c => c.id === edit.id)
  const start = (a: Activity) => { setCur(marks[a.id] ?? { checks: [], note: '', card: cards[0]?.id ?? '' }); setOpen(a) }
  const saveCard = () => { if (!edit) return; const c = { ...edit, name: edit.name.trim(), items: [...new Set(edit.items.map(x => x.trim()).filter(Boolean))] }; setCards(exists ? cards.map(x => x.id === c.id ? c : x) : [...cards, c]); setEdit(undefined) }
  return <Page wide title="Coaching" intro="Review real calls against a short checklist and leave feedback." actions={<><Seg label="View" value={tab} onChange={setTab} options={[['review', 'Calls to review'], ['cards', 'Checklists']]} />{tab === 'cards' && <Btn kind="primary" icon={Plus} onClick={() => setEdit({ id: 'k' + Date.now(), name: '', items: [] })}>New checklist</Btn>}</>}>
    {tab === 'review' ? <Table rows={acts.filter(a => a.score)} onRow={start} cols={[
      { key: 'w', label: 'Person', sort: a => userName(a.agentId), render: a => userName(a.agentId) }, { key: 'c', label: 'Customer', render: a => contactOf(a.contactId)?.name }, { key: 'at', label: 'Call', sort: a => a.at, render: a => `${dayTime(a.at)}, ${fmtDur(a.secs!)}` },
      { key: 's', label: 'Automatic score', num: true, sort: a => a.score!, render: a => <Tag tone={a.score! >= 85 ? 'good' : a.score! >= 72 ? 'warn' : 'bad'}>{a.score}</Tag> }, { key: 'r', label: 'Review', render: a => marks[a.id] ? `${marks[a.id].checks.filter(Boolean).length} of ${cardOf(marks[a.id].card)?.items.length ?? 0} met` : <span className="dim">Not reviewed</span> }]} />
      : <section className="panel">{cards.length ? <div className="list">{cards.map(c => <div className="row nowrap" key={c.id}><span><b>{c.name}</b><br /><small>{c.items.join(', ')}</small></span><Btn className="push" aria-label={`Edit ${c.name}`} onClick={() => setEdit(c)}>Edit</Btn></div>)}</div> : <Empty title="No checklists yet">Create one to start reviewing calls.</Empty>}</section>}
    {open && <Dialog side title={`Review: ${userName(open.agentId)}`} onClose={() => setOpen(undefined)} foot={<Btn kind="primary" onClick={() => { setMarks({ ...marks, [open.id]: cur }); toast('Review saved.'); setOpen(undefined) }}>Save review</Btn>}><CallCard a={open} />
      <Field label="Checklist"><select value={card?.id ?? ''} onChange={e => setCur({ ...cur, card: e.target.value, checks: [] })}>{cards.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
      {card?.items.map((t, i) => <label className="row nowrap" key={t}><input type="checkbox" checked={!!cur.checks[i]} onChange={e => setCur({ ...cur, checks: card.items.map((_, j) => j === i ? e.target.checked : !!cur.checks[j]) })} />{t}</label>)}
      <Field label="Feedback"><textarea value={cur.note} placeholder="What went well, and one thing to try next time" onChange={e => setCur({ ...cur, note: e.target.value })} /></Field></Dialog>}
    {edit && <Dialog title={exists ? 'Edit checklist' : 'New checklist'} onClose={() => setEdit(undefined)} foot={<>{exists && <Btn kind="quiet" onClick={() => { const old = cards; setCards(cards.filter(c => c.id !== edit.id)); setEdit(undefined); toast('Checklist deleted.', () => setCards(old)) }}>Delete</Btn>}<Btn kind="primary" disabled={!edit.name.trim() || !edit.items.some(x => x.trim())} onClick={saveCard}>Save checklist</Btn></>}>
      <Field label="Name"><input autoFocus value={edit.name} onChange={e => setEdit({ ...edit, name: e.target.value })} /></Field><Field label="What to check, one per line"><textarea rows={7} value={edit.items.join('\n')} onChange={e => setEdit({ ...edit, items: e.target.value.split('\n') })} /></Field></Dialog>}</Page>
}
