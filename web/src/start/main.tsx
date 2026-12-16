import { useEffect, useState, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/hanken-grotesk'
import '../styles.css'
import { BRAND } from '../brand'
import { Btn, Field } from '../components/ui'
import { api, ApiError } from '../live/api'
import { planLines, type PlanInfo } from '../live/money'
import { KIND, ReadText } from '../live/ReadText'

/** Sign-up of a new company: details, the mailed link, a password and a plan, then Stripe's page. The token of the link stays after "#", so it never reaches server logs. */
const token = /^#([\w-]{20,100})$/.exec(location.hash)?.[1], done = new URLSearchParams(location.search).get('done') === '1'
const Err = ({ children }: { children: string }) => children ? <p role="alert" style={{ color: 'var(--bad)' }}>{children}</p> : null
const calm = (e: unknown) => e instanceof ApiError && e.code === 'billing-off' ? 'Payments are not set up on this server yet. Please come back later.' : (e as Error).message

function Details() {
  const [v, setV] = useState({ company: '', name: '', email: '' }), [sent, setSent] = useState(false), [err, setErr] = useState(''), [busy, setBusy] = useState(false)
  const go = async (e: FormEvent) => { e.preventDefault(); setBusy(true); setErr(''); try { await api('/signup/start', { company: v.company.trim(), name: v.name.trim(), email: v.email.trim() }); setSent(true) } catch (x) { setErr((x as Error).message) } finally { setBusy(false) } }
  if (sent) return <form><h1>Check your mail</h1><p>We sent a link to {v.email.trim()}. Open it to set your password and choose a plan. The link works for 24 hours.</p><small>Nothing arrived? Look in the spam folder, then try again in a few minutes.</small></form>
  return <form onSubmit={e => void go(e)}><h1>Start with {BRAND}</h1><p>Phone calls and a sales dialer for your team. Set up takes a few minutes.</p>
    <Field label="Company name"><input autoFocus required maxLength={80} autoComplete="organization" value={v.company} onChange={e => setV({ ...v, company: e.target.value })} /></Field>
    <Field label="Your name"><input required maxLength={80} autoComplete="name" value={v.name} onChange={e => setV({ ...v, name: e.target.value })} /></Field>
    <Field label="Work email" hint="We mail you a link to continue."><input type="email" required maxLength={200} autoComplete="email" value={v.email} onChange={e => setV({ ...v, email: e.target.value })} /></Field>
    <Err>{err}</Err><Btn type="submit" kind="primary" disabled={busy || !v.company.trim() || !v.name.trim()}>Send me the link</Btn><small>Already have an account? <a href="./app.html">Sign in</a></small></form>
}

function Choose({ token }: { token: string }) {
  const [docs, setDocs] = useState<{ kind: string; version: number }[]>(), [yes, setYes] = useState<string[]>([]), [reading, setReading] = useState<{ kind: string; version: number }>()
  useEffect(() => { void api<{ kind: string; version: number }[]>('/documents').then(setDocs).catch(x => setErr((x as Error).message)) }, [])
  const [a, setA] = useState(''), [b, setB] = useState(''), [plans, setPlans] = useState<PlanInfo[]>(), [err, setErr] = useState(''), [busy, setBusy] = useState(false)
  const confirm = async (e: FormEvent) => {
    e.preventDefault(); if (a.length < 12) return setErr('Use at least 12 characters. Several ordinary words work well.'); if (a !== b) return setErr('The two passwords are different.')
    setBusy(true); setErr(''); try { setPlans((await api<{ plans: PlanInfo[] }>('/signup/confirm', { token, password: a, accepted: docs!.map(d => ({ kind: d.kind, version: d.version })) })).plans) } catch (x) { setErr((x as Error).message) } finally { setBusy(false) }
  }
  const pick = async (id: string) => { setBusy(true); setErr(''); try { location.assign((await api<{ url: string }>('/signup/checkout', { token, planId: id })).url) } catch (x) { setErr(calm(x)); setBusy(false) } }
  if (!plans) return <form onSubmit={e => void confirm(e)}><h1>Choose a password</h1><p>This is the password you will use to sign in.</p>
    <Field label="Password" hint="At least 12 characters"><input autoFocus type="password" autoComplete="new-password" maxLength={200} value={a} onChange={e => setA(e.target.value)} /></Field><Field label="Repeat the password"><input type="password" autoComplete="new-password" maxLength={200} value={b} onChange={e => setB(e.target.value)} /></Field>
    {!!docs?.length && <fieldset style={{ border: 0, padding: 0, margin: 0, display: 'grid', gap: 8 }}><legend style={{ fontWeight: 600, paddingBottom: 6 }}>Before you start</legend>{docs.map(d => <label className="row nowrap" key={d.kind}><input type="checkbox" checked={yes.includes(d.kind)} onChange={e => setYes(e.target.checked ? [...yes, d.kind] : yes.filter(k => k !== d.kind))} /><span>I accept the <button type="button" className="btn quiet" style={{ padding: 0, textDecoration: 'underline' }} onClick={() => setReading(d)}>{KIND[d.kind]?.toLowerCase()}</button></span></label>)}</fieldset>}
    <Err>{err}</Err><Btn type="submit" kind="primary" disabled={busy || !a || !docs || yes.length < docs.length}>Continue</Btn>{reading && <ReadText kind={reading.kind} version={reading.version} onClose={() => setReading(undefined)} />}{err.includes('expired') && <small><a href="./start.html">Sign up again</a></small>}</form>
  return <form className="plans"><h1>Choose a plan</h1><p>You add your card on the next page. Prices are in US dollars.</p>
    {!plans.length && <p>No plans are on sale yet. Please come back later.</p>}
    {plans.map(p => <section key={p.id} className="panel pad stack"><h2>{p.name}</h2><ul style={{ margin: 0, paddingLeft: 18 }}>{planLines(p).map(l => <li key={l}>{l}</li>)}</ul><div><Btn type="button" kind="primary" disabled={busy} onClick={() => void pick(p.id)}>{p.trialDays ? 'Start free trial' : `Choose ${p.name}`}</Btn></div></section>)}<Err>{err}</Err></form>
}

function Ready() { return <form><h1>Thank you</h1><p>Your company will be ready in a minute. We mail you when it is. Then sign in with your email and the password you chose.</p><a className="btn primary" href="./app.html">Sign in</a></form> }

createRoot(document.getElementById('root')!).render(<main className="login" style={{ alignItems: 'start', padding: '6vh 0' }}>{done ? <Ready /> : token ? <Choose token={token} /> : <Details />}</main>)
