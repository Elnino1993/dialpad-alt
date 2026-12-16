import { useCallback, useEffect, useState } from 'react'
import { Btn, Page, Table, Tag } from '../components/ui'
import { dayTime } from '../lib'
import { toast } from '../store'
import { api } from './api'

interface Archive { id: string; status: string; at: string; until: string | null; size: number | null }
const STATUS: Record<string, [string, 'good' | 'info' | 'bad' | 'mute']> = { working: ['Being made', 'info'], ready: ['Mailed', 'good'], failed: ['Failed', 'bad'], expired: ['Expired', 'mute'] }
const ErrorText = ({ children }: { children: string }) => children ? <p role="alert" style={{ color: 'var(--bad)' }}>{children}</p> : null

/** The owner takes the company's data away: one archive by mail, links valid 7 days. */
export function ExportPage() {
  const [d, setD] = useState<{ mayExport: boolean; exports: Archive[] }>(), [err, setErr] = useState(''), [busy, setBusy] = useState(false)
  const load = useCallback(() => api<NonNullable<typeof d>>('/admin/export').then(setD).catch(e => setErr(e.message)), []); useEffect(() => { void load() }, [load])
  useEffect(() => { if (!d?.exports.some(x => x.status === 'working')) return; const t = setInterval(() => void load(), 5000); return () => clearInterval(t) }, [d, load])
  const go = async () => { setErr(''); setBusy(true); try { await api('/admin/export', {}); toast('The archive is being made. We will mail you a link.'); await load() } catch (e) { setErr((e as Error).message) } finally { setBusy(false) } }
  return <Page title="Download your data" intro="Contacts, calls, tasks, notes, number moves, 911 addresses and text messaging registration as CSV files in one .zip archive, and a list of recordings with a link to each. We mail the owner a download link. It and the recording links work for 7 days.">
    {d && <section className="panel"><span className="setrow"><span><b>Make an archive</b><small>{d.mayExport ? 'It takes a few minutes for a large company. Anyone with the link can download it, so do not forward the mail.' : 'Only the owner of the company can download its data.'}</small></span>{d.mayExport && <Btn kind="primary" disabled={busy || d.exports.some(x => x.status === 'working')} onClick={() => void go()}>Make archive</Btn>}</span></section>}
    {d && d.exports.length > 0 && <section className="stack"><h2>Earlier archives</h2><Table rows={d.exports} cols={[{ key: 'at', label: 'Made', render: x => dayTime(Date.parse(x.at)) }, { key: 's', label: 'Status', render: x => <Tag tone={STATUS[x.status]?.[1] ?? 'mute'}>{STATUS[x.status]?.[0] ?? x.status}</Tag> }, { key: 'until', label: 'Link works until', render: x => x.status === 'ready' && x.until ? dayTime(Date.parse(x.until)) : '' }, { key: 'size', label: 'Size', num: true, render: x => x.size ? `${Math.max(1, Math.round(x.size / 1024)).toLocaleString('en-US')} KB` : '' }]} /></section>}
    <ErrorText>{err}</ErrorText></Page>
}
