import { useState } from 'react'
import { Btn, Dialog, Field } from '../components/ui'
import { fmtPhone } from '../lib'
import { api, ApiError } from './api'
import { dollars } from './money'

interface Found { numbers: { e164: string; city?: string; state?: string }[]; monthlyCents: number | null; included: number; active: number }
/** The purchase may have gone through, or is being checked: never offered to buy again from this screen. */
const STUCK = ['carrier', 'not-added', 'checking']

/** Admin → Phone numbers → Get a new number, and the same on the operator's company page (`operator`: may mark a number checked). `base` is /admin/numbers or /owner/companies/<id>/numbers. */
export function BuyNumber({ base, operator, onDone, onClose }: { base: string; operator?: boolean; onDone: () => Promise<unknown> | void; onClose: () => void }) {
  const [area, setArea] = useState(''), [found, setFound] = useState<Found>(), [busy, setBusy] = useState(''), [err, setErr] = useState(''), [pick, setPick] = useState(''), [stuck, setStuck] = useState<string[]>([])
  const search = async () => { setErr(''); setPick(''); setBusy('search'); try { setFound(await api<Found>(`${base}/available?areaCode=${area}`)) } catch (e) { setErr((e as Error).message) } finally { setBusy('') } }
  const buy = async (e164: string) => {
    setErr(''); setBusy(e164)
    try { await api(base + '/buy', { e164 }); await onDone(); onClose() } catch (e) { setErr((e as Error).message); if (e instanceof ApiError && STUCK.includes(e.code)) setStuck(s => [...s, e164]) } finally { setBusy('') }
  }
  const checked = async (e164: string) => { setErr(''); try { await api(base + '/checked', { e164 }); setStuck(s => s.filter(x => x !== e164)); await onDone() } catch (e) { setErr((e as Error).message) } }
  const price = !found || found.monthlyCents === null ? null : found.monthlyCents === 0 ? `Included in the plan (${found.active} of ${found.included} used).` : `${dollars(found.monthlyCents)} a month, added to the plan’s bill.`
  const held = stuck.includes(pick)
  return <Dialog title="Get a new number" onClose={onClose} foot={pick ? <><Btn onClick={() => setPick('')}>Back</Btn>{held && operator && <Btn onClick={() => void checked(pick)}>Checked with the carrier</Btn>}<Btn kind="primary" disabled={!!busy || held} onClick={() => void buy(pick)}>{busy ? 'Buying…' : `Buy ${fmtPhone(pick)}`}</Btn></> : undefined}>
    {!pick ? <>
      <div className="row"><Field label="Area code"><input autoFocus inputMode="numeric" maxLength={3} placeholder="305" style={{ width: 90 }} value={area} onChange={e => setArea(e.target.value.replace(/\D/g, ''))} onKeyDown={e => { if (e.key === 'Enter' && /^[2-9]\d\d$/.test(area)) void search() }} /></Field><Btn disabled={!/^[2-9]\d\d$/.test(area) || !!busy} onClick={() => void search()}>{busy === 'search' ? 'Searching…' : 'Search'}</Btn></div>
      {price && <small>{price}</small>}
      {found && !found.numbers.length && <p className="dim">No numbers for sale in {area} right now. Try a nearby area code.</p>}
      {found?.numbers.map(n => <div className="row nowrap" key={n.e164}><b>{fmtPhone(n.e164)}</b><small>{[n.city, n.state].filter(Boolean).join(', ')}</small><Btn className="push" disabled={stuck.includes(n.e164) && !operator} onClick={() => setPick(n.e164)}>Buy</Btn></div>)}
    </> : <p>Buy {fmtPhone(pick)}? {price ?? ''} It rings the first department until you change it.</p>}
    {err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}
  </Dialog>
}
