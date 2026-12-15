import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Btn, Dialog, Page, Tag } from '../components/ui'
import { toast } from '../store'
import { api, ApiError } from './api'
import { day, dollars, holdDate, planLines, type PlanInfo } from './money'

export interface Bill { plan: PlanInfo | null; state: 'none' | 'trial' | 'active' | 'past_due' | 'cancelled'; periodStart: string | null; periodEnd: string | null; people: number; minutes: { used: number; included: number }; expectedCents: number; newUntil: string | null; failedAt: string | null; hasCard: boolean; owner: boolean; nextPlan: { id: string; name: string } | null; trialDays: number }
const CHANGED = 'billing-changed'
export const billingChanged = () => dispatchEvent(new Event(CHANGED))
const STATE = { none: ['No plan', 'mute'], trial: ['Free trial', 'info'], active: ['Paid', 'good'], past_due: ['Payment failed', 'bad'], cancelled: ['Cancelled', 'mute'] } as const
const ErrorText = ({ children }: { children: string }) => children ? <p role="alert" style={{ color: 'var(--bad)' }}>{children}</p> : null
/** Stripe not set up is a fact of this server, not a fault of the person who clicked. */
const calm = (e: unknown) => e instanceof ApiError && e.code === 'billing-off' ? 'Payments are not set up on this server yet. Ask whoever runs the service.' : (e as Error).message

export function useBill() {
  const [bill, setBill] = useState<Bill>(), [err, setErr] = useState('')
  const load = useCallback(() => api<Bill>('/billing').then(b => { setBill(b); setErr('') }).catch(e => setErr(calm(e))), [])
  useEffect(() => { void load(); addEventListener(CHANGED, load); return () => removeEventListener(CHANGED, load) }, [load])
  return { bill, err, load }
}

/** Sends the browser to the page Stripe made. */
async function leaveFor(path: string, body: object = {}) { const r = await api<{ url: string }>(path, body); location.assign(r.url) }

/** Shown above every screen of an admin: a card is missing, or a payment failed. */
export function BillingBanner() {
  const { bill } = useBill()
  if (!bill?.plan) return null
  if (bill.state === 'past_due' && bill.failedAt) { const at = holdDate(bill.failedAt); return <div className="banner" role="status" style={{ borderRadius: 0 }}><span>{at.getTime() > Date.now() ? `Payment failed. Outgoing calls stop on ${day(at)}.` : 'Payment failed. Outgoing calls are stopped until the bill is paid.'}</span><Link className="btn plain" to="/admin/billing">Open billing</Link></div> }
  if (!bill.hasCard && bill.state !== 'cancelled') return <div className="banner" role="status" style={{ borderRadius: 0 }}><span>Add a card to keep your plan after the free period.</span><Link className="btn plain" to="/admin/billing">Add a card</Link></div>
  return null
}

export function BillingPage() { return <Page title="Billing" intro="Your plan, this month’s use and the next bill. Stripe takes the payment."><BillView /></Page> }

/** What a company whose payment is far overdue sees instead of the app. */
export function BillingOnly({ onSignOut }: { onSignOut: () => void }) {
  return <main className="main" style={{ maxWidth: 900, margin: '0 auto' }}><Page title="Billing" intro="Your company is paused because a payment is overdue. Pay the bill and everything works again." actions={<Btn onClick={onSignOut}>Sign out</Btn>}><BillView held /></Page></main>
}

