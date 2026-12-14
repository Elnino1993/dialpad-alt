import { PhoneOff } from 'lucide-react'
import { Btn, Seg } from '../components/ui'
import { toast, useStore, userName } from '../store'
import { api } from './api'

export type MonitorMode = 'listen' | 'whisper' | 'join'
export const monitor = (agentId: string, mode: MonitorMode) => void api('/monitor', { agentId, mode }).catch(e => toast(e.message))
/** Shown to a supervisor who is on someone else's call. */
export function MonitorStrip() {
  const m = useStore(s => s.monitor); if (!m) return null
  const name = userName(m.agentId), first = name.split(' ')[0]
  return <section className="strip" style={{ background: '#31406b' }} aria-label="Monitoring a call"><div className="who"><b>{name}</b><small>{m.ready ? { listen: 'Nobody can hear you.', whisper: `Only ${first} hears you.`, join: 'Everyone hears you.' }[m.mode] : 'Connecting'}</small></div>
    <Seg label="Mode" value={m.mode} onChange={mode => monitor(m.agentId, mode)} options={[['listen', 'Listen'], ['whisper', 'Whisper'], ['join', 'Join']]} /><span className="push"><Btn kind="danger" icon={PhoneOff} onClick={() => void api('/monitor', undefined, 'DELETE').catch(e => toast(e.message))}>Leave call</Btn></span></section>
}
