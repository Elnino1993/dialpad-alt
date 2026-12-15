import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Plus } from 'lucide-react'
import { Btn, Dialog, Empty, Field, Page, Table, Tag, Toggle } from '../components/ui'
import { toast } from '../store'
import { api, ApiError } from './api'
import { dollars, perMin } from './money'

export interface Plan { id: string; name: string; public: boolean; seatCents: number; minutesPerSeat: number; overageCentsPerMin: number; numberCents: number; numbersIncluded: number; aiCentsPerMin: number | null; smsCents: number | null; trialDays: number; taxPercent: number; newDays: number; newCalls: number; newSpend: number; newPeople: number; newNumbers: number; inStripe: boolean; archivedAt: string | null }
/** Text boxes, so half-typed numbers survive. Money the operator thinks in dollars is typed in dollars. */
const form = (p?: Plan) => ({ name: p?.name ?? '', public: p?.public ?? true, seat: p ? String(p.seatCents / 100) : '', minutes: String(p?.minutesPerSeat ?? ''), over: String(p?.overageCentsPerMin ?? ''), number: p ? String(p.numberCents / 100) : '', included: String(p?.numbersIncluded ?? 0), ai: p?.aiCentsPerMin == null ? '' : String(p.aiCentsPerMin), sms: p?.smsCents == null ? '' : String(p.smsCents), trial: String(p?.trialDays ?? 0), tax: String(p?.taxPercent ?? 0), newDays: String(p?.newDays ?? 14), newCalls: String(p?.newCalls ?? 2), newSpend: String(p?.newSpend ?? 5), newPeople: String(p?.newPeople ?? 3), newNumbers: String(p?.newNumbers ?? 1) })
type F = ReturnType<typeof form>
const num = (s: string) => s.trim() === '' ? NaN : Number(s), whole = (s: string) => Number.isInteger(num(s)) && num(s) >= 0
const ErrorText = ({ children }: { children: string }) => children ? <p role="alert" style={{ color: 'var(--bad)' }}>{children}</p> : null
export const Calm = ({ children }: { children: ReactNode }) => <Empty title="Payments are not set up">{children}</Empty>

/** Plans for the operator. Saving sends the prices to Stripe; a price change reaches subscribers from their next billing month. */
export function PlansPage({ seg }: { seg: ReactNode }) {
  const [list, setList] = useState<Plan[]>(), [err, setErr] = useState(''), [off, setOff] = useState(false), [edit, setEdit] = useState<Plan | 'new'>(), [drop, setDrop] = useState<Plan>(), [showOld, setShowOld] = useState(false)
  const load = useCallback(() => api<Plan[]>('/owner/plans').then(x => { setList(x); setErr('') }).catch(e => e instanceof ApiError && e.code === 'billing-off' ? setOff(true) : setErr(e.message)), [])
  useEffect(() => { void load() }, [load])
  if (off) return <Page title="Plans" actions={seg}><Calm>Stripe is not connected to this server, so plans cannot be saved yet. Add the Stripe keys to the server settings first.</Calm></Page>
  const rows = (list ?? []).filter(p => showOld || !p.archivedAt)
  return <Page wide title="Plans" intro="What companies pay. A new price reaches current subscribers from their next billing month, and they get a mail first." actions={<>{seg}<Btn kind="primary" icon={Plus} onClick={() => setEdit('new')}>Add plan</Btn></>}><ErrorText>{err}</ErrorText>
    {list && <><label className="row nowrap"><input type="checkbox" checked={showOld} onChange={e => setShowOld(e.target.checked)} />Show archived plans</label>
      <Table rows={rows} empty="No plans yet" onRow={p => p.archivedAt ? undefined : setEdit(p)} cols={[{ key: 'n', label: 'Plan', sort: p => p.name, render: p => <b>{p.name}</b> }, { key: 's', label: 'Status', render: p => p.archivedAt ? <Tag>Archived</Tag> : <>{p.public ? <Tag tone="good">For sale</Tag> : <Tag tone="info">By hand only</Tag>}{!p.inStripe && <> <Tag tone="warn">Not in Stripe</Tag></>}</> }, { key: 'seat', label: 'Per person', num: true, sort: p => p.seatCents, render: p => dollars(p.seatCents) }, { key: 'min', label: 'Minutes each', num: true, sort: p => p.minutesPerSeat, render: p => p.minutesPerSeat.toLocaleString('en-US') }, { key: 'over', label: 'Extra minutes', num: true, sort: p => p.overageCentsPerMin, render: p => perMin(p.overageCentsPerMin) }, { key: 'num', label: 'Per number', num: true, sort: p => p.numberCents, render: p => dollars(p.numberCents) }, { key: 'tr', label: 'Trial days', num: true, sort: p => p.trialDays, render: p => p.trialDays }, { key: 'tax', label: 'Tax', num: true, sort: p => p.taxPercent, render: p => p.taxPercent + '%' }]} /></>}
    {!list && !err && <p className="dim">Loading</p>}
    {edit && <PlanEditor plan={edit === 'new' ? undefined : edit} onClose={() => setEdit(undefined)} onDrop={p => { setEdit(undefined); setDrop(p) }} onSaved={() => { void load() }} />}
    {drop && <Dialog title={`Archive ${drop.name}?`} onClose={() => setDrop(undefined)} foot={<><Btn onClick={() => setDrop(undefined)}>Keep it</Btn><Btn kind="danger" onClick={() => { const p = drop; setDrop(undefined); void api(`/owner/plans/${p.id}/archive`, {}).then(() => { toast('Plan archived.'); return load() }).catch(e => setErr(e.message)) }}>Archive plan</Btn></>}><p>Nobody can choose it any more. Companies that are on it stay on it and keep paying the same price.</p></Dialog>}</Page>
}

