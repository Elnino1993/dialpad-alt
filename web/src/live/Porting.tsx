import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Plus } from 'lucide-react'
import { Btn, Dialog, Field, Page, Seg, Table, Tag } from '../components/ui'
import { dayTime, fmtPhone } from '../lib'
import { toast } from '../store'
import { api, ApiError } from './api'
import { CarrierOrders, type CarrierOrder } from './CarrierOrders'

interface Address { street: string; unit: string; city: string; state: string; zip: string }
interface Step { status: string; note: string | null; at: string; who: string; staff?: boolean }
export interface PortRequest { id: string; numbers: string[]; carrier: string; accountNumber: string; authorizedName: string; address: Address; loaName: string | null; loaSignedAt: string | null; loaIp: string | null; billType: string | null; hasBill: boolean; hasPin: boolean; status: string; focDate: string | null; reason: string | null; notes: string; createdAt: string; updatedAt: string; events?: Step[] }
const STATUS: Record<string, [string, 'good' | 'info' | 'bad' | 'mute' | 'warn']> = { draft: ['Draft', 'mute'], submitted: ['Received', 'info'], sent: ['Sent to the carrier', 'info'], scheduled: ['Date set', 'warn'], done: ['Done', 'good'], rejected: ['Rejected', 'bad'], cancelled: ['Cancelled', 'mute'] }
const status = (s: string) => <Tag tone={STATUS[s]?.[1] ?? 'mute'}>{STATUS[s]?.[0] ?? s}</Tag>
const date = (d: string) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' })
const numbersText = (l: string[]) => l.length ? l.map(fmtPhone).join(', ') : 'No numbers yet'
const addressText = (a: Partial<Address>) => [a.street, a.unit, a.city, [a.state, a.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ')
const ErrorText = ({ children }: { children: string }) => children ? <p role="alert" style={{ color: 'var(--bad)' }}>{children}</p> : null
const Timeline = ({ steps }: { steps: Step[] }) => <ol className="stack" style={{ paddingLeft: 18, margin: 0 }}>{steps.map((s, i) => <li key={i}><b>{STATUS[s.status]?.[0] ?? s.status}</b> <small className="dim">{dayTime(Date.parse(s.at))}, {s.who}</small>{s.note && <div>{s.note}</div>}</li>)}</ol>
/** Sends the file as it is; the server checks what it really is. */
async function upload(url: string, f: File) {
  const r = await fetch('/api' + url, { method: 'POST', headers: { 'content-type': f.type || 'application/octet-stream' }, body: f }).catch(() => null), j = await r?.json().catch(() => null)
  if (!r || !j) throw new ApiError('network', 'The upload did not reach the server. Try again.'); if (!r.ok) throw new ApiError(j.code ?? 'server', j.message ?? 'The upload failed.')
}

interface Form { numbers: string; carrier: string; accountNumber: string; pin: string; authorizedName: string; address: Address; notes: string }
const blank: Form = { numbers: '', carrier: '', accountNumber: '', pin: '', authorizedName: '', address: { street: '', unit: '', city: '', state: '', zip: '' }, notes: '' }
const formOf = (r: PortRequest): Form => ({ numbers: r.numbers.map(fmtPhone).join('\n'), carrier: r.carrier, accountNumber: r.accountNumber, pin: '', authorizedName: r.authorizedName, address: { ...blank.address, ...r.address }, notes: r.notes })

/** Admin → Phone numbers → Move numbers to us. */
export function PortingPage() {
  const [l, setL] = useState<PortRequest[]>(), [err, setErr] = useState(''), [open, setOpen] = useState<string | 'new'>()
  const load = useCallback(() => api<PortRequest[]>('/admin/porting').then(x => { setL(x); setErr('') }).catch(e => setErr(e.message)), []); useEffect(() => { void load() }, [load])
  return <Page title="Move numbers to us" intro="Bring the numbers you have with another carrier. Fill the request, sign the letter of authorisation, add your latest bill and send it. We mail you at every step. Keep your old service until the move is done." actions={<Btn kind="primary" icon={Plus} onClick={() => setOpen('new')}>New request</Btn>}>
    <ErrorText>{err}</ErrorText>
    {l && <Table rows={l} empty="No requests yet" onRow={r => setOpen(r.id)} cols={[{ key: 'n', label: 'Numbers', render: r => numbersText(r.numbers) }, { key: 'c', label: 'From', sort: r => r.carrier, render: r => r.carrier || '–' }, { key: 's', label: 'Status', sort: r => r.status, render: r => <>{status(r.status)}{r.focDate && r.status === 'scheduled' ? ` ${date(r.focDate)}` : ''}</> }, { key: 'u', label: 'Changed', sort: r => r.updatedAt, render: r => dayTime(Date.parse(r.updatedAt)) }]} />}
    {open && <Request id={open === 'new' ? undefined : open} onClose={() => { setOpen(undefined); void load() }} onMade={id => { setOpen(id); void load() }} />}
  </Page>
}

function Request({ id, onClose, onMade }: { id?: string; onClose: () => void; onMade: (id: string) => void }) {
  const [r, setR] = useState<PortRequest>(), [f, setF] = useState<Form>(blank), [err, setErr] = useState(''), [busy, setBusy] = useState(false), [sign, setSign] = useState(''), [agree, setAgree] = useState(false), [ask, setAsk] = useState(false)
  const load = useCallback(async () => { if (!id) return; const x = await api<PortRequest>('/admin/porting/' + id); setR(x); setF(formOf(x)) }, [id]); useEffect(() => { void load().catch(e => setErr(e.message)) }, [load])
  const act = async (work: () => Promise<unknown>, done?: string) => { setBusy(true); setErr(''); try { await work(); await load(); if (done) toast(done); return true } catch (e) { setErr((e as Error).message); return false } finally { setBusy(false) } }
  const draft = !id || r?.status === 'draft', a = f.address, setA = (p: Partial<Address>) => setF({ ...f, address: { ...a, ...p } })
  const payload = () => ({ numbers: f.numbers.split(/[\n,;]+/).map(s => s.trim()).filter(Boolean), carrier: f.carrier, accountNumber: f.accountNumber, authorizedName: f.authorizedName, address: { ...a, state: a.state.toUpperCase() }, notes: f.notes, ...(f.pin ? { pin: f.pin } : {}) })
  const save = () => act(async () => { if (id) await api('/admin/porting/' + id, payload(), 'PATCH'); else onMade((await api<{ id: string }>('/admin/porting', payload())).id) }, 'Saved.')
  const title = !id ? 'New request' : r ? numbersText(r.numbers) : 'Request'
  return <Dialog side title={title} onClose={onClose} foot={draft ? <Btn kind="primary" disabled={busy} onClick={() => void save()}>{id ? 'Save' : 'Save draft'}</Btn> : undefined}>
    {r && <p>{status(r.status)}{r.status === 'scheduled' && r.focDate ? ` The numbers move on ${date(r.focDate)}.` : ''}{r.status === 'rejected' && r.reason ? ` ${r.reason}` : ''}</p>}
    {draft ? <>
      <Field label="Numbers to move" hint="One per line. US numbers only, at most 100."><textarea rows={4} value={f.numbers} onChange={e => setF({ ...f, numbers: e.target.value })} /></Field>
      <Field label="Current carrier"><input maxLength={80} value={f.carrier} onChange={e => setF({ ...f, carrier: e.target.value })} /></Field>
      <Field label="Account number with that carrier" hint="As it is on the bill."><input maxLength={40} value={f.accountNumber} onChange={e => setF({ ...f, accountNumber: e.target.value })} /></Field>
      <Field label="Port-out PIN at that carrier" hint={r?.hasPin ? 'A PIN is saved. Type a new one to replace it.' : 'If the carrier gave you one. Kept encrypted.'}><input maxLength={20} autoComplete="off" value={f.pin} onChange={e => setF({ ...f, pin: e.target.value.replace(/[^A-Za-z0-9]/g, '') })} /></Field>
      <Field label="Authorised name" hint="The person or company the account is in the name of."><input maxLength={120} value={f.authorizedName} onChange={e => setF({ ...f, authorizedName: e.target.value })} /></Field>
      <fieldset className="stack" style={{ border: 0, padding: 0, margin: 0 }}><legend style={{ fontWeight: 600, paddingBottom: 6 }}>Service address, as the carrier has it</legend>
        <Field label="Street"><input maxLength={120} value={a.street} onChange={e => setA({ street: e.target.value })} /></Field><Field label="Suite or unit"><input maxLength={40} value={a.unit} onChange={e => setA({ unit: e.target.value })} /></Field>
        <div className="row"><Field label="City"><input maxLength={60} value={a.city} onChange={e => setA({ city: e.target.value })} /></Field><Field label="State"><input maxLength={2} style={{ width: 60 }} value={a.state} onChange={e => setA({ state: e.target.value.replace(/[^A-Za-z]/g, '').toUpperCase() })} /></Field><Field label="ZIP"><input maxLength={10} style={{ width: 110 }} value={a.zip} onChange={e => setA({ zip: e.target.value.replace(/[^\d-]/g, '') })} /></Field></div></fieldset>
      <Field label="Notes for us" hint="For example, which number should move last."><textarea rows={2} maxLength={1000} value={f.notes} onChange={e => setF({ ...f, notes: e.target.value })} /></Field>
    </> : r && <dl className="stack">
      <div><dt className="dim">Current carrier</dt><dd>{r.carrier}, account {r.accountNumber}{r.hasPin ? ', PIN saved' : ''}</dd></div><div><dt className="dim">Authorised name</dt><dd>{r.authorizedName}</dd></div><div><dt className="dim">Service address</dt><dd>{addressText(r.address)}</dd></div>{r.notes && <div><dt className="dim">Notes</dt><dd>{r.notes}</dd></div>}</dl>}
    {r && <>
      <section className="stack"><h3>Letter of authorisation</h3>
        {r.loaSignedAt ? <p>Signed by {r.loaName} on {dayTime(Date.parse(r.loaSignedAt))}.</p> : draft && <>
          <p>I authorise Switchyard to act as my agent to move the numbers above from {r.carrier || 'my current carrier'} to it. I am {r.authorizedName || 'the authorised person'} or may act for them, and the details above are true. Service with the current carrier for these numbers ends once they move.</p>
          <Field label="Type the authorised name to sign"><input maxLength={120} value={sign} onChange={e => setSign(e.target.value)} /></Field>
          <label className="row nowrap"><input type="checkbox" checked={agree} onChange={e => setAgree(e.target.checked)} />I agree, and this is my signature.</label>
          <div><Btn disabled={busy || !agree || !sign.trim()} onClick={() => void act(() => api(`/admin/porting/${r.id}/sign`, { name: sign, agree }), 'Signed.')}>Sign</Btn></div><small>Save your changes first: a change after signing needs a new signature. The time and your internet address are kept with the signature.</small></>}
      </section>
      <section className="stack"><h3>Latest bill from the current carrier</h3>
        {r.hasBill && <p><a href={`/api/admin/porting/${r.id}/bill`}>Download the bill</a></p>}
        {draft && <label className="field"><span>{r.hasBill ? 'Replace the bill' : 'Upload the bill'}</span><input type="file" accept="application/pdf,image/png,image/jpeg" disabled={busy} onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void act(() => file.size > 10 * 1024 * 1024 ? Promise.reject(new Error('The file is larger than 10 MB.')) : upload(`/admin/porting/${r.id}/bill`, file), 'Bill added.') }} /><small>PDF, PNG or JPG, at most 10 MB.</small></label>}
      </section>
      {r.events && <section className="stack"><h3>History</h3><Timeline steps={r.events} /></section>}
      <div className="row">{draft && <Btn kind="primary" disabled={busy || !r.loaSignedAt || !r.hasBill} onClick={() => void act(() => api(`/admin/porting/${r.id}/submit`, {}), 'Sent. We mail you at every step.')}>Send the request</Btn>}{['draft', 'submitted'].includes(r.status) && <Btn kind="quiet" disabled={busy} onClick={() => setAsk(true)}>Cancel the request</Btn>}</div>
    </>}
    <ErrorText>{err}</ErrorText>
    {ask && r && <Dialog title="Cancel this request?" onClose={() => setAsk(false)} foot={<><Btn onClick={() => setAsk(false)}>Keep it</Btn><Btn kind="danger" onClick={() => { setAsk(false); void act(() => api(`/admin/porting/${r.id}/cancel`, {}), 'Cancelled.') }}>Cancel the request</Btn></>}><p>Nothing will move. To move the numbers later, make a new request.</p></Dialog>}
  </Dialog>
}

