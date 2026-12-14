import { useCallback, useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { Copy, Plus } from 'lucide-react'
import { Btn, Dialog, Field, Page, Table, Tag, Toggle } from '../components/ui'
import { ago, dayTime } from '../lib'
import { toast } from '../store'
import { api } from './api'

interface Crm { provider: string; status: 'on' | 'broken'; createLeads: boolean; at: string; waiting: number; failed: number; problem: string | null }
interface Hook { id: string; url: string; events: string[]; active: boolean; problem: string | null; waiting: number; failed: number }
interface Data { keys: { id: string; name: string; hint: string; canWrite: boolean; at: string; usedAt: string | null }[]; webhooks: Hook[]; crm: Crm | null; zohoReady: boolean; origin: string }
const EVENTS: [string, string][] = [['call.started', 'A customer is calling'], ['call.finished', 'A call is over'], ['call.updated', 'Outcome, note, text or summary was added']]
const Err = ({ children }: { children?: string }) => children ? <p role="alert" style={{ color: 'var(--bad)' }}>{children}</p> : null

function useLinks() {
  const [d, setD] = useState<Data>(), [err, setErr] = useState(''), load = useCallback(() => api<Data>('/admin/links').then(x => { setD(x); setErr('') }).catch(e => setErr(e.message)), [])
  useEffect(() => { void load(); const t = setInterval(load, 15_000); return () => clearInterval(t) }, [load])
  const run = async (f: () => Promise<unknown>, done: string) => { try { await f(); await load(); if (done) toast(done); return true } catch (e) { toast((e as Error).message); return false } }
  return { d, err, run }
}
/** Shown once; the server keeps only a fingerprint. */
function Secret({ title, text, value, onClose }: { title: string; text: string; value: string; onClose: () => void }) {
  return <Dialog title={title} onClose={onClose} foot={<><Btn icon={Copy} onClick={() => void navigator.clipboard.writeText(value).then(() => toast('Copied.'), () => toast('Copying is blocked. Select the text and copy it by hand.'))}>Copy</Btn><Btn kind="primary" onClick={onClose}>Done</Btn></>}><p>{text}</p><input readOnly aria-label={title} value={value} onFocus={e => e.target.select()} /></Dialog>
}

const RESULT: Record<string, string> = { connected: 'Zoho CRM is connected.', declined: 'Access was declined in Zoho. Nothing was changed.', expired: 'The connection took too long or was started in another browser. Try again.', failed: 'Zoho did not complete the connection. Try again in a moment.' }
export function CrmPage() {
  const { d, err, run } = useLinks(), { id } = useParams(), go = useNavigate(), [off, setOff] = useState(false), c = d?.crm
  useEffect(() => { if (id && RESULT[id]) { toast(RESULT[id]); go('/admin/crm', { replace: true }) } }, [id, go])
  const connect = () => void api<{ url: string }>('/crm/zoho/start', {}).then(r => { location.href = r.url }).catch(e => toast(e.message))
  return <Page title="CRM" intro="Calls, outcomes and summaries appear in your CRM by themselves, and the caller’s name comes from there."><Err>{err}</Err>{d && <>
    <section className="panel"><div className="setrow" style={{ cursor: 'default' }}><span><b>Zoho CRM</b><small>{c ? `Connected ${dayTime(Date.parse(c.at))}` : 'Finds the caller among Contacts and Leads, then adds the call to their record.'}</small></span><span className="row nowrap">{c && <Tag tone={c.status === 'on' ? 'good' : 'bad'}>{c.status === 'on' ? 'Connected' : 'Not working'}</Tag>}{!c ? <Btn kind="primary" disabled={!d.zohoReady} onClick={connect}>Connect</Btn> : <>{c.status === 'broken' && <Btn kind="primary" onClick={connect}>Connect again</Btn>}<Btn onClick={() => setOff(true)}>Disconnect</Btn></>}</span></div>
      {c && <Toggle label="Create a lead for new customers" hint="When nobody in Zoho has this phone number." value={c.createLeads} onChange={createLeads => void run(() => api('/crm', { createLeads }, 'PATCH'), 'Saved.')} />}</section>
    {!d.zohoReady && <p className="dim">The system operator has to register this server with Zoho first. The steps are in the installation guide.</p>}
    {c && (c.status === 'broken' ? <div className="banner" role="alert"><span>Zoho stopped accepting the connection. Connect again, and the {c.waiting} waiting {c.waiting === 1 ? 'entry' : 'entries'} will be sent.</span></div>
      : (c.waiting > 0 || c.failed > 0) && <section className="panel pad stack"><h2>{c.waiting} waiting{c.failed ? `, ${c.failed} not sent` : ''}</h2>{c.problem && <p>Last problem: {c.problem}</p>}{c.failed > 0 && <div><Btn onClick={() => void run(() => api('/crm/retry', {}), 'They are in line again.')}>Try again</Btn></div>}</section>)}</>}
    {off && <Dialog title="Disconnect Zoho CRM?" onClose={() => setOff(false)} foot={<><Btn onClick={() => setOff(false)}>Keep it</Btn><Btn kind="danger" onClick={() => { setOff(false); void run(() => api('/crm', undefined, 'DELETE'), 'Zoho CRM is disconnected.') }}>Disconnect</Btn></>}><p>New calls will no longer reach Zoho. What is already there stays.</p></Dialog>}</Page>
}

export function ApiPage() {
  const { d, err, run } = useLinks(), [key, setKey] = useState<{ name: string; canWrite: boolean }>(), [hook, setHook] = useState<{ url: string; events: string[] }>(), [secret, setSecret] = useState<{ title: string; text: string; value: string }>(), [gone, setGone] = useState<{ text: string; path: string; done: string }>(), [bad, setBad] = useState('')
  const addKey = async () => { try { const r = await api<{ key: string }>('/admin/keys', key); setKey(undefined); await run(async () => {}, ''); setSecret({ title: 'API key', text: 'Copy it now. It is not shown again. Anyone who has it can read all calls and recordings of the company.', value: r.key }) } catch (e) { setBad((e as Error).message) } }
  const addHook = async () => { try { const r = await api<{ secret: string }>('/admin/webhooks', hook); setHook(undefined); await run(async () => {}, ''); setSecret({ title: 'Signing secret', text: 'The other program uses it to check that a message really came from here. Copy it now, it is not shown again.', value: r.secret }) } catch (e) { setBad((e as Error).message) } }
  return <Page title="API and webhooks" intro="For developers who connect other programs.">{<Err>{err}</Err>}{d && <>
    <section className="stack"><div className="row"><h2>API keys</h2><span className="push"><Btn icon={Plus} onClick={() => { setBad(''); setKey({ name: '', canWrite: false }) }}>New key</Btn></span></div><p className="dim">Address: {d.origin}/api/v1</p>
      <Table rows={d.keys} empty="No keys yet" cols={[{ key: 'n', label: 'Name', render: k => <><b>{k.name}</b><br /><small>{k.hint}</small></> }, { key: 'w', label: 'Can', render: k => k.canWrite ? 'Read and add contacts' : 'Read' }, { key: 'u', label: 'Last used', render: k => k.usedAt ? ago(Date.parse(k.usedAt)) : 'Never' }, { key: 'd', label: '', render: k => <Btn kind="quiet" aria-label={`Delete key ${k.name}`} onClick={() => setGone({ text: `Programs that use "${k.name}" stop working at once.`, path: '/admin/keys/' + k.id, done: 'Key deleted.' })}>Delete</Btn> }]} /></section>
    <section className="stack"><div className="row"><h2>Webhooks</h2><span className="push"><Btn icon={Plus} onClick={() => { setBad(''); setHook({ url: '', events: ['call.finished', 'call.updated'] }) }}>New webhook</Btn></span></div><p className="dim">We send a signed message to your address when something happens on a call. Failed messages are repeated for a day and a half.</p>
      {d.webhooks.length > 0 && <div className="panel">{d.webhooks.map(w => <div className="setrow" key={w.id} style={{ cursor: 'default' }}><span><b style={{ overflowWrap: 'anywhere' }}>{w.url}</b><small>{w.events.map(e => EVENTS.find(x => x[0] === e)?.[1]).join('. ')}{w.waiting ? `. ${w.waiting} waiting` : ''}{w.failed ? `. ${w.failed} failed` : ''}</small>{w.problem && <small style={{ color: 'var(--bad)' }}>{w.problem}</small>}</span>
        <span className="row nowrap">{w.active ? <Btn onClick={() => void run(() => api(`/admin/webhooks/${w.id}/test`, {}), 'Test message sent. Problems appear here.')}>Send test</Btn> : <Btn onClick={() => void run(() => api('/admin/webhooks/' + w.id, { active: true }, 'PATCH'), 'Webhook is on.')}>Switch on</Btn>}<Btn kind="quiet" aria-label={`Delete webhook ${w.url}`} onClick={() => setGone({ text: 'No more messages will be sent to this address.', path: '/admin/webhooks/' + w.id, done: 'Webhook deleted.' })}>Delete</Btn></span></div>)}</div>}</section></>}
    {key && <Dialog title="New API key" onClose={() => setKey(undefined)} foot={<Btn kind="primary" disabled={!key.name.trim()} onClick={() => void addKey()}>Create key</Btn>}><Field label="What is it for?"><input autoFocus maxLength={80} placeholder="Reports in Excel" value={key.name} onChange={e => setKey({ ...key, name: e.target.value })} /></Field><label className="row nowrap"><input type="checkbox" checked={key.canWrite} onChange={e => setKey({ ...key, canWrite: e.target.checked })} />May also add contacts</label><Err>{bad}</Err></Dialog>}
    {hook && <Dialog title="New webhook" onClose={() => setHook(undefined)} foot={<Btn kind="primary" disabled={!hook.url.trim() || !hook.events.length} onClick={() => void addHook()}>Add webhook</Btn>}><Field label="Address"><input autoFocus type="url" maxLength={500} placeholder="https://example.com/calls" value={hook.url} onChange={e => setHook({ ...hook, url: e.target.value.trim() })} /></Field><fieldset style={{ border: 0, margin: 0, padding: 0, display: 'grid', gap: 8 }}><legend>Send when</legend>{EVENTS.map(([k, l]) => <label className="row nowrap" key={k}><input type="checkbox" checked={hook.events.includes(k)} onChange={e => setHook({ ...hook, events: e.target.checked ? [...hook.events, k] : hook.events.filter(x => x !== k) })} />{l}</label>)}</fieldset><Err>{bad}</Err></Dialog>}
    {secret && <Secret {...secret} onClose={() => setSecret(undefined)} />}
    {gone && <Dialog title="Are you sure?" onClose={() => setGone(undefined)} foot={<><Btn onClick={() => setGone(undefined)}>Keep it</Btn><Btn kind="danger" onClick={() => { const g = gone; setGone(undefined); void run(() => api(g.path, undefined, 'DELETE'), g.done) }}>Delete</Btn></>}><p>{gone.text}</p></Dialog>}</Page>
}
