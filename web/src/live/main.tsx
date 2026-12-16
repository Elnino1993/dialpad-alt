import { createRoot } from 'react-dom/client'
import { HashRouter } from 'react-router-dom'
import '@fontsource-variable/hanken-grotesk'
import '../styles.css'
import { fmtPhone } from '../lib'
import { mode } from '../mode'
import './install'
import { api, ApiError, onBillingHold } from './api'
import { AcceptInvite, Login } from './Login'
import { Enroll } from './SecondStep'

// Must be set before the store loads, so the app itself is imported afterwards.
mode.live = true
const root = createRoot(document.getElementById('root')!)
const login = () => root.render(<Login onIn={() => void start()} />)
const trouble = (message: string) => root.render(<main className="login"><form onSubmit={e => { e.preventDefault(); void start() }}><h1>The server did not answer</h1><p>{message}</p><button type="submit" className="btn primary">Try again</button></form></main>)

// A company paused for non-payment may open nothing but its bill.
let held = false
async function billingOnly() {
  held = true; const { BillingOnly } = await import('./Billing'), signOut = () => void api('/logout', {}).catch(() => {}).finally(() => location.reload())
  root.render(<BillingOnly onSignOut={signOut} />)
}
onBillingHold.fn = () => { if (!held) void billingOnly() }

async function start() {
  const link = /^#\/(invite|reset)\/([\w-]{20,100})$/.exec(location.hash)
  if (link) return root.render(<AcceptInvite token={link[2]} reset={link[1] === 'reset'} onDone={() => { history.replaceState(null, '', location.pathname); void start() }} />)
  const [{ default: App }, store, { ApiPhone }, { usePhoneClient }] = await Promise.all([import('../App'), import('../store'), import('../stand/ApiPhone'), import('../phone/PhoneClient')])
  try { await store.loadLive() } catch (e) { if (e instanceof ApiError && e.code === 'billing') return billingOnly(); if (e instanceof ApiError && e.code === 'enroll') return root.render(<Enroll onDone={() => void start()} onSignOut={() => void api('/logout', {}).catch(() => {}).finally(() => location.reload())} />); return e instanceof ApiError && e.code === 'signin' ? login() : trouble((e as Error).message) }
  const phone = new ApiPhone(store.toast, { onPatch: p => store.applyPatch(p as Parameters<typeof store.applyPatch>[0]), onMonitor: monitor => store.set({ monitor }), onLive: store.onLive, onRoom: store.onRoom, onReconnect: () => void store.loadLive().catch(() => {}), microphone: () => (store.get().settings['me.mic'] as string) ?? '', ringVolume: () => ({ off: 0, quiet: .04, loud: .3 })[store.get().settings['me.bell'] as string] ?? .12,
    describe: c => c.intercom ? { title: `${store.userName(c.by)} is calling you`, body: 'Your colleague' } : c.offer ? { title: 'A call back is waiting', body: store.byPhone(c.customer)?.name ?? fmtPhone(c.customer) } : { title: 'Incoming call', body: store.byPhone(c.customer)?.name ?? fmtPhone(c.customer) } })
  phone.subscribe(() => { const l = phone.link, o = store.get().link; if (!o || o.server !== l.server || o.phone !== l.phone || o.error !== l.error || o.elsewhere !== l.elsewhere || o.weak !== l.weak) store.set({ link: l }) })
  store.bindPhone(phone); usePhoneClient(phone)
  mode.takePhone = () => phone.take(); mode.joinRoom = id => phone.joinRoom(id); mode.leaveRoom = id => phone.leaveRoom(id)
  mode.signOut = () => { phone.stop(); void api('/logout', {}).catch(() => {}).finally(() => location.reload()) }
  root.render(<HashRouter><App /></HashRouter>)
  store.set({ link: { server: false, phone: false, error: 'Allow the microphone to make and take calls.' } })
  try { (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks().forEach(t => t.stop()) } catch { return phone.watch('No access to the microphone, so calls do not reach you here. Plug one in, allow it in the address bar, then reload the page.') }
  phone.start()
  addEventListener('beforeunload', e => { if (phone.busy) e.preventDefault() })
}
void start()
// A link opened in a tab where the app is already running changes only the part after "#".
addEventListener('hashchange', () => { if (/^#\/(invite|reset)\//.test(location.hash)) location.reload() })