/** Admin → Phone numbers → Leaving with your numbers. */
export function LeavingPage() {
  const [d, setD] = useState<{ account: string; pinSet: boolean; mayChange: boolean }>(), [pin, setPin] = useState(''), [err, setErr] = useState('')
  const load = useCallback(() => api<NonNullable<typeof d>>('/admin/port-out').then(setD).catch(e => setErr(e.message)), []); useEffect(() => { void load() }, [load])
  const save = async () => { setErr(''); try { await api('/admin/port-out', { pin }, 'PATCH'); setPin(''); toast('PIN saved.'); await load() } catch (e) { setErr((e as Error).message) } }
  return <Page title="Leaving with your numbers" intro="Your numbers are yours. To move them to another carrier, give that carrier the account number and PIN below. We check both before we let the numbers go.">
    {d && <><section className="panel"><span className="setrow"><span><b>Account number</b><small>Give this to the new carrier.</small></span><code style={{ fontSize: 18 }}>{d.account}</code></span></section>
      <section className="panel"><span className="setrow"><span><b>Port-out PIN</b><small>{d.pinSet ? 'Set. It is kept encrypted and not shown again; set a new one if you lost it.' : 'Not set yet. Without it nobody can move your numbers away.'}</small></span>{d.pinSet && <code aria-label="PIN, hidden">••••••</code>}</span>
        {d.mayChange ? <div className="row"><input aria-label="New PIN" inputMode="numeric" autoComplete="off" placeholder="4 to 10 digits" maxLength={10} value={pin} onChange={e => setPin(e.target.value.replace(/\D/g, ''))} /><Btn disabled={pin.length < 4} onClick={() => void save()}>{d.pinSet ? 'Change PIN' : 'Set PIN'}</Btn></div> : <small>Only the owner of the company can set it.</small>}</section></>}
    <ErrorText>{err}</ErrorText></Page>
}

