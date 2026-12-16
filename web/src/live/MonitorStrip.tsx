import { useEffect } from 'react'
import { Ear, PhoneOff, X } from 'lucide-react'
import { Btn, IconBtn, Seg } from '../components/ui'
import { dismissAlarm, expireAlarms, toast, useStore, userName } from '../store'
import { api } from './api'
import { LiveLines } from './LiveText'

export type MonitorMode = 'listen' | 'whisper' | 'join'
export const monitor = (agentId: string, mode: MonitorMode) => void api('/monitor', { agentId, mode }).catch(e => toast(e.message))
/** Shown to a supervisor who is on someone else's call. */
export function MonitorStrip() {
  const m = useStore(s => s.monitor); if (!m) return null
  const name = userName(m.agentId), first = name.split(' ')[0]
  return <><section className="strip" style={{ background: '#31406b' }} aria-label="Monitoring a call"><div className="who"><b>{name}</b><small>{m.ready ? { listen: 'Nobody can hear you.', whisper: `Only ${first} hears you.`, join: 'Everyone hears you.' }[m.mode] : 'Connecting'}</small></div>
    <Seg label="Mode" value={m.mode} onChange={mode => monitor(m.agentId, mode)} options={[['listen', 'Listen'], ['whisper', 'Whisper'], ['join', 'Join']]} /><span className="push"><Btn kind="danger" icon={PhoneOff} onClick={() => void api('/monitor', undefined, 'DELETE').catch(e => toast(e.message))}>Leave call</Btn></span></section>
    {m.ready && <LiveLines key={m.callId} callId={m.callId} agentId={m.agentId} mine={false} />}</>
}
/** Alarm words on a call of this supervisor's team: who, which card, and a button to listen in. */
export function AlarmNotices() {
  const alarms = useStore(s => s.alarms), users = useStore(s => s.users), busy = useStore(s => !!s.monitor || (!!s.call && s.call.state !== 'ended'))
  useEffect(() => { expireAlarms(); if (!alarms.length) return; const t = setInterval(expireAlarms, 10_000); return () => clearInterval(t) }, [alarms, users])
  if (!alarms.length) return null
  return <section className="alarms" aria-label="Alarms">{alarms.map(a => <div className="banner" role="alert" key={a.key}><span><b>{a.agentName || userName(a.agentId)}</b>: the customer said “{a.phrase}” ({a.cardName}).</span>
    <span className="push row nowrap"><Btn icon={Ear} disabled={busy} title={busy ? 'Finish your current call first.' : undefined} onClick={() => { monitor(a.agentId, 'listen'); dismissAlarm(a.key) }}>Listen</Btn><IconBtn label="Dismiss" icon={X} onClick={() => dismissAlarm(a.key)} /></span></div>)}</section>
}