function BillView({ held }: { held?: boolean }) {
  const { bill, err, load } = useBill(), [bad, setBad] = useState(''), [busy, setBusy] = useState(false), [pick, setPick] = useState(false), [ask, setAsk] = useState(false)
  const go = async (f: () => Promise<unknown>, done?: string) => { setBusy(true); setBad(''); try { await f(); if (done) toast(done); await load(); billingChanged() } catch (e) { setBad(calm(e)) } finally { setBusy(false) } }
  if (!bill) return err ? <><ErrorText>{err}</ErrorText><div><Btn onClick={() => void load()}>Try again</Btn></div></> : <p className="dim">Loading</p>
  const p = bill.plan, [stateLabel, tone] = STATE[bill.state], minutes = bill.minutes, over = Math.max(0, minutes.used - minutes.included)
  if (!p) return <section className="panel pad stack"><h2>No plan</h2><p>Your company is not on a plan, so nothing is charged. If you want one, ask your phone service provider.</p></section>
  return <>
    {bill.state === 'past_due' && bill.failedAt && <div className="banner"><span>The last payment failed on {day(bill.failedAt)}. {holdDate(bill.failedAt).getTime() > Date.now() ? `Outgoing calls stop on ${day(holdDate(bill.failedAt))} unless it is paid.` : 'Outgoing calls are stopped until it is paid.'} Update your card to pay it.</span></div>}
    {bill.state === 'cancelled' && <div className="banner"><span>The subscription has ended, so outgoing calls are stopped. Add a card to start it again.</span></div>}
    <ErrorText>{bad}</ErrorText>
    <section className="panel pad stack"><div className="row"><h2>{p.name}</h2><Tag tone={tone}>{stateLabel}</Tag></div>
      <ul style={{ margin: 0, paddingLeft: 18 }}>{planLines({ ...p, trialDays: bill.trialDays }, !bill.hasCard).map(l => <li key={l}>{l}</li>)}</ul>
      {bill.nextPlan && bill.periodEnd && <p><b>Changes to {bill.nextPlan.name} on {day(bill.periodEnd)}.</b></p>}
      {bill.state === 'trial' && bill.periodEnd && <p>The free trial ends on {day(bill.periodEnd)}. Minutes in the trial are free.</p>}
      {bill.newUntil && Date.parse(bill.newUntil) > Date.now() && <p className="dim">New companies have lower limits until {day(bill.newUntil)}.</p>}</section>
    <div className="figures"><div><b>{bill.people}</b>{bill.people === 1 ? 'person' : 'people'}</div><div><b>{minutes.used.toLocaleString('en-US')} of {minutes.included.toLocaleString('en-US')}</b>minutes used{bill.periodEnd ? `, until ${day(bill.periodEnd)}` : ' this month'}</div>{over > 0 && <div className={bill.state === 'trial' ? '' : 'bad'}><b>{over.toLocaleString('en-US')}</b>{bill.state === 'trial' ? 'minutes over, free in the trial' : 'extra minutes'}</div>}<div><b>{dollars(bill.expectedCents)}</b>expected on the next bill</div></div>
    <p className="dim">The next bill is an estimate: people and numbers for the next month, minutes of this one, and tax.</p>
    <section className="panel pad stack"><h2>Card and invoices</h2>
      {bill.hasCard ? <><p>Update the card, see invoices and download receipts in Stripe.</p><div><Btn kind="primary" disabled={busy} onClick={() => void go(() => leaveFor('/billing/portal'))}>{held || bill.state === 'past_due' ? 'Update card and pay' : 'Card and invoices'}</Btn></div></>
        : <><p>{bill.state === 'cancelled' ? 'There is no active subscription. A new one starts when you add a card.' : 'There is no card yet.'} {bill.trialDays ? `The ${bill.trialDays} free days start when you add one.` : 'You pay from the day you add one.'}</p><div><Btn kind="primary" disabled={busy} onClick={() => void go(() => leaveFor('/billing/card'))}>Add a card</Btn></div></>}</section>
    {!held && <section className="panel pad stack"><h2>Plan</h2>{bill.owner ? <><p>{bill.hasCard ? 'Another plan starts with your next billing month. Nothing changes before then.' : 'Another plan starts at once. You have no card yet, so nothing is charged.'}</p><div className="row"><Btn disabled={busy} onClick={() => setPick(true)}>Change plan</Btn>{bill.hasCard && <Btn kind="danger" disabled={busy} onClick={() => setAsk(true)}>Cancel subscription</Btn>}</div></> : <p className="dim">Only the owner of the company can change the plan or cancel.</p>}</section>}
    {pick && <PlanPicker current={p.id} onClose={() => setPick(false)} onPick={id => { setPick(false); void go(() => api('/billing/plan', { planId: id }), bill.hasCard ? 'The plan changes at the start of your next billing month.' : 'The plan has changed.') }} />}
    {ask && <Dialog title="Cancel the subscription?" onClose={() => setAsk(false)} foot={<><Btn onClick={() => setAsk(false)}>Keep it</Btn><Btn kind="danger" onClick={() => { setAsk(false); void go(() => api('/billing/cancel', {}), 'The subscription ends with the paid month.') }}>Cancel subscription</Btn></>}><p>Everything keeps working until {bill.periodEnd ? day(bill.periodEnd) : 'the end of the paid month'}. Then outgoing calls stop; incoming calls still work. 30 days later the company is paused, unless you add a card again.</p></Dialog>}
  </>
}

function PlanPicker({ current, onPick, onClose }: { current: string; onPick: (id: string) => void; onClose: () => void }) {
  const [plans, setPlans] = useState<PlanInfo[]>(), [err, setErr] = useState('')
  useEffect(() => { api<PlanInfo[]>('/plans').then(setPlans).catch(e => setErr((e as Error).message)) }, [])
  return <Dialog title="Choose a plan" onClose={onClose}>{err && <ErrorText>{err}</ErrorText>}{!plans && !err && <p className="dim">Loading</p>}
    {plans?.map(x => <section key={x.id} className="panel pad stack"><div className="row"><h3>{x.name}</h3>{x.id === current && <Tag tone="info">Your plan</Tag>}</div><ul style={{ margin: 0, paddingLeft: 18 }}>{planLines(x).filter(l => !l.includes('free to start')).map(l => <li key={l}>{l}</li>)}</ul>{x.id !== current && <div><Btn kind="primary" onClick={() => onPick(x.id)}>Switch to {x.name}</Btn></div>}</section>)}</Dialog>
}
