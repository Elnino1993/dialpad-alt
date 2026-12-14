import { useCallback, useEffect, useState } from 'react'
import { Copy, Plus } from 'lucide-react'
import { Btn, Dialog, Field, Page, Table, Toggle } from '../components/ui'
import { ago } from '../lib'
import { toast } from '../store'
import { api } from './api'
import { VoiceText } from './Sounds'

type Run = (f: () => Promise<unknown>, done?: string) => Promise<boolean>
export function RatingPage({ d, run }: { d: { company: { surveyOn: boolean; surveyText: string }; texts: { survey: string } }; run: Run }) {
  const c = d.company, [text, setText] = useState(c.surveyText), [err, setErr] = useState(''), save = (on: boolean, t: string, done: string) => run(() => api('/admin/survey', { on, text: t }, 'PATCH'), done)
  return <Page title="Rating after a call" intro="When your person ends an incoming call, the customer stays for one question and presses a key from 1 to 5.">
    <section className="panel"><Toggle label="Ask customers to rate the call" hint="Only after incoming calls longer than 20 seconds. Customers who hang up first are not asked." value={c.surveyOn} onChange={on => void save(on, c.surveyText, on ? 'Customers will be asked.' : 'Customers will not be asked.')} /></section>
    <section className="panel pad stack"><VoiceText label="Question" hint="Say that 5 is the best and 1 is the worst." placeholder={d.texts.survey} value={text} onChange={setText} onError={setErr} />{err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}<div><Btn kind="primary" disabled={text.trim() === c.surveyText} onClick={() => void save(c.surveyOn, text, 'Question saved.')}>Save question</Btn></div></section>
    <p className="dim">The rating is shown on the call, in Call history and in Analytics. In Automatic tasks, a rating of 1 or 2 can create a task.</p></Page>
}
interface Board { id: string; name: string; deptId: string | null; seenAt: string | null }
export function ScreensPage({ d }: { d: { departments: { id: string; name: string }[] } }) {
  const [list, setList] = useState<Board[]>(), [err, setErr] = useState(''), [add, setAdd] = useState<{ name: string; deptId: string | null }>(), [url, setUrl] = useState(''), load = useCallback(() => api<Board[]>('/admin/boards').then(x => { setList(x); setErr('') }).catch(e => setErr(e.message)), [])
  useEffect(() => { void load() }, [load])
  const save = async () => { try { const { key } = await api<{ key: string }>('/admin/boards', add); setUrl(`${new URL('tv.html', location.href)}#${key}`); setAdd(undefined); await load() } catch (e) { toast((e as Error).message) } }
  return <Page title="Wall screens" intro="Who is free, who is waiting, and how the day goes, in large figures for a TV on the wall." actions={<Btn kind="primary" icon={Plus} onClick={() => setAdd({ name: '', deptId: null })}>Add screen</Btn>}>{err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}
    {list && <Table rows={list} empty="No screens yet" cols={[{ key: 'name', label: 'Screen', render: x => <b>{x.name}</b> }, { key: 'd', label: 'Shows', render: x => x.deptId ? d.departments.find(y => y.id === x.deptId)?.name ?? '' : 'Whole company' }, { key: 's', label: 'Last opened', render: x => x.seenAt ? Date.now() - Date.parse(x.seenAt) < 60_000 ? 'Open now' : `${ago(Date.parse(x.seenAt))} ago` : <span className="dim">Never</span> }, { key: 'a', label: '', render: x => <Btn kind="quiet" aria-label={`Delete ${x.name}`} onClick={() => void api('/admin/boards/' + x.id, undefined, 'DELETE').then(() => { toast('The link no longer works.'); return load() }).catch(e => toast(e.message))}>Delete</Btn> }]} />}
    <p className="dim">A screen shows first names of your team and figures. It never shows customers or their numbers.</p>
    {add && <Dialog title="Add screen" onClose={() => setAdd(undefined)} foot={<Btn kind="primary" disabled={!add.name.trim()} onClick={() => void save()}>Add and get link</Btn>}><Field label="Name"><input autoFocus maxLength={80} placeholder="Sales room" value={add.name} onChange={e => setAdd({ ...add, name: e.target.value })} /></Field><Field label="Shows"><select value={add.deptId ?? ''} onChange={e => setAdd({ ...add, deptId: e.target.value || null })}><option value="">Whole company</option>{d.departments.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field></Dialog>}
    {url && <Dialog title="Open this link on the TV" onClose={() => setUrl('')} foot={<><Btn icon={Copy} onClick={() => void navigator.clipboard.writeText(url).then(() => toast('Link copied.')).catch(() => toast('Copying is blocked. Select the link and copy it by hand.'))}>Copy link</Btn><Btn kind="primary" onClick={() => setUrl('')}>Done</Btn></>}><input readOnly aria-label="Link" value={url} onFocus={e => e.target.select()} /><p className="dim">It is shown only once and works without signing in until you delete the screen. Press F11 on the TV for the whole screen.</p></Dialog>}</Page>
}
