import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Plus } from 'lucide-react'
import { Btn, Dialog, Field, Page, Seg, Table, Tag } from '../components/ui'
import { dayTime, fmtPhone } from '../lib'
import { toast } from '../store'
import { api } from './api'
import { CarrierOrders, type CarrierOrder } from './CarrierOrders'

interface Address { street: string; unit: string; city: string; state: string; zip: string }
interface Step { status: string; note: string | null; at: string; who: string; staff?: boolean }
interface Brand { legalName: string; ein: string; entityType: string | null; vertical: string; website: string; address: Partial<Address>; contactName: string; contactEmail: string; contactPhone: string; status: string; reason: string | null; events?: Step[] }
interface Campaign { id: string; useCase: string; description: string; sampleMessages: string[]; optIn: string; optOutKeywords: string[]; helpMessage: string; numbers: string[]; status: string; reason: string | null; events?: Step[] }
interface Data { brand: Brand; campaigns: Campaign[]; useCases: Record<string, string>; entityTypes: string[]; numbers: string[] }
const STATUS: Record<string, [string, 'good' | 'info' | 'bad' | 'mute']> = { draft: ['Draft', 'mute'], submitted: ['Sent', 'info'], approved: ['Approved', 'good'], rejected: ['Rejected', 'bad'] }
const TYPES: Record<string, string> = { private: 'Private company', public: 'Public company', nonprofit: 'Nonprofit', government: 'Government', sole_proprietor: 'Sole proprietor' }
const status = (s: string) => <Tag tone={STATUS[s]?.[1] ?? 'mute'}>{STATUS[s]?.[0] ?? s}</Tag>
const ErrorText = ({ children }: { children: string }) => children ? <p role="alert" style={{ color: 'var(--bad)' }}>{children}</p> : null
const Timeline = ({ steps }: { steps: Step[] }) => <ol className="stack" style={{ paddingLeft: 18, margin: 0 }}>{steps.map((s, i) => <li key={i}><b>{STATUS[s.status]?.[0] ?? s.status}</b> <small className="dim">{dayTime(Date.parse(s.at))}, {s.who}</small>{s.note && <div>{s.note}</div>}</li>)}</ol>
const addressText = (a: Partial<Address>) => [a.street, a.unit, a.city, [a.state, a.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ')
const editable = (s: string) => s === 'draft' || s === 'rejected'

/** Admin → Text messaging registration. */
export function TextRegistrationPage() {
  const [d, setD] = useState<Data>(), [err, setErr] = useState(''), [open, setOpen] = useState<string | 'new'>(), [f, setF] = useState<Brand>(), [busy, setBusy] = useState(false)
  const load = useCallback(() => api<Data>('/admin/tendlc').then(x => { setD(x); setF(x.brand); setErr('') }).catch(e => setErr(e.message)), []); useEffect(() => { void load() }, [load])
  const act = async (work: () => Promise<unknown>, done?: string) => { setBusy(true); setErr(''); try { await work(); await load(); if (done) toast(done); return true } catch (e) { setErr((e as Error).message); return false } finally { setBusy(false) } }
  const set = (p: Partial<Brand>) => f && setF({ ...f, ...p }), a = { street: '', unit: '', city: '', state: '', zip: '', ...f?.address }, setA = (p: Partial<Address>) => set({ address: { ...a, ...p } })
  const save = () => f && act(() => api('/admin/tendlc/brand', { legalName: f.legalName, ein: f.ein, ...(f.entityType ? { entityType: f.entityType } : {}), vertical: f.vertical, website: f.website, address: { ...a, state: a.state.toUpperCase() }, contactName: f.contactName, contactEmail: f.contactEmail, contactPhone: f.contactPhone }, 'PUT'), 'Saved.')
  return <Page title="Text messaging registration" intro="Carriers in the US want every business that texts customers to register first. Fill in your company (the brand) and what you will text about (a campaign), then send them. We check them and mail you at every step. Sending texts itself is not available yet.">
    <ErrorText>{err}</ErrorText>
    {d && f && <>
      <section className="stack"><h3>Brand {status(d.brand.status)}</h3>
        {d.brand.status === 'rejected' && d.brand.reason && <p role="alert">{d.brand.reason}</p>}
        {editable(d.brand.status) ? <>
          <Field label="Legal name of the company"><input maxLength={120} value={f.legalName} onChange={e => set({ legalName: e.target.value })} /></Field>
          <div className="row"><Field label="EIN" hint="Nine digits, like 12-3456789."><input maxLength={11} inputMode="numeric" value={f.ein} onChange={e => set({ ein: e.target.value.replace(/[^\d-]/g, '') })} /></Field>
            <Field label="Type of company"><select value={f.entityType ?? ''} onChange={e => set({ entityType: e.target.value })}><option value="" disabled>Choose</option>{d.entityTypes.map(t => <option key={t} value={t}>{TYPES[t] ?? t}</option>)}</select></Field></div>
          <Field label="Industry"><input maxLength={60} value={f.vertical} onChange={e => set({ vertical: e.target.value })} /></Field>
          <Field label="Website" hint="Starts with https://"><input maxLength={200} value={f.website} onChange={e => set({ website: e.target.value })} /></Field>
          <fieldset className="stack" style={{ border: 0, padding: 0, margin: 0 }}><legend style={{ fontWeight: 600, paddingBottom: 6 }}>Company address</legend>
            <Field label="Street"><input maxLength={120} value={a.street} onChange={e => setA({ street: e.target.value })} /></Field><Field label="Suite or unit"><input maxLength={40} value={a.unit} onChange={e => setA({ unit: e.target.value })} /></Field>
            <div className="row"><Field label="City"><input maxLength={60} value={a.city} onChange={e => setA({ city: e.target.value })} /></Field><Field label="State"><input maxLength={2} style={{ width: 60 }} value={a.state} onChange={e => setA({ state: e.target.value.replace(/[^A-Za-z]/g, '').toUpperCase() })} /></Field><Field label="ZIP"><input maxLength={10} style={{ width: 110 }} value={a.zip} onChange={e => setA({ zip: e.target.value.replace(/[^\d-]/g, '') })} /></Field></div></fieldset>
          <div className="row"><Field label="Contact name"><input maxLength={120} value={f.contactName} onChange={e => set({ contactName: e.target.value })} /></Field><Field label="Contact email"><input type="email" maxLength={200} value={f.contactEmail} onChange={e => set({ contactEmail: e.target.value })} /></Field><Field label="Contact phone"><input maxLength={30} value={f.contactPhone ? fmtPhone(f.contactPhone) : ''} onChange={e => set({ contactPhone: e.target.value })} /></Field></div>
          <div className="row"><Btn disabled={busy} onClick={() => void save()}>Save</Btn><Btn kind="primary" disabled={busy} onClick={() => void act(async () => { await api('/admin/tendlc/brand', { legalName: f.legalName, ein: f.ein, ...(f.entityType ? { entityType: f.entityType } : {}), vertical: f.vertical, website: f.website, address: { ...a, state: a.state.toUpperCase() }, contactName: f.contactName, contactEmail: f.contactEmail, contactPhone: f.contactPhone }, 'PUT'); await api('/admin/tendlc/brand/submit', {}) }, 'Sent. We mail you at every step.')}>Save and send</Btn></div>
        </> : <dl className="stack"><div><dt className="dim">Company</dt><dd>{d.brand.legalName}, EIN {d.brand.ein}, {TYPES[d.brand.entityType ?? ''] ?? d.brand.entityType}</dd></div><div><dt className="dim">Industry and website</dt><dd>{d.brand.vertical}, {d.brand.website}</dd></div><div><dt className="dim">Address</dt><dd>{addressText(d.brand.address)}</dd></div><div><dt className="dim">Contact</dt><dd>{d.brand.contactName}, {d.brand.contactEmail}, {fmtPhone(d.brand.contactPhone)}</dd></div></dl>}
        {d.brand.events && d.brand.events.length > 0 && <Timeline steps={d.brand.events} />}
      </section>
      <section className="stack"><div className="row"><h3>Campaigns</h3><Btn icon={Plus} onClick={() => setOpen('new')}>New campaign</Btn></div>
        <Table rows={d.campaigns} empty="No campaigns yet" onRow={c => setOpen(c.id)} cols={[{ key: 'u', label: 'Use', render: c => d.useCases[c.useCase] ?? c.useCase }, { key: 'n', label: 'Numbers', render: c => c.numbers.map(fmtPhone).join(', ') || '–' }, { key: 's', label: 'Status', sort: c => c.status, render: c => status(c.status) }]} /></section>
      {open && <CampaignDialog d={d} c={d.campaigns.find(c => c.id === open)} brandSent={d.brand.status === 'submitted' || d.brand.status === 'approved'} onClose={() => { setOpen(undefined); void load() }} />}
    </>}
  </Page>
}

const lines = (s: string) => s.split('\n').map(x => x.trim()).filter(Boolean)
function CampaignDialog({ d, c, brandSent, onClose }: { d: Data; c?: Campaign; brandSent: boolean; onClose: () => void }) {
  const [id, setId] = useState(c?.id), [cur, setCur] = useState(c), [err, setErr] = useState(''), [busy, setBusy] = useState(false)
  const [f, setF] = useState({ useCase: c?.useCase ?? 'customer_care', description: c?.description ?? '', samples: (c?.sampleMessages ?? []).join('\n'), optIn: c?.optIn ?? '', keywords: (c?.optOutKeywords ?? ['STOP']).join(', '), help: c?.helpMessage ?? '', numbers: c?.numbers ?? [] as string[] })
  const open = !cur || editable(cur.status), payload = () => ({ useCase: f.useCase, description: f.description, sampleMessages: lines(f.samples), optIn: f.optIn, optOutKeywords: f.keywords.split(/[,\s]+/).filter(Boolean), helpMessage: f.help, numbers: f.numbers })
  const run = async (work: () => Promise<unknown>, done: string) => { setBusy(true); setErr(''); try { await work(); toast(done); return true } catch (e) { setErr((e as Error).message); return false } finally { setBusy(false) } }
  const save = async () => { const made = id ? undefined : await api<{ id: string }>('/admin/tendlc/campaigns', payload()); if (made) setId(made.id); else await api('/admin/tendlc/campaigns/' + id, payload(), 'PATCH') ; return made?.id ?? id! }
  const reload = async (cid: string) => { const x = await api<Data>('/admin/tendlc'); setCur(x.campaigns.find(k => k.id === cid)) }
  return <Dialog side title={cur ? d.useCases[cur.useCase] ?? 'Campaign' : 'New campaign'} onClose={onClose} foot={open ? <><Btn disabled={busy} onClick={() => void run(async () => { await reload(await save()) }, 'Saved.')}>Save</Btn><Btn kind="primary" disabled={busy || !brandSent} onClick={() => void run(async () => { const cid = await save(); await api(`/admin/tendlc/campaigns/${cid}/submit`, {}); await reload(cid) }, 'Sent. We mail you at every step.')}>Save and send</Btn></> : undefined}>
    {cur && <p>{status(cur.status)}{cur.status === 'rejected' && cur.reason ? ` ${cur.reason}` : ''}</p>}
    {open && !brandSent && <small>Send the brand first. A campaign can be sent once the brand is.</small>}
    {open ? <>
      <Field label="What the texts are for"><select value={f.useCase} onChange={e => setF({ ...f, useCase: e.target.value })}>{Object.entries(d.useCases).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
      <Field label="Describe the texts you send"><textarea rows={3} maxLength={1000} value={f.description} onChange={e => setF({ ...f, description: e.target.value })} /></Field>
      <Field label="Sample messages" hint="Two to five, one per line, at most 320 characters each."><textarea rows={5} value={f.samples} onChange={e => setF({ ...f, samples: e.target.value })} /></Field>
      <Field label="How customers agree to get texts" hint="For example a tick box on your booking form."><textarea rows={3} maxLength={1000} value={f.optIn} onChange={e => setF({ ...f, optIn: e.target.value })} /></Field>
      <Field label="Words that stop texts" hint="Separated by commas. STOP must stay."><input value={f.keywords} onChange={e => setF({ ...f, keywords: e.target.value })} /></Field>
      <Field label="Reply to HELP"><input maxLength={320} value={f.help} onChange={e => setF({ ...f, help: e.target.value })} /></Field>
      <fieldset className="stack" style={{ border: 0, padding: 0, margin: 0 }}><legend style={{ fontWeight: 600, paddingBottom: 6 }}>Your numbers for this campaign</legend>
        {d.numbers.length === 0 && <small>The company has no numbers yet.</small>}
        {d.numbers.map(n => <label key={n} className="row nowrap"><input type="checkbox" checked={f.numbers.includes(n)} onChange={e => setF({ ...f, numbers: e.target.checked ? [...f.numbers, n] : f.numbers.filter(x => x !== n) })} />{fmtPhone(n)}</label>)}</fieldset>
      {cur && <div><Btn kind="danger" disabled={busy} onClick={() => void run(async () => { await api('/admin/tendlc/campaigns/' + cur.id, undefined, 'DELETE'); onClose() }, 'Deleted.')}>Delete the campaign</Btn></div>}
    </> : cur && <dl className="stack"><div><dt className="dim">Description</dt><dd>{cur.description}</dd></div><div><dt className="dim">Sample messages</dt><dd>{cur.sampleMessages.map((m, i) => <div key={i}>{m}</div>)}</dd></div><div><dt className="dim">How customers agree</dt><dd>{cur.optIn}</dd></div><div><dt className="dim">Stop words, help reply</dt><dd>{cur.optOutKeywords.join(', ')}. {cur.helpMessage}</dd></div><div><dt className="dim">Numbers</dt><dd>{cur.numbers.map(fmtPhone).join(', ')}</dd></div></dl>}
    {cur?.events && <section className="stack"><h3>History</h3><Timeline steps={cur.events} /></section>}
    <ErrorText>{err}</ErrorText>
  </Dialog>
}

interface Queued { kind: 'brand' | 'campaign'; id: string; tenantId: string; company: string; closed: boolean; label: string; status: string; submittedAt: string | null; updatedAt: string }
type Filter = 'open' | 'approved' | 'rejected'
/** For staff of the service (owner, support): the registrations companies sent. */
export function TextRegistrationQueue({ seg }: { seg: ReactNode }) {
  const [l, setL] = useState<Queued[]>(), [err, setErr] = useState(''), [filter, setFilter] = useState<Filter>('open'), [open, setOpen] = useState<string>()
  const load = useCallback(() => api<Queued[]>('/owner/tendlc' + (filter === 'open' ? '?status=submitted' : '?status=' + filter)).then(x => { setL(x); setErr('') }).catch(e => setErr(e.message)), [filter]); useEffect(() => { void load() }, [load])
  return <Page wide title="10DLC" intro="Brands and campaigns companies sent for text messaging. Open a company to see everything, and approve or reject each form. The company gets a mail at every change." actions={seg}>
    <div><Seg label="Show" value={filter} onChange={setFilter} options={[['open', 'Waiting'], ['approved', 'Approved'], ['rejected', 'Rejected']]} /></div>
    <ErrorText>{err}</ErrorText>
    {l && <Table rows={l} empty="Nothing here" onRow={r => setOpen(r.tenantId)} cols={[{ key: 'c', label: 'Company', sort: r => r.company, render: r => <>{r.company}{r.closed && <> <Tag tone="mute">Closed</Tag></>}</> }, { key: 'k', label: 'Form', render: r => r.kind === 'brand' ? 'Brand' : `Campaign: ${r.label}` }, { key: 's', label: 'Status', sort: r => r.status, render: r => status(r.status) }, { key: 'at', label: 'Sent', sort: r => r.submittedAt ?? '', render: r => r.submittedAt ? dayTime(Date.parse(r.submittedAt)) : '–' }]} />}
    {open && <CompanyForms tenant={open} onClose={() => { setOpen(undefined); void load() }} />}
  </Page>
}

interface Case { company: string; brand: Brand | null; campaigns: Campaign[]; carrierOn: boolean; orders: CarrierOrder[] }
function CompanyForms({ tenant, onClose }: { tenant: string; onClose: () => void }) {
  const [c, setC] = useState<Case>(), [err, setErr] = useState('')
  const load = useCallback(() => api<Case>('/owner/tendlc/' + tenant).then(setC).catch(e => setErr(e.message)), [tenant]); useEffect(() => { void load() }, [load])
  return <Dialog side title={c ? c.company : 'Company'} onClose={onClose}>
    {c && <>
      {c.brand && <Item title="Brand" tenant={tenant} kind="brand" status={c.brand.status} reason={c.brand.reason} events={c.brand.events ?? []} done={load}>
        <dl className="stack"><div><dt className="dim">Company</dt><dd>{c.brand.legalName}, EIN {c.brand.ein}, {TYPES[c.brand.entityType ?? ''] ?? c.brand.entityType}</dd></div><div><dt className="dim">Industry and website</dt><dd>{c.brand.vertical}, {c.brand.website}</dd></div><div><dt className="dim">Address</dt><dd>{addressText(c.brand.address)}</dd></div><div><dt className="dim">Contact</dt><dd>{c.brand.contactName}, {c.brand.contactEmail}, {fmtPhone(c.brand.contactPhone)}</dd></div></dl></Item>}
      {c.campaigns.map(k => <Item key={k.id} title={`Campaign: ${k.useCase.replace(/_/g, ' ')}`} tenant={tenant} kind="campaign" id={k.id} status={k.status} reason={k.reason} events={k.events ?? []} done={load}
        carrier={<CarrierOrders kind="tendlc" on={c.carrierOn} orders={c.orders.filter(o => o.item === k.id)} canSend={k.status === 'submitted' && !!c.brand && ['submitted', 'approved'].includes(c.brand.status)} done={load} send={async () => { await api(`/owner/tendlc/${tenant}/carrier`, { campaignId: k.id }); return 'Sent to BulkVS.' }} />}>
        <dl className="stack"><div><dt className="dim">Description</dt><dd>{k.description}</dd></div><div><dt className="dim">Sample messages</dt><dd>{k.sampleMessages.map((m, i) => <div key={i}>{m}</div>)}</dd></div><div><dt className="dim">How customers agree</dt><dd>{k.optIn}</dd></div><div><dt className="dim">Stop words, help reply</dt><dd>{k.optOutKeywords.join(', ')}. {k.helpMessage}</dd></div><div><dt className="dim">Numbers</dt><dd>{k.numbers.map(fmtPhone).join(', ')}</dd></div></dl></Item>)}
      {!c.brand && c.campaigns.length === 0 && <p>Nothing sent yet.</p>}</>}
    <ErrorText>{err}</ErrorText></Dialog>
}

function Item({ title, tenant, kind, id, status: s, reason, events, done, children, carrier }: { title: string; tenant: string; kind: 'brand' | 'campaign'; id?: string; status: string; reason: string | null; events: Step[]; done: () => Promise<unknown>; children: ReactNode; carrier?: ReactNode }) {
  const [next, setNext] = useState({ status: 'approved', reason: '', note: '' }), [err, setErr] = useState(''), [busy, setBusy] = useState(false)
  const change = async () => { setBusy(true); setErr(''); try { await api(`/owner/tendlc/${tenant}/status`, { kind, ...(id ? { campaignId: id } : {}), status: next.status, ...(next.status === 'rejected' ? { reason: next.reason } : {}), ...(next.note.trim() ? { note: next.note } : {}) }); toast('Status changed. The company got a mail.'); setNext({ status: 'approved', reason: '', note: '' }); await done() } catch (e) { setErr((e as Error).message) } finally { setBusy(false) } }
  return <section className="stack"><h3>{title} {status(s)}</h3>{s === 'rejected' && reason && <p>{reason}</p>}{children}{carrier}
    {s === 'submitted' && <div className="stack"><Field label="Answer"><select value={next.status} onChange={e => setNext({ ...next, status: e.target.value })}><option value="approved">Approved</option><option value="rejected">Rejected</option></select></Field>
      {next.status === 'rejected' && <Field label="Reason, the company sees it"><input maxLength={500} value={next.reason} onChange={e => setNext({ ...next, reason: e.target.value })} /></Field>}
      <Field label="Note, the company sees it in the mail and the history"><textarea rows={2} maxLength={1000} value={next.note} onChange={e => setNext({ ...next, note: e.target.value })} /></Field>
      <div><Btn kind="primary" disabled={busy} onClick={() => void change()}>Save and mail the company</Btn></div></div>}
    <Timeline steps={events} /><ErrorText>{err}</ErrorText></section>
}
