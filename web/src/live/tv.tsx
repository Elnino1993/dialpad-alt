import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/hanken-grotesk'
import './tv.css'

interface Board { title: string; tz: string; now: number; waiting: number; longest: number | null; parked: number | null; open: number; answered: number; missed: number; wait: number; rating: number | null; rated: number; people: { name: string; presence: string; since: number }[] }
const PRESENCE: Record<string, string> = { available: 'Free', 'on-call': 'On a call', 'wrap-up': 'Finishing', break: 'On break' }, ORDER = ['available', 'on-call', 'wrap-up', 'break']
const dur = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60; return h ? `${h}h ${m}m` : `${m}:${String(s % 60).padStart(2, '0')}` }
/** The TV has its own clock, so ages are counted from the server's time. */
function Wall() {
  const key = location.hash.slice(1), [d, setD] = useState<Board & { ahead: number }>(), [bad, setBad] = useState(''), [, tick] = useState(0)
  useEffect(() => {
    let stop = false, timer = 0
    const load = async () => {
      let next = 3000
      try {
        const r = await fetch('/api/board', { headers: { authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(8000) }), j = await r.json()
        if (stop) return
        if (r.ok) { setD({ ...j, ahead: j.now - Date.now() }); setBad('') } else { if (r.status === 401) { setD(undefined); next = 60_000 } setBad(j.message ?? 'The server did not answer.') }
      } catch { if (!stop) setBad('No connection. The figures may be old.') }
      if (!stop) timer = window.setTimeout(() => void load(), next)
    }
    void load(); const t = window.setInterval(() => tick(x => x + 1), 1000), again = () => location.reload(); addEventListener('hashchange', again)
    // A new version of this page arrives without anybody touching the TV.
    const fresh = window.setTimeout(again, 6 * 3600_000)
    return () => { stop = true; clearTimeout(timer); clearInterval(t); clearTimeout(fresh); removeEventListener('hashchange', again) }
  }, [key])
  useEffect(() => { const on = () => { void navigator.wakeLock?.request('screen').catch(() => {}) }; on(); document.addEventListener('visibilitychange', on); return () => document.removeEventListener('visibilitychange', on) }, [])
  if (!d) return <main className="tv empty"><h1>{bad || 'Loading'}</h1></main>
  const now = Date.now() + d.ahead, long = d.longest === null ? 0 : now - d.longest, here = d.people.filter(p => p.presence !== 'offline').sort((a, b) => ORDER.indexOf(a.presence) - ORDER.indexOf(b.presence) || a.since - b.since), free = here.filter(p => p.presence === 'available').length, all = d.answered + d.missed
  return <main className="tv"><header><h1>{d.title}</h1>{bad && <p className="alarm">{bad}</p>}<time>{new Date(now).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: d.tz })}</time></header>
    <section className="now"><div className={d.waiting ? long > 60_000 ? 'hot' : 'warm' : ''}><b>{d.waiting}</b><span>waiting in line</span><em>{d.waiting ? `longest ${dur(long)}` : 'nobody is waiting'}</em></div><div className={!free && here.length ? 'warm' : ''}><b>{free}</b><span>free to answer</span><em>{here.length} at work</em></div><div className={d.open > 5 ? 'hot' : ''}><b>{d.open}</b><span>to call back</span><em>{d.parked ? `${d.parked} parked` : ''}</em></div></section>
    <section className="day"><div><b>{d.answered}</b><span>answered today</span></div><div><b>{d.missed}</b><span>missed</span></div><div><b>{all ? Math.round(d.answered / all * 100) + '%' : '0%'}</b><span>answer rate</span></div><div><b>{Math.round(d.wait)}s</b><span>average wait</span></div>{d.rated > 0 && <div><b>{d.rating!.toFixed(1)}</b><span>customer rating</span></div>}</section>
    <section className={`team ${here.length > 18 ? 'many' : ''}`} aria-label="Team">{here.map((p, i) => <div key={i} className={p.presence}><i /><b>{p.name}</b><span>{PRESENCE[p.presence]}</span><time>{dur(now - p.since)}</time></div>)}{!here.length && <p>Nobody has started work yet</p>}</section></main>
}
createRoot(document.getElementById('root')!).render(<Wall />)
