import { useEffect, useState, type FormEvent } from 'react'
import qrcode from 'qrcode-generator'
import { Copy, Download } from 'lucide-react'
import { BRAND } from '../brand'
import { Btn, Dialog, Field, Tag } from '../components/ui'
import { api } from './api'

const Err = ({ children }: { children: string }) => children ? <p role="alert" style={{ color: 'var(--bad)' }}>{children}</p> : null
export const CodeField = ({ value, onChange, label = 'Six-digit code from the app' }: { value: string; onChange: (v: string) => void; label?: string }) => <Field label={label}><input autoFocus required inputMode="numeric" autoComplete="one-time-code" maxLength={7} value={value} onChange={e => onChange(e.target.value.replace(/[^\d ]/g, ''))} /></Field>

/** Drawn in the browser. The key must never be sent to an online QR service. */
function Qr({ text }: { text: string }) {
  const q = qrcode(0, 'M'); q.addData(text); q.make(); const n = q.getModuleCount()
  let d = ''; for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.isDark(y, x)) d += `M${x + 4} ${y + 4}h1v1h-1z`
  return <svg viewBox={`0 0 ${n + 8} ${n + 8}`} width={208} height={208} role="img" aria-label="QR code for your authenticator app" style={{ background: '#fff', borderRadius: 8, maxWidth: '100%' }} shapeRendering="crispEdges"><path d={d} fill="#000" /></svg>
}
/** Scan, confirm, save the recovery codes. */
export function SetUp({ onDone }: { onDone: () => void }) {
  const [k, setK] = useState<{ key: string; uri: string }>(), [code, setCode] = useState(''), [err, setErr] = useState(''), [busy, setBusy] = useState(false), [recovery, setRecovery] = useState<string[]>(), [saved, setSaved] = useState(false), [note, setNote] = useState('')
  useEffect(() => { api<{ key: string; uri: string }>('/totp/begin', {}).then(setK).catch(e => setErr(e.message)) }, [])
  const go = async (e: FormEvent) => { e.preventDefault(); setBusy(true); setErr(''); try { setRecovery((await api<{ recovery: string[] }>('/totp/confirm', { code })).recovery) } catch (x) { setErr((x as Error).message); setCode('') } finally { setBusy(false) } }
  if (recovery) {
    const text = recovery.join('\n'), file = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([`${BRAND} recovery codes. Each works once.\n\n${text}\n`], { type: 'text/plain' })); a.download = 'recovery-codes.txt'; a.click(); URL.revokeObjectURL(a.href) }
    return <div className="stack"><p>The second step is on. Save these codes. If you lose your phone, each one lets you sign in once. They are not shown again.</p><pre aria-label="Recovery codes" style={{ columns: 2, margin: 0, fontSize: 16, lineHeight: 1.9 }}>{text}</pre><div className="row"><Btn icon={Download} onClick={file}>Download</Btn><Btn icon={Copy} onClick={() => void navigator.clipboard.writeText(text).then(() => setNote('Copied.'), () => setNote('Copying is blocked. Use Download.'))}>Copy</Btn>{note && <small role="status">{note}</small>}</div>
      <label className="row nowrap"><input type="checkbox" checked={saved} onChange={e => setSaved(e.target.checked)} />I saved the codes</label><div><Btn kind="primary" disabled={!saved} onClick={onDone}>Done</Btn></div></div>
  }
  return <form className="stack" style={{ padding: 0, width: 'auto' }} onSubmit={go}><p>Open an authenticator app on your phone, such as Google Authenticator or Microsoft Authenticator, and scan this code.</p>{k && <><Qr text={k.uri} /><details><summary>Cannot scan it?</summary><p>Enter this key in the app by hand:</p><code style={{ overflowWrap: 'anywhere' }}>{k.key.match(/.{4}/g)!.join(' ')}</code></details></>}<CodeField value={code} onChange={setCode} /><Err>{err}</Err><div><Btn type="submit" kind="primary" disabled={busy || !k || code.replace(/ /g, '').length !== 6}>Turn on</Btn></div></form>
}
/** The company requires a second step and this person has none yet. */
export const Enroll = ({ onDone, onSignOut }: { onDone: () => void; onSignOut: () => void }) => <main className="login"><div className="panel pad stack" style={{ maxWidth: 460 }}><h1>Protect your account</h1><p>Your company requires a second step when signing in. It takes about a minute.</p><SetUp onDone={onDone} /><div><Btn kind="quiet" onClick={onSignOut}>Sign out</Btn></div></div></main>

/** The "Sign-in" tab of My settings. */
export function SignInSettings() {
  const [on, setOn] = useState<boolean>(), [open, setOpen] = useState<'set' | 'off'>(), [code, setCode] = useState(''), [err, setErr] = useState('')
  const load = () => void api<{ totp: boolean }>('/me').then(m => setOn(m.totp)).catch(e => setErr(e.message)); useEffect(load, [])
  const off = async () => { setErr(''); try { await api('/totp/off', { code }); setOpen(undefined); load() } catch (e) { setErr((e as Error).message); setCode('') } }
  return <section className="panel"><div className="setrow" style={{ cursor: 'default' }}><span><b>Second step when signing in</b><small>A code from your phone, in addition to the password. A stolen password alone is then useless.</small></span><span className="row nowrap">{on !== undefined && <Tag tone={on ? 'good' : 'warn'}>{on ? 'On' : 'Off'}</Tag>}{on === false && <Btn kind="primary" onClick={() => setOpen('set')}>Set up</Btn>}{on && <Btn onClick={() => { setCode(''); setErr(''); setOpen('off') }}>Turn off</Btn>}</span></div>{!open && <Err>{err}</Err>}
    {open === 'set' && <Dialog title="Set up the second step" onClose={() => { setOpen(undefined); load() }}><SetUp onDone={() => { setOpen(undefined); load() }} /></Dialog>}
    {open === 'off' && <Dialog title="Turn off the second step?" onClose={() => setOpen(undefined)} foot={<><Btn onClick={() => setOpen(undefined)}>Keep it on</Btn><Btn kind="danger" disabled={code.replace(/ /g, '').length !== 6} onClick={() => void off()}>Turn off</Btn></>}><p>Anyone who learns your password will be able to sign in.</p><CodeField value={code} onChange={setCode} /><Err>{err}</Err></Dialog>}</section>
}
