import { useEffect, useState, type FormEvent } from 'react'
import { BRAND } from '../brand'
import { Btn, Field } from '../components/ui'
import { api, ApiError } from './api'
import { CodeField } from './SecondStep'

export function Login({ onIn }: { onIn: () => void }) {
  const [email, setEmail] = useState(''), [password, setPassword] = useState(''), [second, setSecond] = useState(''), [code, setCode] = useState(''), [lost, setLost] = useState(false), [err, setErr] = useState(''), [busy, setBusy] = useState(false)
  const attempt = async (e: FormEvent, f: () => Promise<void>) => { e.preventDefault(); setBusy(true); setErr(''); try { await f() } catch (x) { setErr((x as Error).message); setCode(''); if (x instanceof ApiError && x.code === 'restart') { setSecond(''); setPassword('') } } finally { setBusy(false) } }
  const error = err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>
  if (second) return <main className="login"><form onSubmit={e => void attempt(e, async () => { await api('/login/code', { second, code }); onIn() })}><h1>Second step</h1>{lost ? <Field label="Recovery code" hint="One of the eight codes you saved. Each works once."><input key="r" autoFocus required maxLength={20} autoComplete="off" value={code} onChange={e => setCode(e.target.value)} /></Field> : <CodeField value={code} onChange={setCode} />}{error}<Btn type="submit" kind="primary" disabled={busy || !code}>{busy ? 'Checking' : 'Sign in'}</Btn>
    <Btn kind="quiet" onClick={() => { setLost(!lost); setCode(''); setErr('') }}>{lost ? 'Use the app instead' : 'I do not have my phone'}</Btn>{lost && <small>No codes either? Ask your admin to reset your second step.</small>}</form></main>
  return <main className="login"><form onSubmit={e => void attempt(e, async () => { const r = await api<{ second?: string }>('/login', { email, password }); if (r.second) { setCode(''); setLost(false); setSecond(r.second) } else onIn() })}><h1>Sign in to {BRAND}</h1><Field label="Email"><input type="email" required autoComplete="username" value={email} onChange={e => setEmail(e.target.value)} /></Field><Field label="Password"><input type="password" required autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} /></Field>{error}<Btn type="submit" kind="primary" disabled={busy}>{busy ? 'Signing in' : 'Sign in'}</Btn></form></main>
}

/** Opened from an invitation or password link. The token stays after "#", so it never reaches server logs. */
export function AcceptInvite({ token, onDone }: { token: string; onDone: () => void }) {
  const [who, setWho] = useState<{ name: string; email: string }>(), [a, setA] = useState(''), [b, setB] = useState(''), [err, setErr] = useState(''), [dead, setDead] = useState(''), [busy, setBusy] = useState(false)
  useEffect(() => { api<{ name: string; email: string }>('/invite/check', { token }).then(setWho).catch(e => setDead(e.message)) }, [token])
  const go = async (e: FormEvent) => {
    e.preventDefault()
    if (a.length < 12) return setErr('Use at least 12 characters. Several ordinary words work well.')
    if (a !== b) return setErr('The two passwords are different.')
    setBusy(true); setErr('')
    try { await api('/invite/accept', { token, password: a }); await api('/login', { email: who!.email, password: a }); onDone() } catch (x) { setErr((x as Error).message); setBusy(false) }
  }
  return <main className="login"><form onSubmit={go}><h1>{dead ? 'This link does not work' : who ? `Welcome, ${who.name}` : 'Checking the link'}</h1>{dead && <><p>{dead}</p><Btn kind="primary" onClick={onDone}>Go to sign in</Btn></>}
    {who && !dead && <><p>Choose a password for {who.email}.</p><input type="email" autoComplete="username" value={who.email} readOnly hidden /><Field label="New password" hint="At least 12 characters"><input autoFocus type="password" autoComplete="new-password" maxLength={200} value={a} onChange={e => setA(e.target.value)} /></Field><Field label="Repeat the password"><input type="password" autoComplete="new-password" maxLength={200} value={b} onChange={e => setB(e.target.value)} /></Field>{err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}<Btn type="submit" kind="primary" disabled={busy}>Save and sign in</Btn></>}</form></main>
}
