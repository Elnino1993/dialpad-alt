import { useEffect, useState } from 'react'
import { Copy, Download } from 'lucide-react'
import { Btn, Dialog, Field, Page, Seg, Table, Tag } from '../components/ui'
import { downloadCsv, fmtPhone } from '../lib'
import { toast } from '../store'
import { api } from './api'

type Run = (f: () => Promise<unknown>, done?: string) => Promise<boolean>
export const inviteUrl = (token: string) => `${location.origin}${location.pathname}#/invite/${token}`
export function InviteLink({ name, email, token, hours, onClose }: { name: string; email: string; token: string; hours: number; onClose: () => void }) {
  const url = inviteUrl(token)
  const copy = async () => { try { await navigator.clipboard.writeText(url); toast('Link copied.') } catch { toast('Copying is blocked. Select the link and copy it by hand.') } }
  return <Dialog title={`Link for ${name}`} onClose={onClose} foot={<><Btn icon={Copy} onClick={() => void copy()}>Copy link</Btn><Btn kind="primary" onClick={onClose}>Done</Btn></>}><p>We mailed this link to {email}. You can also copy it and send it yourself. {name} will choose their own password.</p><input readOnly aria-label="Link" value={url} onFocus={e => e.target.select()} /><p className="dim">It works once, for {hours} hours, and is not shown again. Anyone who has it can sign in as {name}, so send it privately.</p></Dialog>
}

const HOUR = (h: number) => `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`, WRAP: [number, string][] = [[0, 'No pause'], [15, '15 seconds'], [30, '30 seconds'], [60, '1 minute'], [120, '2 minutes'], [180, '3 minutes'], [300, '5 minutes'], [600, '10 minutes']]
export function CallRules({ d, run }: { d: { company: { callFrom: number; callTo: number; maxAttempts: number | null; wrapSecs: number } }; run: Run }) {
  const c = d.company, save = (p: object) => void run(() => api('/admin/call-rules', p, 'PATCH'), 'Rule saved.')
  return <Page title="Calling rules" intro="The server checks these before every call that your people place.">
    <section className="panel"><label className="setrow"><span><b>Earliest call</b><small>On the customer’s own clock. Federal rules do not allow sales calls before 8 AM.</small></span><select value={c.callFrom} onChange={e => save({ callFrom: +e.target.value })}>{Array.from({ length: 13 }, (_, i) => i + 8).filter(h => h < c.callTo).map(h => <option key={h} value={h}>{HOUR(h)}</option>)}</select></label>
      <label className="setrow"><span><b>No calls after</b><small>Federal rules end the day at 9 PM. Some states end it earlier.</small></span><select value={c.callTo} onChange={e => save({ callTo: +e.target.value })}>{Array.from({ length: 13 }, (_, i) => i + 9).filter(h => h > c.callFrom).map(h => <option key={h} value={h}>{HOUR(h)}</option>)}</select></label>
      <label className="setrow"><span><b>Calls to one customer in 24 hours</b><small>All your people together. It starts again when the customer calls you. Some states set a limit of three.</small></span><select value={c.maxAttempts ?? ''} onChange={e => save({ maxAttempts: e.target.value ? +e.target.value : null })}><option value="">No limit</option>{[...new Set([1, 2, 3, 4, 5, 6, 8, 10, ...(c.maxAttempts ? [c.maxAttempts] : [])])].sort((a, b) => a - b).map(n => <option key={n} value={n}>{n}</option>)}</select></label></section>
    <section className="panel"><label className="setrow"><span><b>Pause after a call</b><small>Time to save the outcome before the next call rings. Whoever saves sooner is free sooner.</small></span><select value={c.wrapSecs} onChange={e => save({ wrapSecs: +e.target.value })}>{!WRAP.some(w => w[0] === c.wrapSecs) && <option value={c.wrapSecs}>{c.wrapSecs} seconds</option>}{WRAP.map(([n, l]) => <option key={n} value={n}>{l}</option>)}</select></label></section>
    <p className="dim">State laws differ. Ask a lawyer which limits apply to the states you call.</p></Page>
}

