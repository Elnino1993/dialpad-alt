import { useState, type ReactNode } from 'react'
import { Plus } from 'lucide-react'
import { toast, useSetting } from '../store'
import { Btn, Dialog, Field, SearchBox, Table, Toggle, type Col } from './ui'

export type Setting =
  | { t: 'toggle'; k: string; label: string; hint?: string; def: boolean; locked?: boolean }
  | { t: 'select'; k: string; label: string; hint?: string; def: string; opts: string[] }
  | { t: 'text' | 'area' | 'time'; k: string; label: string; hint?: string; def: string }
  | { t: 'number'; k: string; label: string; hint?: string; def: number; min: number; max: number; unit?: string }

function Row({ s }: { s: Setting }) {
  const [v, set] = useSetting<string | number | boolean>(s.k, s.def)
  if (s.t === 'toggle') return <Toggle label={s.label} hint={s.hint} value={!!v} disabled={s.locked} onChange={set} />
  const input = s.t === 'select' ? <select value={String(v)} onChange={e => set(e.target.value)}>{s.opts.map(o => <option key={o}>{o}</option>)}</select>
    : s.t === 'area' ? <textarea value={String(v)} onChange={e => set(e.target.value)} />
      : s.t === 'number' ? <input type="number" min={s.min} max={s.max} value={String(v)} onChange={e => set(e.target.value)} onBlur={e => { const n = Number(e.target.value); set(e.target.value === '' || !Number.isFinite(n) ? s.def : Math.min(s.max, Math.max(s.min, n))) }} />
        : <input type={s.t} value={String(v)} onChange={e => set(e.target.value)} />
  return <label className="setrow"><span><b>{s.label}{s.t === 'number' && s.unit ? `, ${s.unit}` : ''}</b>{s.hint && <small>{s.hint}</small>}</span>{input}</label>
}
/** Every control saves on change; nothing to submit. */
export const Settings = ({ title, items }: { title?: string; items: Setting[] }) => <section className="group">{title && <h2>{title}</h2>}<div className="panel">{items.map(s => <Row key={s.k} s={s} />)}</div></section>

export interface Rec { id: string; [k: string]: string }
export interface FieldDef { k: string; label: string; opts?: string[]; type?: string; optional?: boolean; hint?: string; hide?: boolean; render?: (r: Rec) => ReactNode; check?: (v: string) => string | undefined }
export function Crud({ id, noun, fields, seed, locked, extra }: { id: string; noun: string; fields: FieldDef[]; seed: Rec[]; locked?: (r: Rec) => string | undefined; extra?: ReactNode }) {
  const [rows, setRows] = useSetting<Rec[]>('table:' + id, seed), [q, setQ] = useState(''), [edit, setEdit] = useState<Rec>(), [errs, setErrs] = useState<Record<string, string>>({})
  const exists = edit && rows.some(r => r.id === edit.id), stop = edit && exists ? locked?.(edit) : undefined
  const start = (r: Rec) => { setErrs({}); setEdit(r) }
  const save = () => {
    if (!edit) return
    const e: Record<string, string> = {}
    fields.forEach(f => { const v = (edit[f.k] ?? '').trim(); if (!v && !f.optional) e[f.k] = `Enter ${f.label.toLowerCase()}.`; else { const m = v && f.check?.(v); if (m) e[f.k] = m } })
    setErrs(e); if (Object.keys(e).length) return
    setRows(exists ? rows.map(r => r.id === edit.id ? edit : r) : [...rows, edit]); toast(exists ? 'Changes saved.' : `${noun[0].toUpperCase() + noun.slice(1)} added.`); setEdit(undefined)
  }
  const cols: Col<Rec>[] = fields.filter(f => !f.hide).map(f => ({ key: f.k, label: f.label, sort: r => r[f.k] ?? '', render: f.render }))
  return <section className="stack"><div className="row"><SearchBox placeholder={`Search ${noun}s`} value={q} onChange={setQ} />{extra}<Btn className="push" kind="primary" icon={Plus} onClick={() => start({ id: id + Date.now(), ...Object.fromEntries(fields.map(f => [f.k, f.opts?.[0] ?? ''])) })}>Add {noun}</Btn></div>
    <Table rows={rows.filter(r => !q || Object.values(r).some(v => v.toLowerCase().includes(q.toLowerCase())))} cols={cols} onRow={start} empty={q ? 'No match' : `No ${noun}s yet`} />
    {edit && <Dialog title={exists ? `Edit ${noun}` : `Add ${noun}`} onClose={() => setEdit(undefined)} foot={<>{exists && <Btn kind="quiet" disabled={!!stop} onClick={() => { const old = rows; setRows(rows.filter(r => r.id !== edit.id)); setEdit(undefined); toast('Deleted.', () => setRows(old)) }}>Delete</Btn>}<Btn kind="primary" onClick={save}>Save</Btn></>}>
      {stop && <p className="dim">{stop}</p>}{fields.map(f => <Field key={f.k} label={f.label + (f.optional ? ' (optional)' : '')} hint={f.hint}>{f.opts ? <select value={edit[f.k]} onChange={e => setEdit({ ...edit, [f.k]: e.target.value })}>{f.opts.map(o => <option key={o}>{o}</option>)}</select> : <input type={f.type ?? 'text'} aria-invalid={!!errs[f.k]} value={edit[f.k] ?? ''} onChange={e => setEdit({ ...edit, [f.k]: e.target.value })} />}{errs[f.k] && <small role="alert" style={{ color: 'var(--bad)' }}>{errs[f.k]}</small>}</Field>)}</Dialog>}</section>
}
