import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, Play, Plus, Square } from 'lucide-react'
import { Btn, Dialog, Field, IconBtn } from '../components/ui'
import { fmtPhone } from '../lib'
import { ApiError } from './api'
import { VoiceText } from './Sounds'
import { OfficeSelect, type Office } from './Tasks'

export type Week = ([string, string] | null)[]
export interface Dept { id: string; name: string; ringSecs: number; memberIds: string[]; hours: Week | null; closedTo: string | null; greeting: string; closedText: string; menuText: string; menu: { key: string; deptId: string | null; skill?: string }[]; open: boolean; extension: string; skillWait: number | null; ringMode: 'all' | 'idle' | 'order' | 'turn'; waitSecs: number; waitText: string; callBack: boolean; areas: { codes: string[]; deptId: string }[]; officeId: string | null }
export const emptyDept = (): Dept => ({ id: '', name: '', ringSecs: 25, memberIds: [], hours: null, closedTo: null, greeting: '', closedText: '', menuText: '', menu: [], open: true, ringMode: 'all', waitSecs: 300, waitText: '', callBack: true, areas: [], officeId: null, extension: '', skillWait: 30 })
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'], KEYS = '1234567890'.split('')
export const WORKWEEK: Week = [...Array.from({ length: 5 }, () => ['09:00', '18:00'] as [string, string]), null, null]

const t12 = (t: string) => { const [h, m] = t.split(':').map(Number); return `${h % 12 || 12}${m ? ':' + String(m).padStart(2, '0') : ''} ${h < 12 ? 'AM' : 'PM'}` }
/** "Mon–Fri 9 AM–6 PM, Sat 10 AM–2 PM" */
export function hoursText(w: Week | null): string {
  if (!w) return 'Always open'
  const out: string[] = []
  for (let i = 0; i < 7; i++) { const d = w[i]; if (!d) continue; let j = i; while (j < 6 && w[j + 1]?.join() === d.join()) j++; out.push(`${DAYS[i].slice(0, 3)}${j > i ? '–' + DAYS[j].slice(0, 3) : ''} ${t12(d[0])}–${t12(d[1])}`); i = j }
  return out.join(', ') || 'Always closed'
}
/** Speaks the text exactly as a caller will hear it. */
export function Listen({ text, onError }: { text: string; onError: (m: string) => void }) {
  const audio = useRef<HTMLAudioElement>(null), [state, setState] = useState<'idle' | 'loading' | 'playing'>('idle'), stop = () => { audio.current?.pause(); setState('idle') }
  useEffect(() => () => audio.current?.pause(), [])
  const play = async () => {
    setState('loading'); onError('')
    try {
      const r = await fetch('/api/me/voice', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) })
      if (!r.ok) throw new ApiError('voice', 'This text could not be spoken. Try again.')
      const url = URL.createObjectURL(await r.blob()), a = audio.current = new Audio(url); a.onended = () => { setState('idle'); URL.revokeObjectURL(url) }; await a.play(); setState('playing')
    } catch (e) { setState('idle'); onError((e as Error).message) }
  }
  return state === 'playing' ? <Btn icon={Square} onClick={stop}>Stop</Btn> : <Btn icon={Play} disabled={!text.trim() || state === 'loading'} onClick={() => void play()}>Listen</Btn>
}
export function WeekHours({ value, tz, onChange }: { value: Week; tz: string; onChange: (w: Week) => void }) {
  const setDay = (i: number, v: [string, string] | null) => onChange(value.map((x, j) => j === i ? v : x))
  return <><div className="stack" style={{ gap: 8 }}>{DAYS.map((day, i) => { const h = value[i]; return <div className="row nowrap" key={day} style={{ minHeight: 36 }}><label className="row nowrap" style={{ width: 124 }}><input type="checkbox" checked={!!h} onChange={e => setDay(i, e.target.checked ? value.find(x => x) ?? ['09:00', '18:00'] : null)} />{day}</label>{h ? <><input type="time" required aria-label={`${day}, opens`} value={h[0]} onChange={e => e.target.value && setDay(i, [e.target.value, h[1]])} /><span>to</span><input type="time" required aria-label={`${day}, closes`} value={h[1]} onChange={e => e.target.value && setDay(i, [h[0], e.target.value])} /></> : <span className="dim">Closed</span>}</div> })}</div><small>{tz.split('/')[1].replace('_', ' ')} time. Holidays are closed as well.</small></>
}
const SKILL_WAITS: [string, string][] = [['0', 'Anyone at once, the right people first'], ['30', 'Only the right people for 30 seconds, then anyone'], ['60', 'Only the right people for 1 minute, then anyone'], ['180', 'Only the right people for 3 minutes, then anyone'], ['', 'Only the right people, otherwise voicemail']]
const WAITS: [number, string][] = [[0, 'Do not wait, go to voicemail'], [60, 'Up to 1 minute'], [120, 'Up to 2 minutes'], [300, 'Up to 5 minutes'], [600, 'Up to 10 minutes'], [1200, 'Up to 20 minutes']]
const Step = ({ title, children }: { title: string; children: ReactNode }) => <section className="stack" style={{ borderTop: '1px solid var(--line)', paddingTop: 16 }}><h3>{title}</h3>{children}</section>