interface Queued { id: string; company: string; closed: boolean; numbers: string[]; carrier: string; status: string; focDate: string | null; submittedAt: string | null; updatedAt: string }
type Filter = 'open' | 'submitted' | 'sent' | 'scheduled' | 'done' | 'rejected' | 'cancelled'
/** For staff of the service (owner, support): the requests companies sent, and the check of another carrier's port-out request. */
export function PortingQueue({ seg }: { seg: ReactNode }) {
  const [l, setL] = useState<Queued[]>(), [err, setErr] = useState(''), [filter, setFilter] = useState<Filter>('open'), [open, setOpen] = useState<string>()
  const load = useCallback(() => api<Queued[]>('/owner/porting' + (filter === 'open' ? '' : '?status=' + filter)).then(x => { setL(filter === 'open' ? x.filter(r => ['submitted', 'sent', 'scheduled'].includes(r.status)) : x); setErr('') }).catch(e => setErr(e.message)), [filter]); useEffect(() => { void load() }, [load])
  return <Page wide title="Porting" intro="Number moves companies asked for. Open one to see the details, the bill and the signature, and to change its status. The company gets a mail at every change." actions={seg}>
    <div><Seg label="Show" value={filter} onChange={setFilter} options={[['open', 'Open'], ['submitted', 'Received'], ['sent', 'Sent'], ['scheduled', 'Date set'], ['done', 'Done'], ['rejected', 'Rejected'], ['cancelled', 'Cancelled']]} /></div>
    <ErrorText>{err}</ErrorText>
    {l && <Table rows={l} empty="Nothing here" onRow={r => setOpen(r.id)} cols={[{ key: 'c', label: 'Company', sort: r => r.company, render: r => <>{r.company}{r.closed && <> <Tag tone="mute">Closed</Tag></>}</> }, { key: 'n', label: 'Numbers', render: r => numbersText(r.numbers) }, { key: 'f', label: 'From', sort: r => r.carrier }, { key: 's', label: 'Status', sort: r => r.status, render: r => <>{status(r.status)}{r.focDate && r.status === 'scheduled' ? ` ${date(r.focDate)}` : ''}</> }, { key: 'at', label: 'Received', sort: r => r.submittedAt ?? '', render: r => r.submittedAt ? dayTime(Date.parse(r.submittedAt)) : '–' }]} />}
    <PortOutCheck />
    {open && <QueueItem id={open} onClose={() => { setOpen(undefined); void load() }} />}
  </Page>
}