function PlanEditor({ plan, onClose, onSaved, onDrop }: { plan?: Plan; onClose: () => void; onSaved: () => void; onDrop: (p: Plan) => void }) {
  // After Stripe refused a save the plan exists: saving again must edit it, not make a second one.
  const [saved, setSaved] = useState(plan), [v, setV] = useState<F>(form(plan)), [err, setErr] = useState(''), [busy, setBusy] = useState(false)
  const set = (k: keyof F, x: string | boolean) => setV({ ...v, [k]: x })
  const ok = v.name.trim() !== '' && [v.minutes, v.included, v.trial, v.newDays, v.newPeople, v.newNumbers, v.newCalls].every(whole) && num(v.newCalls) >= 1 && num(v.newPeople) >= 1 && [v.seat, v.number, v.over, v.tax, v.newSpend].every(s => num(s) >= 0) && [v.ai, v.sms].every(s => s === '' || num(s) >= 0) && num(v.tax) <= 100
  const body = () => ({ name: v.name.trim(), public: v.public, seatCents: Math.round(num(v.seat) * 100), minutesPerSeat: num(v.minutes), overageCentsPerMin: num(v.over), numberCents: Math.round(num(v.number) * 100), numbersIncluded: num(v.included), aiCentsPerMin: v.ai === '' ? null : num(v.ai), smsCents: v.sms === '' ? null : num(v.sms), trialDays: num(v.trial), taxPercent: num(v.tax), newDays: num(v.newDays), newCalls: num(v.newCalls), newSpend: num(v.newSpend), newPeople: num(v.newPeople), newNumbers: num(v.newNumbers) })
  const save = async () => {
    setBusy(true); setErr('')
    try {
      const r = await api<Plan & { notMoved?: string[] }>(saved ? `/owner/plans/${saved.id}` : '/owner/plans', body(), saved ? 'PATCH' : 'POST')
      onSaved(); onClose(); toast(r.notMoved?.length ? `Saved. ${r.notMoved.length} companies kept the old price for now. Save again to retry.` : 'Plan saved.')
    } catch (e) { if (e instanceof ApiError && e.code === 'stripe' && e.data?.plan) { setSaved(e.data.plan); onSaved() } setErr(e instanceof ApiError && e.code === 'billing-off' ? 'Stripe is not connected to this server yet.' : (e as Error).message) } finally { setBusy(false) }
  }
  const t = (k: keyof F, label: string, hint?: string, mode: 'numeric' | 'decimal' = 'decimal') => <Field label={label} hint={hint}><input inputMode={mode} value={v[k] as string} onChange={e => set(k, e.target.value.replace(mode === 'numeric' ? /\D/g : /[^\d.]/g, ''))} /></Field>
  return <Dialog side title={plan ? `Plan ${plan.name}` : 'Add plan'} onClose={onClose} foot={<>{plan && <Btn kind="quiet" onClick={() => onDrop(plan)}>Archive</Btn>}<Btn kind="primary" disabled={busy || !ok} onClick={() => void save()}>Save plan</Btn></>}>
    <section className="stack"><Field label="Name"><input maxLength={80} value={v.name} onChange={e => set('name', e.target.value)} /></Field><div className="panel"><Toggle label="For sale on the sign-up page" hint="Off: only you can put a company on it." value={v.public} onChange={x => set('public', x)} /></div></section>
    <section className="stack"><h3>Price</h3><div className="formgrid">{t('seat', 'Per person, dollars a month')}{t('minutes', 'Minutes included per person', undefined, 'numeric')}{t('over', 'Extra minute, cents', 'Fractions are fine, such as 1.5.')}{t('number', 'Per phone number, dollars a month')}{t('included', 'Numbers included', undefined, 'numeric')}{t('tax', 'Taxes and fees (waiting for the telecom lawyer)')}</div></section>
    <section className="stack"><h3>Extras</h3><div className="formgrid">{t('ai', 'Call summary, cents per minute', 'Leave empty to include it.')}{t('sms', 'Text message, cents', 'Leave empty to include it.')}{t('trial', 'Free trial, days', undefined, 'numeric')}</div></section>
    <section className="stack"><h3>Limits for a new company</h3><div className="formgrid">{t('newDays', 'For how many days', undefined, 'numeric')}{t('newCalls', 'Calls at the same time', undefined, 'numeric')}{t('newSpend', 'Calls, dollars per day')}{t('newPeople', 'People', undefined, 'numeric')}{t('newNumbers', 'Numbers', undefined, 'numeric')}</div><small>They end early when you graduate a company by hand.</small></section>
    {saved && !saved.inStripe && <p className="dim">This plan is saved but not in Stripe yet. Save again to send it.</p>}<ErrorText>{err}</ErrorText></Dialog>
}

