import { useEffect, useState } from 'react'
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { Activity as Pulse, BarChart3, FileBarChart, BookUser, Building2, CheckSquare, ClipboardCheck, Delete, DoorOpen, Lightbulb, History, Inbox as InboxIcon, ListChecks, Menu, Moon, Phone, PhoneIncoming, PhoneMissed, Search, Settings2, SlidersHorizontal, Signal, Sun } from 'lucide-react'
import { BRAND, COMPANY } from './brand'
import { BlockedDial, CallStrip, Keys, ParkedCalls } from './components/CallStrip'
import { Btn, Dialog, IconBtn, PRESENCE } from './components/ui'
import { ME } from './mode'
import type { Presence } from './data/types'
import { clock, fmtPhone, toE164 } from './lib'
import { mode } from './mode'
import { phone, type MockPhone } from './phone/PhoneClient'
import { callColleague, closeToast, dialContact, dialNumber, get, saveSetting, setPresence, toast, useSetting, useStore } from './store'
import Inbox from './pages/Inbox'
import { Callbacks, Contacts, Dialer } from './pages/Work'
import { Analytics, Coaching, HistoryPage, Live } from './pages/Team'
import Admin, { adminNav } from './pages/Admin'
import Personal from './pages/Personal'
import { AlarmNotices, MonitorStrip } from './live/MonitorStrip'
import { CallLiveText } from './live/LiveText'
import { TasksPage } from './live/Tasks'
import LiveCoaching from './live/LiveCoaching'
import { CompaniesPage } from './live/Companies'
import { Report } from './live/Report'
import { Quality } from './live/Quality'
import { BillingBanner } from './live/Billing'
import { E911Banner } from './live/E911'
import { TermsBanner } from './live/Terms'
import LiveAdmin, { liveAdminNav } from './live/LiveAdmin'
import { HintsPage } from './live/Hints'
import { RoomsPage } from './live/Rooms'

const allNav = [
  ['Work', [['/inbox', 'Inbox', InboxIcon], ['/callbacks', 'Callbacks', PhoneMissed], ['/tasks', 'Tasks', CheckSquare], ['/dialer', 'Call lists', ListChecks], ['/contacts', 'Contacts', BookUser], ['/rooms', 'Rooms', DoorOpen]]],
  ['Team', [['/live', 'Live board', Pulse], ['/history', 'Call history', History], ['/analytics', 'Analytics', BarChart3], ['/report', 'Team report', FileBarChart], ['/quality', 'Connection quality', Signal], ['/coaching', 'Coaching', ClipboardCheck], ['/hints', 'Hints and alarms', Lightbulb]]],
  ['Setup', [['/admin', 'Admin', Settings2], ['/companies', 'Companies', Building2], ['/me', 'My settings', SlidersHorizontal]]],
] as const
/** Sections without a server behind them yet are hidden in live mode, so pretend data never mixes with real data. */
const useNav = () => { const admin = useStore(s => s.users.find(u => u.id === ME)?.role === 'Admin'), operator = useStore(s => s.rights.operator), agent = useStore(s => s.users.find(u => u.id === ME)?.role === 'Agent'); return allNav.map(([t, items]) => [t, items.filter(i => i[0] === '/companies' ? operator : i[0] === '/rooms' ? mode.live : i[0] === '/report' || i[0] === '/quality' ? mode.live && !agent : i[0] === '/hints' ? mode.live && !agent && !admin : mode.live ? i[0] !== '/admin' || admin : i[0] !== '/tasks')] as const) }
export const Mark = () => <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden><rect width="32" height="32" rx="7" fill="#fff" /><path d="M7 10h7l5 12h6M7 22h5M20 10h5" stroke="#131c2e" strokeWidth="3" fill="none" strokeLinecap="round" /></svg>

