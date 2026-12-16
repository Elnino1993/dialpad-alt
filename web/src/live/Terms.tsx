import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Plus } from 'lucide-react'
import { Btn, Dialog, Field, Page, Table } from '../components/ui'
import { dayTime } from '../lib'
import { toast, useStore } from '../store'
import { api } from './api'
import { KIND, ReadText } from './ReadText'
interface Doc { kind: string; version: number; title: string; body: string; accepted: { version: number; at: string; by: string | null; current: boolean } | null }
const Err = ({ children }: { children: string }) => children ? <p role="alert" style={{ color: 'var(--bad)' }}>{children}</p> : null

/** Shown to the company owner on every screen until the current terms, data processing agreement and recording notice are accepted. */
export function TermsBanner() {
  const [needed, setNeeded] = useState(false), changed = useStore(s => s.reloads)
  useEffect(() => { void api<{ needed: boolean }>('/admin/terms/status').then(x => setNeeded(x.needed)).catch(() => {}) }, [changed])
  return needed ? <div className="banner" role="status" style={{ borderRadius: 0 }}><span>There are terms to read and accept.</span><Link className="btn plain" to="/admin/terms">Open terms</Link></div> : null
}

export function TermsPage() {
  const [d, setD] = useState<{ documents: Doc[]; mayAccept: boolean }>(), [err, setErr] = useState('')
  const load = useCallback(() => api<{ documents: Doc[]; mayAccept: boolean }>('/admin/terms').then(x => { setD(x); setErr('') }).catch(e => setErr(e.message)), [])
  useEffect(() => { void load() }, [load])
  const accept = async (x: Doc) => { try { await api('/admin/terms/accept', { kind: x.kind, version: x.version }); toast('Accepted.'); await load() } catch (e) { toast((e as Error).message) } }
  return <Page wide title="Terms" intro="The texts that apply to your company. The owner of the company accepts each one, and again when a new version is published.">{err && <Err>{err}</Err>}
    {d && !d.documents.length && <p>No texts have been published yet.</p>}
    {d?.documents.map(x => <section className="panel pad stack" key={x.kind}><h2>{KIND[x.kind] ?? x.kind} <small>version {x.version}</small></h2><h3>{x.title}</h3><div style={{ whiteSpace: 'pre-wrap', maxHeight: 320, overflow: 'auto' }}>{x.body}</div>
      {x.accepted?.current ? <small>Accepted by {x.accepted.by ?? 'a former owner'} on {dayTime(Date.parse(x.accepted.at))}.</small>
        : <>{x.accepted && <small>You accepted version {x.accepted.version}. This version is new.</small>}{d.mayAccept ? <div><Btn kind="primary" onClick={() => void accept(x)}>I have read this and accept</Btn></div> : <small>Not accepted yet. Only the owner of the company can accept it.</small>}</>}</section>)}
  </Page>
}

interface Published { id: string; kind: string; version: number; title: string; publishedAt: string; by: string | null }
/** For staff of the service: every published version. Owners publish a new one; a published version never changes. */
export function Documents({ seg }: { seg: ReactNode }) {
  const owner = useStore(s => s.rights.operatorRole) === 'owner'
  const [l, setL] = useState<Published[]>(), [err, setErr] = useState(''), [read, setRead] = useState<Published>(), [add, setAdd] = useState<{ kind: string; title: string; text: string }>(), [bad, setBad] = useState(''), [busy, setBusy] = useState(false)
  const load = useCallback(() => api<Published[]>('/owner/documents').then(x => { setL(x); setErr('') }).catch(e => setErr(e.message)), []); useEffect(() => { void load() }, [load])
  const publish = async () => { if (!add) return; setBusy(true); setBad(''); try { const r = await api<{ version: number }>('/owner/documents', { kind: add.kind, title: add.title.trim(), text: add.text }); setAdd(undefined); toast(`Version ${r.version} is published.`); await load() } catch (e) { setBad((e as Error).message) } finally { setBusy(false) } }
  return <Page wide title="Documents" intro="The texts company owners accept: terms of use, data processing agreement, call recording notice. A company is asked for a kind only once a version of it is published." actions={<>{seg}{owner && <Btn kind="primary" icon={Plus} onClick={() => { setBad(''); setAdd({ kind: 'terms', title: '', text: '' }) }}>Publish a version</Btn>}</>}>
    <Err>{err}</Err>{l && <Table rows={l} empty="Nothing published yet" onRow={setRead} cols={[{ key: 'k', label: 'Kind', sort: x => x.kind, render: x => KIND[x.kind] ?? x.kind }, { key: 'v', label: 'Version', sort: x => x.version, render: x => x.version }, { key: 't', label: 'Title', render: x => x.title }, { key: 'p', label: 'Published', render: x => dayTime(Date.parse(x.publishedAt)) }, { key: 'b', label: 'By', render: x => x.by ?? 'Removed' }]} />}
    {read && <ReadText kind={read.kind} version={read.version} onClose={() => setRead(undefined)} />}
    {add && <Dialog title="Publish a version" onClose={() => setAdd(undefined)} foot={<Btn kind="primary" disabled={busy || !add.title.trim() || !add.text.trim()} onClick={() => void publish()}>Publish</Btn>}>
      <Err>{bad}</Err><p>A published version can never be edited. To change a text, publish a new version. Every company owner is asked to accept it.</p>
      <Field label="Kind"><select value={add.kind} onChange={e => setAdd({ ...add, kind: e.target.value })}>{Object.entries(KIND).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
      <Field label="Title"><input maxLength={120} value={add.title} onChange={e => setAdd({ ...add, title: e.target.value })} /></Field>
      <Field label="Text" hint="Plain text. Blank lines make paragraphs."><textarea rows={14} maxLength={200000} value={add.text} onChange={e => setAdd({ ...add, text: e.target.value })} /></Field></Dialog>}
  </Page>
}

export interface TermsRow { kind: string; current: number; accepted: number | null; at: string | null; by: string | null; ip: string | null }
/** Per company, in the operator's detail view: which version of each text the owner accepted. */
export const TermsStatus = ({ rows }: { rows: TermsRow[] }) => rows.length ? <section className="stack"><h3>Terms</h3>{rows.map(r => <small key={r.kind}>{KIND[r.kind]}: {r.accepted === null ? 'not accepted.' : `version ${r.accepted} accepted by ${r.by ?? 'a former owner'} on ${dayTime(Date.parse(r.at!))}${r.ip ? ' from ' + r.ip : ''}${r.accepted === r.current ? '.' : `. Version ${r.current} is in force and not accepted.`}`}</small>)}</section> : null
