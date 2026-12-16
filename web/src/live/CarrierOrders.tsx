import { useState } from 'react'
import { Btn, Field } from '../components/ui'
import { dayTime } from '../lib'
import { toast } from '../store'
import { api } from './api'

export interface CarrierOrder { id: string; item: string; orderId: string | null; state: 'unknown' | 'pending' | 'done' | 'failed'; tcr: string | null; /** Only for the owner role. */ feeCents: number | null; carrierStatus: string | null; attached: boolean; createdAt: string }
const STATE: Record<string, string> = { unknown: 'Unclear: it may have been placed', pending: 'With BulkVS', done: 'Finished', failed: 'Not placed' }

/** Staff: what was sent to BulkVS for one move or campaign, the button that sends it, and what to do after an unclear answer. `kind` decides the wording and the campaign id field. */
export function CarrierOrders({ kind, on, orders, canSend, send, done }: { kind: 'port' | 'tendlc'; on: boolean; orders: CarrierOrder[]; canSend: boolean; send: (due: string) => Promise<string>; done: () => Promise<unknown> }) {
  const [due, setDue] = useState(''), [found, setFound] = useState(''), [tcr, setTcr] = useState(''), [busy, setBusy] = useState(false), [err, setErr] = useState('')
  const open = orders.find(o => o.state === 'unknown' || o.state === 'pending')
  const run = async (f: () => Promise<string>) => { setBusy(true); setErr(''); try { toast(await f()); setFound(''); setTcr(''); await done() } catch (e) { setErr((e as Error).message) } finally { setBusy(false) } }
  if (!on) return <section className="stack"><h3>BulkVS</h3><p>BulkVS is not connected on this server. {kind === 'port' ? 'Send the request by hand and set its status below.' : 'Register it by hand and set its status below.'}</p></section>
  return <section className="stack"><h3>BulkVS</h3>
    {orders.map(o => <div key={o.id}><b>{o.orderId ? `Order ${o.orderId}` : 'Order'}</b>: {STATE[o.state]}{o.carrierStatus ? `, ${o.carrierStatus}` : ''}{kind === 'port' && o.state === 'pending' && !o.attached ? ', the files are not sent yet' : ''}{o.tcr ? `, campaign ${o.tcr}` : ''}{o.feeCents != null ? `, fee $${(o.feeCents / 100).toFixed(2)}` : ''} <small className="dim">{dayTime(Date.parse(o.createdAt))}</small></div>)}
    {canSend && !open && <div className="stack">
      {kind === 'port' && <Field label="Date to move (optional)" hint="A weekday. Leave it empty and BulkVS picks the first date it can."><input type="date" value={due} onChange={e => setDue(e.target.value)} /></Field>}
      <div><Btn kind="primary" disabled={busy} onClick={() => void run(() => send(due))}>Send to BulkVS</Btn></div>
      <small>{kind === 'port' ? 'The signed letter and the bill go with it. The request is then Sent, and the server checks the order every hour: the date and the finish come by themselves.' : 'BulkVS registers the brand and the campaign together and charges its fee. Once it tells you the campaign id, enter it here: the server then checks every hour for the approval.'}</small></div>}
    {open?.state === 'unknown' && <div className="stack"><p>BulkVS did not answer clearly. Look in BulkVS: if the {kind === 'port' ? 'order' : 'registration'} is there, enter its order number; if it is not, leave the field empty and send it again.</p>
      <div className="row"><input aria-label="Order number at BulkVS" maxLength={40} value={found} onChange={e => setFound(e.target.value)} /><Btn disabled={busy} onClick={() => void run(async () => { await api(`/owner/carrier-orders/${open.id}/checked`, found.trim() ? { orderId: found.trim() } : {}); return found.trim() ? 'Saved. The server follows this order now.' : 'Saved. It can be sent again.' })}>Save what I found</Btn></div></div>}
    {kind === 'tendlc' && open?.state === 'pending' && !open.tcr && <div className="row"><input aria-label="Campaign id at BulkVS" placeholder="Campaign id, like CW1549" maxLength={20} value={tcr} onChange={e => setTcr(e.target.value)} /><Btn disabled={busy || !/^\s*[A-Za-z0-9]{3,20}\s*$/.test(tcr)} onClick={() => void run(async () => { await api(`/owner/carrier-orders/${open.id}/tcr`, { tcr }); return 'Saved. The approval is checked every hour.' })}>Save the campaign id</Btn></div>}
    {err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}</section>
}
