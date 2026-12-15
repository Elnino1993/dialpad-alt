import { useEffect, useRef, useState } from 'react'
import { NavLink, Navigate, useParams } from 'react-router-dom'
import { LogOut, Mic } from 'lucide-react'
import { Settings } from '../components/forms'
import { Avatar, Btn, Field, Page, Toggle } from '../components/ui'
import { MyLine, MyShift } from '../live/MyLine'
import { Report } from '../live/Report'
import { SignInSettings } from '../live/SecondStep'
import { install, installed, useOffer } from '../live/install'
import { ME, mode } from '../mode'
import { fmtPhone } from '../lib'
import { deptName, saveSetting, set, toast, useSetting, useStore } from '../store'

const allTabs = [['profile', 'Profile'], ['results', 'My results'], ['shift', 'Working hours'], ['line', 'My number'], ['signin', 'Sign-in'], ['availability', 'Availability'], ['routing', 'Missed calls and voicemail'], ['calls', 'During calls'], ['audio', 'Microphone and speakers'], ['alerts', 'Notifications']] as const
const tabs = allTabs.filter(t => mode.live ? ['profile', 'results', 'shift', 'line', 'signin', 'audio', 'alerts'].includes(t[0]) : !['signin', 'line', 'results', 'shift'].includes(t[0]))