export interface Billed { id: string; name: string; planId: string | null; plan: string | null; billingState: string | null; failedAt: string | null; newUntil: string | null }
type Act = (f: () => Promise<unknown>, done: string) => Promise<void>
const paying = (c: Billed) => c.billingState === 'active' || c.billingState === 'past_due'
const sure = (e: unknown) => e instanceof ApiError && e.code === 'stripe-unsure'

/** The operator's billing controls for one company, inside its side panel. `act` shows the error and reloads. */
export function CompanyBilling({ c, act }: { c: Billed; act: Act }) {
  const base = '/owner/companies/' + c.id, [plans, setPlans] = useState<Plan[]>(), [off, setOff] = useState(false), [pick, setPick] = useState(c.planId ?? ''), [days, setDays] = useState('14'), [ask, setAsk] = useState<'free' | 'trial'>(), [dlg, setDlg] = useState<'discount' | 'refund'>()
  useEffect(() => { api<Plan[]>('/owner/plans').then(x => setPlans(x.filter(p => !p.archivedAt))).catch(e => { if (e instanceof ApiError && e.code === 'billing-off') setOff(true) }) }, [])
  const apply = () => pick ? void act(() => api(base + '/plan', { planId: pick }), 'Plan set.') : setAsk('free')
  const trial = () => { setAsk(undefined); void act(() => api(base + '/trial', { days: +days }), 'Trial set.') }
  const validDays = whole(days) && +days >= 1 && +days <= 365
  if (off) return <section className="stack"><h3>Plan and billing</h3><small>Stripe is not connected to this server, so plans cannot be set yet.</small></section>
  return <section className="stack"><h3>Plan and billing</h3>
    <p>{c.plan ? <><b>{c.plan}</b>{c.billingState && <> <Tag tone={c.billingState === 'past_due' ? 'bad' : c.billingState === 'active' ? 'good' : 'info'}>{c.billingState.replace('_', ' ')}</Tag></>}</> : 'No plan. Free to use.'}</p>
    <div className="row"><select aria-label="Plan" value={pick} onChange={e => setPick(e.target.value)}><option value="">No plan (free)</option>{plans?.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select><Btn disabled={pick === (c.planId ?? '') || !plans} onClick={apply}>Set plan</Btn></div>
    <small>A paying company moves to the new prices from its next billing month and gets a mail. A company without a card is asked to add one.</small>
    {c.planId && <><div className="row"><input aria-label="Days" inputMode="numeric" style={{ width: 80 }} value={days} onChange={e => setDays(e.target.value.replace(/\D/g, ''))} /><span>days from today</span><Btn disabled={!validDays} onClick={() => paying(c) ? setAsk('trial') : trial()}>Extend trial</Btn></div>
      {paying(c) && <small>This company is already paying. This restarts the trial and moves the billing date.</small>}
      <div className="row"><Btn onClick={() => setDlg('discount')}>Give a discount</Btn><Btn onClick={() => setDlg('refund')}>Refund</Btn>{c.newUntil && Date.parse(c.newUntil) > Date.now() && <Btn onClick={() => void act(() => api(base + '/graduate', {}), 'New-company limits are lifted.')}>End new-company limits</Btn>}</div></>}
    {ask === 'free' && <Dialog title="Take the plan away?" onClose={() => setAsk(undefined)} foot={<><Btn onClick={() => setAsk(undefined)}>Keep it</Btn><Btn kind="danger" onClick={() => { setAsk(undefined); void act(() => api(base + '/plan', { planId: null }), 'The company is free now.') }}>Make it free</Btn></>}><p>{c.name} goes back to free at once. A subscription is cancelled now, without a refund.</p></Dialog>}
    {ask === 'trial' && <Dialog title="Extend the trial?" onClose={() => setAsk(undefined)} foot={<><Btn onClick={() => setAsk(undefined)}>Do not change</Btn><Btn kind="primary" onClick={trial}>Extend trial</Btn></>}><p>This restarts the trial and moves the billing date. The trial ends {days} days from today and nothing is charged until then.</p></Dialog>}
    {dlg === 'discount' && <Discount base={base} onClose={() => setDlg(undefined)} act={act} />}{dlg === 'refund' && <Refund base={base} onClose={() => setDlg(undefined)} act={act} />}</section>
}

/** The request id is made when the dialog opens and kept for retries, so a second click or a retry is never done twice. */
function useRequest(base: string, path: 'discount' | 'refund', body: () => object, onClose: () => void, act: Act, done: string) {
  const [id] = useState(() => crypto.randomUUID()), [err, setErr] = useState(''), [busy, setBusy] = useState(false)
  const send = async () => { setBusy(true); setErr(''); try { await api(`${base}/${path}`, { ...body(), requestId: id }); onClose(); void act(async () => {}, done) } catch (e) { setErr(sure(e) ? `${(e as Error).message} Keep this window open and press the button again in 5 minutes.` : e instanceof ApiError && e.code === 'billing-off' ? 'Stripe is not connected to this server yet.' : (e as Error).message) } finally { setBusy(false) } }
  return { err, busy, send }
}
function Discount({ base, onClose, act }: { base: string; onClose: () => void; act: Act }) {
  const [pct, setPct] = useState('10'), [months, setMonths] = useState('3'), ok = whole(pct) && +pct >= 1 && +pct <= 100 && whole(months) && +months >= 1 && +months <= 36
  const r = useRequest(base, 'discount', () => ({ percent: +pct, months: +months }), onClose, act, 'Discount given.')
  return <Dialog title="Give a discount" onClose={onClose} foot={<Btn kind="primary" disabled={r.busy || !ok} onClick={() => void r.send()}>Give discount</Btn>}><div className="formgrid"><Field label="Percent off"><input inputMode="numeric" value={pct} onChange={e => setPct(e.target.value.replace(/\D/g, ''))} /></Field><Field label="For how many months"><input inputMode="numeric" value={months} onChange={e => setMonths(e.target.value.replace(/\D/g, ''))} /></Field></div><p className="dim">It applies to the next invoices of the subscription. The company needs a card first.</p><ErrorText>{r.err}</ErrorText></Dialog>
}
function Refund({ base, onClose, act }: { base: string; onClose: () => void; act: Act }) {
  const [amount, setAmount] = useState(''), ok = num(amount) > 0 && Math.round(num(amount) * 100) >= 1
  const r = useRequest(base, 'refund', () => ({ cents: Math.round(num(amount) * 100) }), onClose, act, 'Refund sent to the card.')
  return <Dialog title="Refund" onClose={onClose} foot={<Btn kind="danger" disabled={r.busy || !ok} onClick={() => void r.send()}>Refund {ok ? dollars(Math.round(num(amount) * 100)) : ''}</Btn>}><Field label="Dollars" hint="Goes back to the card of the last paid invoice, up to what is left of it."><input autoFocus inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value.replace(/[^\d.]/g, ''))} /></Field><ErrorText>{r.err}</ErrorText></Dialog>
}
