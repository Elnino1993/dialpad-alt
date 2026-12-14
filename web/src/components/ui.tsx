import { useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, Pause, Play, Search, X, type LucideIcon } from 'lucide-react'
import { fmtDur, initials } from '../lib'

export function Btn({ kind = 'plain', icon: I, children, className = '', ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: 'primary' | 'plain' | 'quiet' | 'danger' | 'call'; icon?: LucideIcon }) {
  return <button type="button" {...p} className={`btn ${kind} ${className}`}>{I && <I size={16} aria-hidden />}{children}</button>
}
export function IconBtn({ label, icon: I, on, className = '', ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; icon: LucideIcon; on?: boolean }) {
  return <button type="button" {...p} aria-label={label} title={label} aria-pressed={on} className={`iconbtn ${on ? 'on' : ''} ${className}`}><I size={17} aria-hidden /></button>
}
export type Tone = 'mute' | 'good' | 'bad' | 'warn' | 'info'
export const Tag = ({ tone = 'mute', children }: { tone?: Tone; children: ReactNode }) => <span className={`tag ${tone}`}>{children}</span>
export const Avatar = ({ name, presence, size = 34 }: { name: string; presence?: string; size?: number }) => <span className="avatar" style={{ width: size, height: size, fontSize: size * .36 }} aria-hidden>{initials(name)}{presence && <i className={`dot ${presence}`} />}</span>
export const PRESENCE: Record<string, string> = { available: 'Available', 'on-call': 'On a call', 'wrap-up': 'Wrapping up', break: 'On break', offline: 'Off shift' }
export const Toggle = ({ label, hint, value, onChange, disabled }: { label: string; hint?: string; value: boolean; onChange: (v: boolean) => void; disabled?: boolean }) =>
  <label className="setrow"><span><b>{label}</b>{hint && <small>{hint}</small>}</span><input className="switch" type="checkbox" role="switch" checked={value} disabled={disabled} onChange={e => onChange(e.target.checked)} /></label>
export const Field = ({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) => <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>
export const SearchBox = ({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) => <label className="search"><Search size={16} aria-hidden /><input type="search" aria-label={placeholder} placeholder={placeholder} value={value} onChange={e => onChange(e.target.value)} /></label>
export function Seg<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void }) {
  return <div className="seg" role="group" aria-label={label}>{options.map(([v, t]) => <button type="button" key={v} aria-pressed={v === value} onClick={() => onChange(v)}>{t}</button>)}</div>
}
export const Empty = ({ title, children }: { title: string; children?: ReactNode }) => <div className="empty"><b>{title}</b>{children && <div>{children}</div>}</div>
export const Page = ({ title, intro, actions, children, wide }: { title: string; intro?: string; actions?: ReactNode; children: ReactNode; wide?: boolean }) => <div className={`page ${wide ? 'wide' : ''}`}><header className="pagehead"><div><h1>{title}</h1>{intro && <p>{intro}</p>}</div>{actions && <div className="actions">{actions}</div>}</header>{children}</div>

export function Dialog({ title, onClose, children, side, foot }: { title: string; onClose: () => void; children: ReactNode; side?: boolean; foot?: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { const d = ref.current; d?.showModal(); return () => d?.close() }, [])
  return <dialog ref={ref} className={side ? 'drawer' : 'modal'} aria-label={title} onCancel={e => { e.preventDefault(); onClose() }} onMouseDown={e => { if (e.target === ref.current) onClose() }}>
    <div className="dlg"><header><h2>{title}</h2><IconBtn label="Close" icon={X} onClick={onClose} /></header><div className="dlgbody">{children}</div>{foot && <footer>{foot}</footer>}</div></dialog>
}
export interface Col<T> { key: string; label: string; render?: (r: T) => ReactNode; sort?: (r: T) => string | number; num?: boolean }
export function Table<T extends { id: string }>({ cols, rows, onRow, empty = 'Nothing matches these filters', page = 25 }: { cols: Col<T>[]; rows: T[]; onRow?: (r: T) => void; empty?: string; page?: number }) {
  const [sort, setSort] = useState<[string, 1 | -1] | null>(null), [shown, setShown] = useState(page)
  const by = sort && cols.find(c => c.key === sort[0])?.sort
  const sorted = by ? [...rows].sort((a, b) => { const x = by(a), y = by(b); return (x < y ? -1 : x > y ? 1 : 0) * sort[1] }) : rows
  const cell = (c: Col<T>, r: T) => c.render ? c.render(r) : String((r as Record<string, unknown>)[c.key] ?? '')
  if (!rows.length) return <div className="panel"><Empty title={empty} /></div>
  return <div className="tablewrap"><table><thead><tr>{cols.map(c => { const on = sort?.[0] === c.key; return <th key={c.key} className={c.num ? 'num' : ''} aria-sort={on ? (sort[1] === 1 ? 'ascending' : 'descending') : undefined}>{c.sort ? <button type="button" onClick={() => setSort([c.key, on && sort[1] === 1 ? -1 : 1])}>{c.label}{on && (sort[1] === 1 ? <ArrowUp size={13} aria-hidden /> : <ArrowDown size={13} aria-hidden />)}</button> : c.label || <span className="sr">Actions</span>}</th> })}</tr></thead>
    <tbody>{sorted.slice(0, shown).map(r => <tr key={r.id} className={onRow ? 'click' : ''} onClick={e => { if (onRow && !(e.target as HTMLElement).closest('button,a,input,select')) onRow(r) }}>{cols.map((c, i) => <td key={c.key} className={c.num ? 'num' : ''}>{i === 0 && onRow ? <button type="button" className="rowlink" onClick={() => onRow(r)}>{cell(c, r)}</button> : cell(c, r)}</td>)}</tr>)}</tbody></table>
    {shown < rows.length && <div className="more"><Btn kind="quiet" onClick={() => setShown(shown + page)}>Show {Math.min(page, rows.length - shown)} more</Btn><span>{shown} of {rows.length}</span></div>}</div>
}
export function Player({ secs }: { secs: number }) {
  const [at, setAt] = useState(0), [on, setOn] = useState(false), [rate, setRate] = useState(1)
  useEffect(() => { if (!on) return; const t = setInterval(() => setAt(a => Math.min(secs, a + .25 * rate)), 250); return () => clearInterval(t) }, [on, rate, secs])
  useEffect(() => { if (on && at >= secs) { setOn(false); setAt(0) } }, [at, on, secs])
  return <div className="player"><IconBtn label={on ? 'Pause recording' : 'Play recording'} icon={on ? Pause : Play} onClick={() => setOn(!on)} /><input type="range" aria-label="Position in recording" min={0} max={Math.floor(secs)} step={1} value={Math.floor(at)} onChange={e => setAt(+e.target.value)} /><span className="tnum">{fmtDur(at)} / {fmtDur(secs)}</span><button type="button" className="rate" aria-label={`Playback speed ${rate}x`} onClick={() => setRate(rate === 2 ? 1 : rate + .5)}>{rate}×</button><small>Demo recording, no sound</small></div>
}
export function useTick(ms = 1000) { const [, f] = useState(0); useEffect(() => { const t = setInterval(() => f(x => x + 1), ms); return () => clearInterval(t) }, [ms]) }