function Hours() {
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
  const [h, setH] = useSetting<[boolean, string, string][]>('me.hours', days.map((_, i) => [i < 5, '09:00', '18:00']))
  const patch = (i: number, p: [boolean, string, string]) => setH(h.map((x, j) => j === i ? p : x))
  return <section className="group"><h2>Working hours</h2><div className="panel">{days.map((d, i) => <div className="setrow" key={d} style={{ cursor: 'default' }}><label className="row nowrap"><input type="checkbox" checked={h[i][0]} onChange={e => patch(i, [e.target.checked, h[i][1], h[i][2]])} /><b>{d}</b></label>{h[i][0] ? <span className="row nowrap"><input type="time" aria-label={`${d} from`} value={h[i][1]} onChange={e => patch(i, [true, e.target.value, h[i][2]])} /><span>to</span><input type="time" aria-label={`${d} until`} value={h[i][2]} onChange={e => patch(i, [true, h[i][1], e.target.value])} />{h[i][2] <= h[i][1] && <small role="alert" style={{ color: 'var(--bad)' }}>End must be later than start</small>}</span> : <span className="dim">Not working</span>}</div>)}</div></section>
}
function AudioCheck() {
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]), [outs, setOuts] = useState<MediaDeviceInfo[]>([]), [level, setLevel] = useState(0), [on, setOn] = useState(false), [err, setErr] = useState(''), [mic, setMic] = useSetting('me.mic', ''), [out, setOut] = useSetting('me.out', ''), stop = useRef<() => void>(() => {})
  useEffect(() => () => stop.current(), [])
  const run = async () => {
    setErr('')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: mic ? { deviceId: { ideal: mic } } : true }), ctx = new AudioContext(), an = ctx.createAnalyser(); ctx.createMediaStreamSource(stream).connect(an)
      const buf = new Uint8Array(an.fftSize), t = window.setInterval(() => { an.getByteTimeDomainData(buf); setLevel(Math.min(100, Math.max(...buf.map(v => Math.abs(v - 128))) * 1.6)) }, 80)
      stop.current = () => { clearInterval(t); stream.getTracks().forEach(x => x.stop()); void ctx.close(); setLevel(0); setOn(false); stop.current = () => {} }
      setOn(true); const d = await navigator.mediaDevices.enumerateDevices(); setMics(d.filter(x => x.kind === 'audioinput')); setOuts(d.filter(x => x.kind === 'audiooutput'))
    } catch { setErr('The browser could not open a microphone. Plug one in, allow access in the address bar, then try again.') }
  }
  return <section className="panel pad stack"><Field label="Microphone"><select value={mic} onChange={e => { stop.current(); setMic(e.target.value) }}><option value="">System default</option>{mics.filter(m => m.deviceId && m.deviceId !== 'default').map(m => <option key={m.deviceId} value={m.deviceId}>{m.label}</option>)}</select></Field><Field label="Speakers or headset"><select value={out} onChange={e => setOut(e.target.value)}><option value="">System default</option>{outs.filter(m => m.deviceId && m.deviceId !== 'default').map(m => <option key={m.deviceId} value={m.deviceId}>{m.label}</option>)}</select></Field>
    <div className="row"><Btn icon={Mic} onClick={() => on ? stop.current() : void run()}>{on ? 'Stop test' : 'Test microphone'}</Btn><progress max={100} value={level} style={{ width: 220 }} aria-label="Microphone level" /></div><small>{on ? 'Speak normally. The bar should move.' : 'Run the test once to see the names of your devices. The sound stays on this computer.'}</small>{err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}</section>
}
function Desktop() {
  const offer = useOffer(), [bell, setBell] = useSetting('me.bell', 'normal'), [, again] = useState(0), allowed = typeof Notification !== 'undefined' ? Notification.permission : 'denied'
  return <><section className="panel"><div className="setrow" style={{ cursor: 'default' }}><span><b>Install on this computer</b><small>{installed() ? 'You are using the installed program.' : offer ? 'A window of its own and an icon on the desktop. Keep it open to receive calls.' : 'In Chrome or Edge, choose “Install” at the right end of the address bar. In Safari, choose File, then Add to Dock.'}</small></span>{offer && !installed() && <Btn onClick={() => void install().then(ok => ok && toast('Installed. Open it from the desktop or the Start menu.'))}>Install</Btn>}</div>
    <div className="setrow" style={{ cursor: 'default' }}><span><b>Show incoming calls over other windows</b><small>{allowed === 'granted' ? 'On. Calls appear even when this window is in the background.' : allowed === 'denied' ? 'Blocked. Allow notifications for this site in the browser settings.' : 'Off. You could miss a call while you work in another window.'}</small></span>{allowed === 'default' && <Btn kind="primary" onClick={() => void Notification.requestPermission().then(() => again(x => x + 1))}>Turn on</Btn>}</div>
    <label className="setrow"><span><b>Ringing sound</b><small>Plays on this computer when a call comes in.</small></span><select value={bell} onChange={e => setBell(e.target.value)}><option value="off">Off</option><option value="quiet">Quiet</option><option value="normal">Normal</option><option value="loud">Loud</option></select></label></section></>
}
export default function Personal() {
  const { section = 'profile' } = useParams(), me = useStore(s => s.users.find(u => u.id === ME)!), [dark, setDark] = useSetting('dark', false), tab = tabs.find(t => t[0] === section)
  if (!tab) return <Navigate to="/me" replace />
  if (section === 'results') return <div className="admin"><nav className="subnav" aria-label="My settings">{tabs.map(t => <NavLink key={t[0]} to={'/me/' + t[0]} className={() => section === t[0] ? 'active' : ''}>{t[1]}</NavLink>)}</nav><div className="adminview"><Report mine /></div></div>
  return <div className="admin"><nav className="subnav" aria-label="My settings">{tabs.map(t => <NavLink key={t[0]} to={'/me/' + t[0]} className={({ isActive }) => isActive || section === t[0] ? 'active' : ''}>{t[1]}</NavLink>)}</nav><div className="adminview"><Page title={tab[1]}>
    {section === 'profile' && <><section className="panel pad stack"><div className="person"><Avatar name={me.name} size={52} /><span><b>{me.name}</b><small>{me.role}, {me.deptIds.map(deptName).join(', ')}</small></span></div><div className="formgrid"><Field label="Name"><input disabled={mode.live} value={me.name} onChange={e => set(s => ({ users: s.users.map(u => u.id === ME ? { ...u, name: e.target.value } : u) }))} /></Field><Field label="Email" hint="Ask an admin to change this."><input value={me.email} disabled /></Field>{me.number && <Field label="Direct number"><input value={fmtPhone(me.number)} disabled /></Field>}</div></section>
      <section className="panel"><Toggle label="Dark theme" value={dark} onChange={setDark} /></section><div><Btn icon={LogOut} onClick={() => mode.live ? mode.signOut() : saveSetting('session', false)}>Sign out</Btn></div></>}
    {section === 'availability' && <><Hours /><Settings title="Outside working hours" items={[{ t: 'toggle', k: 'me.autodnd', label: 'Set me to off shift automatically', hint: 'Department calls skip you. Direct calls go to your voicemail.', def: true }, { t: 'toggle', k: 'me.sms', label: 'Reply to texts automatically', def: false }, { t: 'area', k: 'me.smstext', label: 'Automatic reply', def: 'Thanks for your message. I am back at 9 AM Eastern and will answer then.' }]} /></>}
    {section === 'routing' && <><Settings title="When I do not answer" items={[{ t: 'number', k: 'me.ring', label: 'Ring me for', unit: 'seconds', hint: 'Above 30 seconds, a mobile phone’s own voicemail may pick up first.', def: 25, min: 10, max: 45 }, { t: 'select', k: 'me.miss', label: 'Then send the call to', def: 'My voicemail', opts: ['My voicemail', 'My department', 'My mobile', 'A message without voicemail'] }, { t: 'text', k: 'me.mobile', label: 'Mobile number', hint: 'Also rings if the phone system is down.', def: '' }]} /><Settings title="Voicemail" items={[{ t: 'area', k: 'me.greet', label: 'Greeting, read aloud', def: `Hi, you reached ${me.name}. Please leave your name and number and I will call you back today.` }, { t: 'toggle', k: 'me.vmmail', label: 'Email me new voicemails', hint: 'Includes the written version.', def: true }, { t: 'toggle', k: 'me.drop', label: 'Let me drop a recorded message', hint: 'One click leaves your recording on the customer’s voicemail.', def: true }, { t: 'area', k: 'me.droptext', label: 'Recorded message', def: 'Hi, this is Maya with Harbor & Pine about your move. Call me back on this number whenever it suits you.' }]} /></>}
    {section === 'calls' && <><Settings title="When I am already on a call" items={[{ t: 'select', k: 'me.busy', label: 'A second call', def: 'Shows as waiting', opts: ['Shows as waiting', 'Goes to the next person', 'Goes to my voicemail'] }, { t: 'number', k: 'me.wrap', label: 'Wrap-up time after a call', unit: 'seconds', def: 30, min: 0, max: 300 }]} /><Settings title="On the call" items={[{ t: 'toggle', k: 'me.open', label: 'Open the customer’s conversation when I answer', def: true }, { t: 'toggle', k: 'me.rec', label: 'Record my calls', hint: 'Set by your admin for the whole company.', def: true, locked: true }, { t: 'toggle', k: 'me.sum', label: 'Write a summary after each call', def: true }]} /><Settings title="Unwanted callers" items={[{ t: 'toggle', k: 'me.anon', label: 'Send hidden numbers to voicemail', def: false }, { t: 'toggle', k: 'me.spam', label: 'Send likely spam to voicemail', def: true }]} /></>}
    {section === 'line' && <MyLine />}{section === 'shift' && <MyShift />}
    {section === 'signin' && <SignInSettings />}
    {section === 'audio' && <AudioCheck />}
    {section === 'alerts' && mode.live && <Desktop />}{section === 'alerts' && !mode.live && <><section className="panel"><div className="setrow" style={{ cursor: 'default' }}><span><b>Desktop notifications</b><small>Show incoming calls when this tab is in the background.</small></span><Btn onClick={async () => { if (!('Notification' in window)) return toast('This browser has no desktop notifications.'); const r = await Notification.requestPermission(); toast(r === 'granted' ? 'Desktop notifications are on.' : 'Blocked. Allow notifications in the address bar to turn them on.') }}>Turn on</Btn></div></section><Settings title="Email me about" items={[{ t: 'toggle', k: 'me.a1', label: 'Missed calls nobody picked up within an hour', def: true }, { t: 'toggle', k: 'me.a2', label: 'New feedback from my supervisor', def: true }, { t: 'toggle', k: 'me.a3', label: 'Weekly summary of my calls', def: false }]} /></>}
  </Page></div></div>
}