export function DeptEditor({ start, departments, people, numbers, texts, offices, skills, tz: companyTz, onSave, onDelete, onClose }: { start: Dept; departments: Dept[]; people: { id: string; name: string }[]; numbers: string[]; texts: { greeting: string; closed: string; wait: string }; tz: string; offices: Office[]; skills: string[]; onSave: (d: Dept) => Promise<void>; onDelete: (d: Dept) => Promise<void>; onClose: () => void }) {
  const [d, setD] = useState(start), [err, setErr] = useState(''), [busy, setBusy] = useState(false), set = (p: Partial<Dept>) => setD(x => ({ ...x, ...p })), others = departments.filter(x => x.id !== d.id), tz = offices.find(o => o.id === d.officeId)?.tz ?? companyTz, week = d.hours ?? WORKWEEK
  const [menuOn, setMenuOn] = useState(start.menu.length > 0), [areas, setAreas] = useState(start.areas.map(a => ({ text: a.codes.join(', '), deptId: a.deptId })))
  const dest = (id: string | null) => <>{!id || others.some(o => o.id === id) ? null : <option value={id}>{departments.find(x => x.id === id)?.name ?? 'This department'}</option>}</>
  const act = async (f: () => Promise<void>) => { setBusy(true); setErr(''); try { await f() } catch (e) { setErr((e as Error).message); setBusy(false) } }
  const save = () => act(async () => {
    if (!d.name.trim()) throw new Error('Enter a name.')
    if (d.hours?.some(h => h && h[0] >= h[1])) throw new Error('Closing time must be later than opening time.')
    if (d.hours?.every(h => !h)) throw new Error('Open at least one day, or choose "Always open".')
    if (d.greeting.trim() && !d.greeting.startsWith('sound:') && !/record/i.test(d.greeting)) throw new Error('Keep the recording notice in the greeting. Several states require it.')
    if (menuOn && !d.menuText.trim()) throw new Error('Write what the menu says.')
    if (menuOn && !d.menu.length) throw new Error('Add at least one key, or switch the menu off.')
    const rules = areas.map(a => ({ codes: [...new Set(a.text.split(/[\s,;]+/).filter(Boolean))], deptId: a.deptId })).filter(a => a.codes.length)
    const wrong = rules.flatMap(a => a.codes).find(c => !/^[2-9]\d\d$/.test(c)); if (wrong) throw new Error(`${wrong} is not a US area code.`)
    await onSave({ ...d, name: d.name.trim(), menu: menuOn ? d.menu : [], areas: rules })
  })
  const ringing = d.memberIds.map(id => people.find(p => p.id === id)).filter(p => !!p), move = (i: number, by: number) => { const x = ringing.map(p => p.id); [x[i], x[i + by]] = [x[i + by], x[i]]; set({ memberIds: x }) }
  const setKey = (i: number, p: Partial<Dept['menu'][number]>) => set({ menu: d.menu.map((m, j) => j === i ? { ...m, ...p } : m) })
  return <Dialog side title={start.id ? start.name : 'Add department'} onClose={onClose} foot={<>{start.id && <Btn kind="quiet" disabled={busy} onClick={() => void act(() => onDelete(start))}>Delete</Btn>}<Btn kind="primary" disabled={busy} onClick={() => void save()}>Save</Btn></>}>
    <Field label="Name"><input autoFocus={!start.id} maxLength={80} value={d.name} onChange={e => set({ name: e.target.value })} /></Field><OfficeSelect offices={offices} value={d.officeId} onChange={officeId => set({ officeId })} /><Field label="Extension" hint="Optional, 3 to 5 digits. Callers can dial it during the greeting."><input inputMode="numeric" maxLength={5} style={{ width: 120 }} value={d.extension} onChange={e => set({ extension: e.target.value.replace(/\D/g, '') })} /></Field>{start.id && <p className="dim">{numbers.length ? `Customers call ${numbers.map(fmtPhone).join(', ')}.` : 'No number leads here directly.'} This is the path of their call.</p>}
    {others.length > 0 && <Step title="Before everything: area codes"><small>Customers from these area codes go straight to another department.</small>{areas.map((a, i) => <div className="row nowrap" key={i}><input style={{ flex: 1 }} aria-label={`Area codes ${i + 1}`} placeholder="305, 786" value={a.text} onChange={e => setAreas(areas.map((x, j) => j === i ? { ...x, text: e.target.value } : x))} /><span>to</span><select style={{ flex: 1 }} aria-label={`Department for area codes ${i + 1}`} value={a.deptId} onChange={e => setAreas(areas.map((x, j) => j === i ? { ...x, deptId: e.target.value } : x))}>{others.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select><Btn kind="quiet" aria-label={`Remove area codes ${i + 1}`} onClick={() => setAreas(areas.filter((_, j) => j !== i))}>Remove</Btn></div>)}<div><Btn icon={Plus} onClick={() => setAreas([...areas, { text: '', deptId: others[0].id }])}>Add area codes</Btn></div></Step>}
    <Step title="1. Is it open?"><div className="seg" role="group" aria-label="Opening hours"><button type="button" aria-pressed={!d.hours} onClick={() => set({ hours: null })}>Always open</button><button type="button" aria-pressed={!!d.hours} onClick={() => set({ hours: week })}>On a schedule</button></div>
      {d.hours && <WeekHours value={d.hours} tz={tz} onChange={hours => set({ hours })} />}
      <Field label="When closed, send the call to"><select value={d.closedTo ?? ''} onChange={e => set({ closedTo: e.target.value || null })}><option value="">Voicemail</option>{others.map(x => <option key={x.id} value={x.id}>{x.name}, if it is open</option>)}</select></Field>
      <VoiceText label="Closed message" placeholder={texts.closed} value={d.closedText} onChange={closedText => set({ closedText })} onError={setErr} /></Step>
    <Step title="2. Greeting"><VoiceText greeting label="What the customer hears first" hint="Must say that the call may be recorded." placeholder={texts.greeting} value={d.greeting} onChange={greeting => set({ greeting })} onError={setErr} /></Step>
    <Step title="3. Keypad menu"><label className="row nowrap"><input type="checkbox" checked={menuOn} onChange={e => { setMenuOn(e.target.checked); if (e.target.checked && !d.menu.length) set({ menu: [{ key: '1', deptId: others[0]?.id ?? null }] }) }} />Offer a menu after the greeting</label>
      {menuOn && <><VoiceText label="Menu text" hint="Example: For an existing move, press 1. To leave a message, press 2. Or stay on the line." value={d.menuText} onChange={menuText => set({ menuText })} onError={setErr} />
        {d.menu.map((m, i) => <div className="row nowrap" key={i}><span>Press</span><select aria-label={`Key ${i + 1}`} value={m.key} onChange={e => setKey(i, { key: e.target.value })}>{KEYS.filter(k => k === m.key || !d.menu.some(x => x.key === k)).map(k => <option key={k}>{k}</option>)}</select><span>for</span><select style={{ flex: 1 }} aria-label={`Destination ${i + 1}`} value={m.deptId ?? ''} onChange={e => setKey(i, { deptId: e.target.value || null })}><option value="">Voicemail</option>{start.id ? <option value={start.id}>This department</option> : dest(m.deptId)}{others.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select>{(skills.length > 0 || m.skill) && m.deptId && <select aria-label={`Skill for key ${m.key}`} value={m.skill ?? ''} onChange={e => setKey(i, { skill: e.target.value || undefined })}><option value="">Anyone</option>{m.skill && !skills.some(s => s.toLowerCase() === m.skill!.toLowerCase()) && <option value={m.skill}>{m.skill}, nobody has it</option>}{skills.map(s => <option key={s} value={s}>{s}</option>)}</select>}<Btn kind="quiet" aria-label={`Remove key ${m.key}`} onClick={() => set({ menu: d.menu.filter((_, j) => j !== i) })}>Remove</Btn></div>)}
        {d.menu.length < 10 && <div><Btn icon={Plus} onClick={() => set({ menu: [...d.menu, { key: KEYS.find(k => !d.menu.some(x => x.key === k))!, deptId: null }] })}>Add key</Btn></div>}<small>The menu plays twice. Whoever presses nothing reaches this department. Callers who know an extension can dial it here too.</small></>}</Step>
    <Step title="4. People ring"><Field label="Who rings first"><select value={d.ringMode} onChange={e => set({ ringMode: e.target.value as Dept['ringMode'] })}><option value="all">Everyone at once</option><option value="idle">One at a time, whoever has been free longest</option><option value="turn">One at a time, in turn</option><option value="order">One at a time, always in the same order</option></select></Field><Field label={d.ringMode === 'all' ? `Ring for ${d.ringSecs} seconds` : `Ring each person for ${d.ringSecs} seconds`}><input type="range" min={10} max={60} step={5} value={d.ringSecs} onChange={e => set({ ringSecs: +e.target.value })} /></Field><fieldset style={{ border: 0, padding: 0, margin: 0, display: 'grid', gap: 8 }}><legend className="sr">People</legend>{people.map(p => <label className="row nowrap" key={p.id}><input type="checkbox" checked={d.memberIds.includes(p.id)} onChange={e => set({ memberIds: e.target.checked ? [...d.memberIds, p.id] : d.memberIds.filter(x => x !== p.id) })} />{p.name}</label>)}</fieldset>
      {['order', 'turn'].includes(d.ringMode) && ringing.length > 1 && <div className="stack" style={{ gap: 4 }}><h4>Order</h4>{ringing.map((p, i) => <div className="row nowrap" key={p.id}><span className="tnum" style={{ width: 20 }}>{i + 1}</span><span>{p.name}</span><span className="push row nowrap"><IconBtn label={`Move ${p.name} up`} icon={ArrowUp} disabled={!i} onClick={() => move(i, -1)} /><IconBtn label={`Move ${p.name} down`} icon={ArrowDown} disabled={i === ringing.length - 1} onClick={() => move(i, 1)} /></span></div>)}</div>}{skills.length > 0 && <Field label="When a caller needs a skill" hint="A menu key or a phone number can ask for a skill, such as Spanish. People get their skills in People and roles."><select value={d.skillWait ?? ''} onChange={e => set({ skillWait: e.target.value === '' ? null : +e.target.value })}>{!SKILL_WAITS.some(w => w[0] === String(d.skillWait ?? '')) && <option value={d.skillWait!}>Only the right people for {d.skillWait} seconds, then anyone</option>}{SKILL_WAITS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>}</Step>
    <Step title="5. While everyone is busy"><Field label="Let the customer wait in line"><select value={d.waitSecs} onChange={e => set({ waitSecs: +e.target.value })}>{!WAITS.some(w => w[0] === d.waitSecs) && <option value={d.waitSecs}>Up to {Math.round(d.waitSecs / 60)} minutes</option>}{WAITS.map(([n, l]) => <option key={n} value={n}>{l}</option>)}</select></Field>
      {d.waitSecs > 0 && <><label className="row nowrap"><input type="checkbox" checked={d.callBack} onChange={e => set({ callBack: e.target.checked })} />Offer a call back: press 2, hang up, keep the place in line</label><VoiceText label="What they hear, about once a minute" hint="Then their place in line and music. Pressing 1 always leaves a message, so mention it." placeholder={texts.wait} value={d.waitText} onChange={waitText => set({ waitText })} onError={setErr} /></>}</Step>
    <Step title="6. If nobody answers"><p>Voicemail, and the customer appears in Callbacks.</p></Step>{err && <p role="alert" style={{ color: 'var(--bad)', position: 'sticky', bottom: 0, background: 'var(--surface)', padding: '8px 0' }}>{err}</p>}</Dialog>
}