interface Row { key: string | null; in: number; out: number; inMinutes: number; outMinutes: number; cost: number; ai: number }
interface Usage { tz: string; days: Row[]; people: Row[]; departments: Row[]; numbers: Row[] }
const iso = (t: number) => new Date(t).toLocaleDateString('en-CA'), usd = (n: number) => '$' + n.toFixed(2)
function period(p: string): [string, string] { const n = new Date(), first = (m: number) => new Date(n.getFullYear(), n.getMonth() + m, 1).getTime(); return p === 'month' ? [iso(first(0)), iso(Date.now())] : p === 'last' ? [iso(first(-1)), iso(first(0) - 864e5)] : [iso(Date.now() - 29 * 864e5), iso(Date.now())] }
export function UsagePage() {
  const [p, setP] = useState<'month' | 'last' | '30' | 'own'>('month'), [own, setOwn] = useState(period('month')), [from, to] = p === 'own' ? own : period(p), [by, setBy] = useState<'days' | 'people' | 'departments' | 'numbers'>('days'), [d, setD] = useState<Usage>(), [err, setErr] = useState('')
  useEffect(() => { let old = false; if (!from || !to) return; void api<Usage>(`/admin/usage?from=${from}&to=${to}`).then(x => { if (!old) { setD(x); setErr('') } }).catch(e => { if (!old) setErr(e.message) }); return () => { old = true } }, [from, to])
  const name = (r: Row) => by === 'days' ? new Date(r.key + 'T12:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : by === 'numbers' ? fmtPhone(r.key ?? '') : r.key ?? (by === 'people' ? 'Nobody took the call' : 'No department')
  const rows = (d?.[by] ?? []).map(r => ({ ...r, id: r.key ?? '-', total: r.cost + r.ai })).sort((a, b) => by === 'days' ? (a.id < b.id ? 1 : -1) : b.total - a.total), sum = (k: 'in' | 'out' | 'inMinutes' | 'outMinutes' | 'cost' | 'ai') => (d?.days ?? []).reduce((n, r) => n + r[k], 0), label = { days: 'Day', people: 'Person', departments: 'Department', numbers: 'Number' }[by]
  return <Page wide title="Usage and costs" intro="An estimate from the minutes of finished calls. The carrier’s invoice also has numbers, taxes and surcharges." actions={<><Seg label="Period" value={p} onChange={setP} options={[['month', 'This month'], ['last', 'Last month'], ['30', '30 days'], ['own', 'Other']]} /><Btn icon={Download} disabled={!rows.length} onClick={() => downloadCsv(`usage-${from}-${to}`, [label, 'Incoming calls', 'Outgoing calls', 'Incoming minutes', 'Outgoing minutes', 'Calls USD', 'Summaries USD'], rows.map(r => [by === 'days' ? r.key : name(r), r.in, r.out, r.inMinutes, r.outMinutes, r.cost.toFixed(4), r.ai.toFixed(4)]))}>Export</Btn></>}>
    {p === 'own' && <div className="row"><Field label="From"><input type="date" value={own[0]} max={own[1]} onChange={e => setOwn([e.target.value, own[1]])} /></Field><Field label="To"><input type="date" value={own[1]} min={own[0]} onChange={e => setOwn([own[0], e.target.value])} /></Field></div>}{err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}
    {d && <><div className="figures"><div><b>{usd(sum('cost') + sum('ai'))}</b>in total</div><div><b>{usd(sum('cost'))}</b>calls</div><div><b>{usd(sum('ai'))}</b>call summaries</div><div><b>{sum('outMinutes').toLocaleString('en-US')}</b>outgoing minutes</div><div><b>{sum('inMinutes').toLocaleString('en-US')}</b>incoming minutes</div></div>
      <Seg label="Group" value={by} onChange={setBy} options={[['days', 'By day'], ['people', 'By person'], ['departments', 'By department'], ['numbers', 'By number']]} />
      <Table key={by} page={40} rows={rows} empty="No calls in this period" cols={[{ key: 'k', label, sort: r => by === 'days' ? r.id : name(r), render: r => <b>{name(r)}</b> }, { key: 'in', label: 'Incoming', num: true, sort: r => r.in }, { key: 'out', label: 'Outgoing', num: true, sort: r => r.out }, { key: 'm', label: 'Minutes', num: true, sort: r => r.inMinutes + r.outMinutes, render: r => (r.inMinutes + r.outMinutes).toLocaleString('en-US') }, { key: 'cost', label: 'Calls', num: true, sort: r => r.cost, render: r => usd(r.cost) }, { key: 'ai', label: 'Summaries', num: true, sort: r => r.ai, render: r => usd(r.ai) }, { key: 't', label: 'Total', num: true, sort: r => r.total, render: r => <b>{usd(r.total)}</b> }]} /></>}</Page>
}

interface Added { name: string; email: string; invite?: string; error?: string }
/** Copied straight from a spreadsheet: tabs; from a CSV file: commas. */
function readList(text: string) {
  const rows = text.split(/\r?\n/).filter(l => l.trim()).map(l => l.includes('\t') ? l.split('\t') : (l.match(/("([^"]|"")*"|[^,]*)(,|$)/g) ?? []).map(x => x.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"'))).map(c => c.map(x => x.trim()))
  if (rows[0] && !rows[0].some(x => x.includes('@'))) rows.shift() // the line with the names of the columns
  return rows.map(([name = '', email = '', role = '', department = '']) => ({ name, email, role, department }))
}
export function ImportPeople({ departments, onClose }: { departments: string[]; onClose: () => void }) {
  const [text, setText] = useState(''), [done, setDone] = useState<Added[]>(), [hours, setHours] = useState(72), [err, setErr] = useState(''), [busy, setBusy] = useState(false), list = readList(text), good = done?.filter(x => x.invite) ?? []
  const send = async () => { setBusy(true); setErr(''); try { const r = await api<{ people: Added[]; hours: number }>('/admin/people/import', { people: list }); setDone(r.people); setHours(r.hours) } catch (e) { setErr((e as Error).message) } finally { setBusy(false) } }
  if (done) return <Dialog title={`${good.length} of ${done.length} people added`} onClose={onClose} foot={<>{good.length > 0 && <Btn icon={Download} onClick={() => downloadCsv('invitations', ['Name', 'Email', 'Link'], good.map(x => [x.name, x.email, inviteUrl(x.invite!)]))}>Download links</Btn>}<Btn kind="primary" onClick={onClose}>Done</Btn></>}>
    <p>We mailed each person their own link. You can also copy a link or download them all as a backup. A link works once, for {hours} hours, and is not shown again. Whoever has a link can sign in as that person, so delete the file when you no longer need it.</p><div className="list" style={{ padding: 0 }}>{done.map((x, i) => <div className="row nowrap" key={i} style={{ padding: '8px 0' }}><span><b>{x.name || 'No name'}</b><br /><small>{x.error ?? x.email}</small></span><span className="push">{x.invite ? <Btn icon={Copy} aria-label={`Copy the link of ${x.name}`} onClick={() => void navigator.clipboard.writeText(inviteUrl(x.invite!)).then(() => toast('Link copied.')).catch(() => toast('Copying is blocked. Download the links instead.'))}>Copy link</Btn> : <Tag tone="bad">Not added</Tag>}</span></div>)}</div></Dialog>
  return <Dialog title="Add people from a list" onClose={onClose} foot={<Btn kind="primary" disabled={busy || !list.length || list.length > 200} onClick={() => void send()}>Add {list.length || ''} {list.length === 1 ? 'person' : 'people'}</Btn>}>
    <p>Copy the cells from a spreadsheet and paste them here. Columns: name, email, role, department. The last two may be empty.</p><Field label="People" hint={`Up to 200. Roles: agent, supervisor, admin. Departments: ${departments.join(', ') || 'none yet'}. Several departments are separated with ";".`}><textarea autoFocus rows={9} spellCheck={false} placeholder={'Dana Whitlock, dana@example.com, agent, Sales\nLuis Ortega, luis@example.com'} value={text} onChange={e => setText(e.target.value)} /></Field>{list.length > 0 && <small>{list.length} read. First: {[list[0].name, list[0].email, list[0].role || 'agent', list[0].department || 'no department'].join(', ')}</small>}{err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}</Dialog>
}

interface Schedule { id: string; kind: 'team' | 'usage'; every: 'day' | 'week'; weekday: number | null; hour: number; recipients: string[] }
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
export function ReportsPage({ d, run }: { d: { people: { id: string; name: string; active: boolean; role: string; teamOnly: boolean }[]; company: { tz: string } }; run: Run }) {
  const [list, setList] = useState<{ schedules: Schedule[]; limit: number }>(), [err, setErr] = useState(''), [kind, setKind] = useState<'team' | 'usage'>('team')
  const people = d.people.filter(p => p.active && (p.role === 'admin' || (kind === 'team' && p.role === 'supervisor' && !p.teamOnly)))
  const [every, setEvery] = useState<'day' | 'week'>('day'), [weekday, setWeekday] = useState(1), [hour, setHour] = useState(8), [to, setTo] = useState<string[]>([])
  const load = () => api<{ schedules: Schedule[]; limit: number }>('/admin/report-schedules').then(x => { setList(x); setErr('') }).catch(e => setErr((e as Error).message))
  useEffect(() => { void load() }, [])
  const shown = to.filter(id => people.some(p => p.id === id))
  const names = (s: Schedule) => s.recipients.map(id => d.people.find(p => p.id === id)?.name ?? 'Someone who left').join(', ')
  const add = async () => { if (await run(() => api('/admin/report-schedules', { kind, every, ...(every === 'week' && { weekday }), hour, recipients: shown }), 'The report is set up.')) { setTo([]); await load() } }
  const del = async (s: Schedule) => { if (await run(() => api('/admin/report-schedules/' + s.id, undefined, 'DELETE'), 'The report is stopped.')) await load() }
  return <Page title="Reports by mail" intro={`The team report or the usage figures, mailed on their own to the people you choose. The hour is on your company’s clock (${d.company.tz.replaceAll('_', ' ')}). A daily report covers the day before; a weekly one covers the week before, Monday to Sunday.`}>
    {err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}
    <Table rows={list?.schedules ?? []} empty="No reports by mail yet" cols={[
      { key: 'k', label: 'Report', render: s => <b>{s.kind === 'team' ? 'Team report' : 'Usage and costs'}</b> },
      { key: 'w', label: 'When', render: s => `${s.every === 'day' ? 'Every day' : `Every ${DAYS[s.weekday! - 1]}`} at ${HOUR(s.hour)}` },
      { key: 'to', label: 'Sent to', render: s => names(s) },
      { key: 'x', label: '', render: s => <Btn kind="quiet" onClick={() => void del(s)}>Stop</Btn> }]} />
    {(list?.schedules.length ?? 0) < (list?.limit ?? 10) && <section className="panel stack">
      <div className="row"><Seg label="Report" value={kind} onChange={setKind} options={[['team', 'Team report'], ['usage', 'Usage and costs']]} /><Seg label="How often" value={every} onChange={setEvery} options={[['day', 'Every day'], ['week', 'Every week']]} /></div>
      <div className="row">{every === 'week' && <Field label="On"><select value={weekday} onChange={e => setWeekday(+e.target.value)}>{DAYS.map((n, i) => <option key={n} value={i + 1}>{n}</option>)}</select></Field>}
        <Field label="At"><select value={hour} onChange={e => setHour(+e.target.value)}>{Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{HOUR(h)}</option>)}</select></Field></div>
      <fieldset style={{ border: 0, padding: 0, margin: 0, display: 'grid', gap: 8 }}><legend style={{ fontWeight: 600, paddingBottom: 6 }}>Send to</legend>{people.map(p => <label className="row nowrap" key={p.id}><input type="checkbox" checked={to.includes(p.id)} onChange={e => setTo(e.target.checked ? [...to, p.id] : to.filter(x => x !== p.id))} />{p.name}</label>)}</fieldset>
      <div><Btn kind="primary" disabled={!shown.length} onClick={() => void add()}>Add report</Btn></div></section>}
  </Page>
}
