import { useRef, useState } from 'react'
import { Upload } from 'lucide-react'
import { Btn, Field, Page } from '../components/ui'
import { toast, useStore } from '../store'
import { api } from './api'

/** Any picture becomes a small PNG drawn by the browser, so nothing hidden in the original file is kept. */
async function toLogo(f: File): Promise<Blob> {
  const url = URL.createObjectURL(f), img = new Image()
  try {
    await new Promise<void>((ok, no) => { img.onload = () => ok(); img.onerror = () => no(new Error('This file is not a picture the browser can read. Try PNG or JPEG.')); img.src = url })
    const w = img.naturalWidth || 256, h = img.naturalHeight || 256; let size = 192
    for (;;) {
      const k = Math.min(size / w, size / h), c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k)); c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height)
      const b = await new Promise<Blob | null>(r => c.toBlob(r, 'image/png')); if (b && b.size < 140_000) return b; if (size < 64) throw new Error('This picture could not be made small enough. Try a simpler one.'); size = Math.round(size * .7)
    }
  } finally { URL.revokeObjectURL(url) }
}
export function CompanyPage() {
  const c = useStore(s => s.company), [name, setName] = useState(c?.name ?? ''), [err, setErr] = useState(''), [busy, setBusy] = useState(false), file = useRef<HTMLInputElement>(null)
  const run = async (f: () => Promise<unknown>, done: string) => { setBusy(true); setErr(''); try { await f(); toast(done) } catch (e) { setErr((e as Error).message) } finally { setBusy(false) } }
  const upload = async (f: File) => { const r = await fetch('/api/admin/logo', { method: 'PUT', headers: { 'content-type': 'image/png' }, body: await toLogo(f) }); if (!r.ok) throw new Error((await r.json().catch(() => ({}))).message ?? 'The logo could not be saved.') }
  return <Page title="Company" intro="Your team sees this name and logo in the menu."><section className="panel pad stack"><Field label="Company name"><input maxLength={80} value={name} onChange={e => setName(e.target.value)} /></Field><div><Btn kind="primary" disabled={busy || !name.trim() || name.trim() === c?.name} onClick={() => void run(() => api('/admin/name', { name }, 'PATCH'), 'Name saved.')}>Save name</Btn></div></section>
    <section className="panel pad stack"><h2>Logo</h2><div className="row" style={{ gap: 16 }}>{c?.logo ? <img src={'/api/logo?' + c.logo} alt="Current logo" style={{ maxWidth: 160, maxHeight: 72, background: '#131c2e', borderRadius: 8, padding: 8 }} /> : <span className="dim">No logo yet</span>}<Btn icon={Upload} disabled={busy} onClick={() => file.current?.click()}>{c?.logo ? 'Replace' : 'Upload logo'}</Btn>{c?.logo && <Btn kind="quiet" disabled={busy} onClick={() => void run(() => api('/admin/logo', undefined, 'DELETE'), 'Logo removed.')}>Remove</Btn>}</div><small>The menu is dark, so a light logo is easier to see.</small>
      <input ref={file} type="file" accept="image/*" hidden aria-label="Logo file" onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void run(() => upload(f), 'Logo saved.') }} />{err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}</section></Page>
}