function QueueItem({ id, onClose }: { id: string; onClose: () => void }) {
  const [r, setR] = useState<PortRequest & { company: string; carrierOn: boolean; orders: CarrierOrder[] }>(), [pin, setPin] = useState<string | null>(), [err, setErr] = useState(''), [busy, setBusy] = useState(false), [next, setNext] = useState({ status: 'sent', focDate: '', reason: '', note: '', carrier: 'bulkvs' }), [moved, setMoved] = useState<{ added: string[]; skipped: { number: string; why: string }[] }>()
  const load = useCallback(() => api<NonNullable<typeof r>>('/owner/porting/' + id).then(x => { setR(x); setNext(n => ({ ...n, status: x.status === 'submitted' ? 'sent' : x.status === 'sent' ? 'scheduled' : x.status === 'scheduled' ? 'done' : n.status, focDate: x.focDate ?? '' })) }).catch(e => setErr(e.message)), [id]); useEffect(() => { void load() }, [load])
  const change = async () => { setBusy(true); setErr(''); try { const x = await api<{ added: string[]; skipped: { number: string; why: string }[] }>(`/owner/porting/${id}/status`, { status: next.status, ...(next.focDate ? { focDate: next.focDate } : {}), ...(next.status === 'rejected' ? { reason: next.reason } : {}), ...(next.status === 'done' ? { carrier: next.carrier } : {}), ...(next.note.trim() ? { note: next.note } : {}) }); if (next.status === 'done') setMoved(x); toast('Status changed. The company got a mail.'); setNext(n => ({ ...n, note: '', reason: '' })); await load() } catch (e) { setErr((e as Error).message) } finally { setBusy(false) } }
  const showPin = async () => { try { setPin((await api<{ pin: string | null }>(`/owner/porting/${id}/pin`, {})).pin ?? '') } catch (e) { setErr((e as Error).message) } }
  const final = r && ['done', 'rejected', 'cancelled'].includes(r.status)
  return <Dialog side title={r ? `${r.company}: ${numbersText(r.numbers)}` : 'Request'} onClose={onClose}>
    {r && <>
      <p>{status(r.status)}{r.focDate ? ` Date: ${date(r.focDate)}.` : ''}{r.reason ? ` ${r.reason}` : ''}</p>
      {moved && <div role="status" className="stack"><p>{moved.added.length ? `Added to the company: ${numbersText(moved.added)}.` : 'No number was added.'}</p>{moved.skipped.map(s => <p key={s.number} style={{ color: 'var(--bad)' }}>{fmtPhone(s.number)}: {s.why}</p>)}</div>}
      <dl className="stack">
        <div><dt className="dim">Numbers</dt><dd>{numbersText(r.numbers)}</dd></div><div><dt className="dim">Current carrier</dt><dd>{r.carrier}, account {r.accountNumber}</dd></div>
        <div><dt className="dim">PIN</dt><dd>{!r.hasPin ? 'None given' : pin === undefined ? <Btn onClick={() => void showPin()}>Show PIN</Btn> : <code>{pin}</code>}{r.hasPin && pin === undefined && <small> Showing it is written to both journals.</small>}</dd></div>
        <div><dt className="dim">Authorised name</dt><dd>{r.authorizedName}</dd></div><div><dt className="dim">Service address</dt><dd>{addressText(r.address)}</dd></div>
        <div><dt className="dim">Signature</dt><dd>{r.loaSignedAt ? `${r.loaName}, ${dayTime(Date.parse(r.loaSignedAt))}, from ${r.loaIp}` : 'Not signed'}</dd></div>
        <div><dt className="dim">Bill</dt><dd>{r.hasBill ? <a href={`/api/owner/porting/${r.id}/bill`}>Download</a> : 'None'}</dd></div>{r.notes && <div><dt className="dim">Notes from the company</dt><dd>{r.notes}</dd></div>}
      </dl>
      <CarrierOrders kind="port" on={r.carrierOn} orders={r.orders} canSend={r.status === 'submitted'} done={load}
        send={async due => { const x = await api<{ attached: boolean }>(`/owner/porting/${id}/carrier`, due ? { due } : {}); return x.attached ? 'Sent to BulkVS with the letter and the bill. The company got a mail.' : 'Sent to BulkVS. The files did not go yet: they are sent with the next hourly check.' }} />
      {!final && <section className="stack"><h3>Change the status</h3>
        <Field label="Status"><select value={next.status} onChange={e => setNext({ ...next, status: e.target.value })}><option value="sent">Sent to the carrier</option><option value="scheduled">Date set</option><option value="done">Done</option><option value="rejected">Rejected</option><option value="cancelled">Cancelled</option></select></Field>
        {['scheduled', 'done'].includes(next.status) && <Field label="Date the numbers move (FOC)"><input type="date" value={next.focDate} onChange={e => setNext({ ...next, focDate: e.target.value })} /></Field>}
        {next.status === 'done' && <Field label="Carrier the numbers arrived at" hint="The numbers are added to the company, within its plan. A number that is already somewhere is listed, not moved."><select value={next.carrier} onChange={e => setNext({ ...next, carrier: e.target.value })}><option value="bulkvs">BulkVS</option><option value="telnyx">Telnyx</option></select></Field>}
        {next.status === 'rejected' && <Field label="Reason, the company sees it"><input maxLength={500} value={next.reason} onChange={e => setNext({ ...next, reason: e.target.value })} /></Field>}
        <Field label="Note, the company sees it in the mail and the history"><textarea rows={2} maxLength={1000} value={next.note} onChange={e => setNext({ ...next, note: e.target.value })} /></Field>
        <div><Btn kind="primary" disabled={busy} onClick={() => void change()}>Save and mail the company</Btn></div></section>}
      {r.events && <section className="stack"><h3>History</h3><Timeline steps={r.events} /></section>}</>}
    <ErrorText>{err}</ErrorText></Dialog>
}

/** Another carrier asks to take a company's numbers: check the account number and PIN it gave. The PIN itself stays hidden. */
function PortOutCheck() {
  const [account, setAccount] = useState(''), [pin, setPin] = useState(''), [answer, setAnswer] = useState(''), [err, setErr] = useState('')
  const check = async () => { setErr(''); setAnswer(''); try { const r = await api<{ company: string; match: boolean }>('/owner/port-out', { account: account.trim(), pin: pin.trim() }); setAnswer(r.match ? `${r.company}: the PIN matches.` : `${r.company}: the PIN does not match, or the company has not set one.`) } catch (e) { setErr((e as Error).message) } }
  return <section className="stack"><h3>Check a port-out request</h3><div className="row"><input aria-label="Account number" placeholder="Account number" maxLength={40} value={account} onChange={e => setAccount(e.target.value)} /><input aria-label="PIN" placeholder="PIN" maxLength={20} autoComplete="off" value={pin} onChange={e => setPin(e.target.value)} /><Btn disabled={!account.trim() || !pin.trim()} onClick={() => void check()}>Check</Btn></div>{answer && <p>{answer}</p>}<ErrorText>{err}</ErrorText><small>Every check is written to both journals.</small></section>
}