function DialPad({ onClose }: { onClose: () => void }) {
  const [n, setN] = useState(''), [line, setLine] = useState('auto'), numbers = useStore(s => s.numbers), users = useStore(s => s.users)
  const mate = mode.live && /^\d{3,5}$/.test(n) ? users.find(u => u.extension === n && u.id !== ME) : undefined, e = toE164(n), emergency = n.replace(/\D/g, '') === '911'
  const call = () => { if (mate) { onClose(); return callColleague(mate.id) } if (emergency) return dialNumber('911'); if (!e) return; onClose(); dialNumber(e, line === 'auto' ? undefined : line) }
  return <Dialog title="New call" onClose={onClose} foot={<Btn kind="call" icon={Phone} disabled={!e && !emergency && !mate} onClick={call}>{mate ? `Call ${mate.name}` : 'Call'}</Btn>}>
    <form className="row nowrap" onSubmit={x => { x.preventDefault(); call() }}><input autoFocus className="dialinput" inputMode="tel" aria-label="Phone number" placeholder={mode.live ? 'US number or extension' : 'Enter a US number'} value={n} onChange={x => setN(x.target.value.replace(/[^\d+*#()\- ]/g, ''))} /><IconBtn label="Delete last digit" icon={Delete} onClick={() => setN(n.slice(0, -1))} /></form>
    <Keys onKey={k => setN(n + k)} />
    <label className="field"><span>Show as</span><select value={line} onChange={x => setLine(x.target.value)}><option value="auto">Best match for their area code</option>{numbers.filter(x => x.state === 'Active' && x.assigned !== 'Local presence pool' && (!x.ownerId || x.ownerId === ME)).slice(0, 6).map(x => <option key={x.id} value={x.number}>{x.assigned}, {fmtPhone(x.number)}</option>)}</select></label></Dialog>
}
function Omni({ onClose }: { onClose: () => void }) {
  const nav = useNav(), isAdmin = nav.some(g => g[1].some(i => i[0] === '/admin')), [q, setQ] = useState(''), go = useNavigate(), contacts = useStore(s => s.contacts), k = q.toLowerCase(), digits = q.replace(/\D/g, '')
  const pages = [...nav.flatMap(g => g[1].map(x => [x[0], x[1]] as const)), ...(mode.live ? isAdmin ? [['', liveAdminNav] as (typeof adminNav)[number]] : [] : adminNav).flatMap(g => g[1].map(x => ['/admin/' + x[0], x[1]] as const))].filter(p => k && p[1].toLowerCase().includes(k)).slice(0, 5)
  const found = contacts.filter(c => !k || c.name.toLowerCase().includes(k) || (digits.length > 2 && c.phone.includes(digits))).slice(0, 6)
  const open = (to: string) => { onClose(); go(to) }
  return <Dialog title="Search" onClose={onClose}><form onSubmit={e => { e.preventDefault(); if (pages[0] && !found.length) open(pages[0][0]); else if (found[0]) open('/inbox/' + found[0].id) }}><input autoFocus style={{ width: '100%' }} aria-label="Search people, numbers and settings" placeholder="People, numbers, settings" value={q} onChange={e => setQ(e.target.value)} /></form>
    {found.map(c => <div className="row" key={c.id}><button type="button" className="person" onClick={() => open('/inbox/' + c.id)}><span><b>{c.name}</b><small>{fmtPhone(c.phone)}, {c.city}</small></span></button><IconBtn className="push" label={`Call ${c.name}`} icon={Phone} onClick={() => { onClose(); dialContact(c) }} /></div>)}
    {pages.map(p => <div key={p[0]}><Btn kind="quiet" onClick={() => open(p[0])}>Go to {p[1]}</Btn></div>)}{!found.length && !pages.length && <p className="dim">No match. Check the spelling or enter the full number.</p>}</Dialog>
}
function Login({ onIn }: { onIn: () => void }) {
  const [mail, setMail] = useState('maya@harborpine.example'), [sent, setSent] = useState(false), [code, setCode] = useState('')
  return <main className="login"><form onSubmit={e => { e.preventDefault(); if (!sent) setSent(true); else if (/^\d{6}$/.test(code)) onIn() }}><h1>Sign in to {BRAND}</h1>
    {!sent ? <label className="field"><span>Work email</span><input type="email" required autoComplete="email" value={mail} onChange={e => setMail(e.target.value)} /><small>We send a six-digit code. There is no password to remember.</small></label>
      : <label className="field"><span>Code sent to {mail}</span><input autoFocus inputMode="numeric" autoComplete="one-time-code" maxLength={6} required pattern="\d{6}" value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} /><small>Demo: any six digits work, nothing is sent.</small></label>}
    <Btn type="submit" kind="primary">{sent ? 'Sign in' : 'Send code'}</Btn>{sent && <Btn kind="quiet" onClick={() => setSent(false)}>Use another email</Btn>}</form></main>
}
export default function App() {
  const [signedIn, setSignedIn] = useSetting('session', true), [dark, setDark] = useSetting('dark', false), [pad, setPad] = useState(false), [omni, setOmni] = useState(false), [menu, setMenu] = useState(false)
  const me = useStore(s => s.users.find(u => u.id === ME)!), open = useStore(s => s.callbacks.filter(c => !c.done).length), toasts = useStore(s => s.toasts), loc = useLocation(), call = useStore(s => s.call)
  useEffect(() => { document.documentElement.dataset.theme = dark ? 'dark' : 'light' }, [dark])
  useEffect(() => setMenu(false), [loc.pathname])
  useEffect(() => { const k = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setOmni(true) } if (e.key === 'Escape') setMenu(false) }; addEventListener('keydown', k); return () => removeEventListener('keydown', k) }, [])
  const todo = useStore(s => s.tasks.filter(t => !t.done && t.ownerId === ME).length), company = useStore(s => s.company), monitoring = useStore(s => !!s.monitor), nav = useNav(), isAdmin = nav.some(g => g[1].some(i => i[0] === '/admin')), link = useStore(s => s.link), ready = !mode.live || (!!link?.server && link.phone)
  if (!signedIn && !mode.live) return <Login onIn={() => setSignedIn(true)} />
  const busy = !!call || monitoring
  const ring = () => { const list = get().contacts, c = list[Math.floor(Math.random() * list.length)], d = get().depts[Math.floor(Math.random() * 3)]; (phone as MockPhone).simulateIncoming({ number: c.phone, name: c.name, contactId: c.id, line: d.number, deptId: d.id }) }
  return <div className="shell">
    <nav className={`rail ${menu ? 'open' : ''}`} aria-label="Main"><NavLink to="/inbox" className="brand">{company?.logo ? <img src={'/api/logo?' + company.logo} alt="" style={{ height: 28, maxWidth: 72, objectFit: 'contain' }} /> : <Mark />}<span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{company?.name ?? BRAND}</span></NavLink>{nav.map(([title, items]) => <div key={title}><h2>{title}</h2>{items.map(([to, label, I]) => <NavLink key={to} to={to} className="nav"><I size={17} aria-hidden />{label}{to === '/callbacks' && open > 0 && <span className="count" aria-label={`${open} open`}>{open}</span>}{to === '/tasks' && todo > 0 && <span className="count" aria-label={`${todo} for you`}>{todo}</span>}</NavLink>)}</div>)}<small style={{ marginTop: 'auto', padding: '18px 10px 4px', color: '#8c99b2' }}>{mode.live ? me.email : <>{COMPANY}<br />Demo data</>}</small></nav>
    <header className="top"><IconBtn className="menu-btn" label="Menu" icon={Menu} onClick={() => setMenu(!menu)} /><button type="button" className="omni" aria-label="Search" onClick={() => setOmni(true)}><Search size={16} aria-hidden /><span>Search people, numbers, settings</span><kbd>Ctrl K</kbd></button><span className="grow" />
      {!mode.live && <Btn className="hide-s" icon={PhoneIncoming} disabled={busy} onClick={ring}>Simulate incoming</Btn>}<IconBtn label={dark ? 'Light theme' : 'Dark theme'} icon={dark ? Sun : Moon} onClick={() => setDark(!dark)} />
      <label className="presence"><i className={`dot ${me.presence}`} /><select aria-label="My status" value={me.presence} disabled={busy} onChange={e => { setPresence(ME, e.target.value as Presence); toast(e.target.value === 'available' ? 'You will receive calls.' : 'Incoming calls will skip you.') }}>{Object.entries(PRESENCE).filter(([k]) => busy || !['on-call', 'wrap-up'].includes(k) || k === me.presence).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
      <Btn kind="call" icon={Phone} disabled={busy || !ready} onClick={() => setPad(true)}>Call</Btn></header>
    <main className="main" onClick={() => menu && setMenu(false)}>{!ready && <div className="banner" role="status" style={{ borderRadius: 0 }}>{link?.elsewhere ? <><span>Your calls ring in another tab or on another computer.</span><Btn disabled={busy} onClick={() => mode.takePhone()}>Use it here</Btn></> : <span>{link?.error ?? 'Connecting the phone. Calls will not reach you yet.'}</span>}</div>}{ready && link?.weak && <div className="banner" role="status" style={{ borderRadius: 0 }}><span>Your connection is unstable. The customer may hear gaps. Move closer to the router or close other apps that use the internet.</span></div>}{mode.live && isAdmin && <BillingBanner />}{mode.live && isAdmin && <E911Banner />}{mode.live && isAdmin && <TermsBanner />}<CallStrip />{mode.live && <CallLiveText />}<ParkedCalls /><MonitorStrip />{mode.live && <AlarmNotices />}<div className="view" key={loc.pathname.split('/')[1]}><Routes>
      <Route path="/" element={<Navigate to="/inbox" replace />} /><Route path="/inbox/:id?" element={<Inbox />} /><Route path="/callbacks" element={<Callbacks />} /><Route path="/dialer" element={<Dialer />} /><Route path="/contacts" element={<Contacts />} />
      <Route path="/live" element={<Live />} /><Route path="/history/:id?" element={<HistoryPage />} /><Route path="/analytics" element={<Analytics />} />{mode.live && <Route path="/tasks" element={<TasksPage />} />}{mode.live && <Route path="/companies" element={<CompaniesPage />} />}{mode.live && <Route path="/billing" element={<Navigate to="/admin/billing" replace />} />}{mode.live && <Route path="/report" element={<Report />} />}{mode.live && <Route path="/quality" element={<Quality />} />}{mode.live && <Route path="/coaching" element={<LiveCoaching />} />}{mode.live && <Route path="/hints" element={<HintsPage />} />}{mode.live && <Route path="/rooms" element={<RoomsPage />} />}{mode.live && isAdmin && <Route path="/admin/:section?/:id?" element={<LiveAdmin />} />}{!mode.live && <><Route path="/coaching" element={<Coaching />} /><Route path="/admin/:section?/:id?" element={<Admin />} /></>}<Route path="/me/:section?" element={<Personal />} /><Route path="*" element={<Navigate to="/inbox" replace />} /></Routes></div></main>
    {pad && <DialPad onClose={() => setPad(false)} />}{omni && <Omni onClose={() => setOmni(false)} />}
    <BlockedDial onOverride={reason => { const p = get().pendingDial!; if (!mode.live) saveSetting('audit:calls', [{ at: Date.now(), who: me.name, what: `Called ${p.contact.name} outside hours (${clock(Date.now(), p.contact.tz)} local): ${reason}` }, ...((get().settings['audit:calls'] as unknown[]) ?? [])].slice(0, 100)); dialContact(p.contact, undefined, reason) }} />
    <div className="toasts" role="status">{toasts.map(t => <div className="toast" key={t.id}>{t.text}{t.undo && <button type="button" onClick={() => { t.undo!(); closeToast(t.id) }}>Undo</button>}</div>)}</div>
  </div>
}
