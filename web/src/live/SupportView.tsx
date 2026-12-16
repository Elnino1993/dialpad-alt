import { useEffect, useState } from 'react'
import { Btn, Dialog, Table, Tag } from '../components/ui'
import { dayTime, fmtPhone } from '../lib'
import { api } from './api'

interface Settings {
  company: { name: string; tz: string; maxCalls: number; maxSpend: number; callingEnabled: boolean; requireTotp: boolean; keepDays: number }
  offices: { id: string; name: string; tz: string }[]; holidays: { id: string; name: string; date: string }[]
  people: { id: string; name: string; email: string; role: string; owner: boolean; active: boolean; totp?: boolean }[]
  departments: { id: string; name: string; open: boolean; extension: string; memberIds: string[] }[]
  numbers: { id: string; e164: string; carrier: string; deptId: string | null; active: boolean }[]
  audit: { id: string; at: string; action: string; who: string }[]
}
/** What the company's admins see, in short and without any way to change it. Opening it is written to the company's audit log. */
export function SupportView({ id, until, onClose }: { id: string; until: string; onClose: () => void }) {
  const [d, setD] = useState<Settings>(), [err, setErr] = useState('')
  useEffect(() => { void api<Settings>(`/owner/companies/${id}/settings`).then(setD).catch(e => setErr(e.message)) }, [id])
  return <Dialog side title={d ? `${d.company.name}: settings` : 'Settings'} onClose={onClose} foot={<Btn onClick={onClose}>Close</Btn>}>
    <p className="dim">Read only. The company allowed this until {dayTime(Date.parse(until))} and sees every look in its audit log. Keys, tokens and passwords are never shown.</p>
    {err && <p role="alert" style={{ color: 'var(--bad)' }}>{err}</p>}{!d && !err && <p className="dim">Loading</p>}
    {d && <>
      <section className="stack"><h3>Company</h3><p>Time zone {d.company.tz}. Up to {d.company.maxCalls} calls at once and ${d.company.maxSpend} a day. Calling {d.company.callingEnabled ? 'on' : 'off'}. Second step {d.company.requireTotp ? 'required' : 'optional'}. Recordings kept {d.company.keepDays} days.</p>
        {d.offices.length > 0 && <p>Offices: {d.offices.map(o => o.name).join(', ')}. Holidays: {d.holidays.length}.</p>}</section>
      <section className="stack"><h3>People</h3><Table rows={d.people} empty="Nobody" cols={[{ key: 'n', label: 'Name', render: p => <span><b>{p.name}</b><br /><small>{p.email}</small></span> }, { key: 'r', label: 'Role', render: p => <>{p.owner ? 'Owner' : p.role}{!p.active && <> <Tag tone="mute">Removed</Tag></>}</> }, { key: 't', label: 'Second step', render: p => p.totp ? 'Yes' : 'No' }]} /></section>
      <section className="stack"><h3>Departments</h3><Table rows={d.departments} empty="None" cols={[{ key: 'n', label: 'Name', render: x => x.name }, { key: 'o', label: 'Now', render: x => <Tag tone={x.open ? 'good' : 'mute'}>{x.open ? 'Open' : 'Closed'}</Tag> }, { key: 'm', label: 'People', render: x => x.memberIds.length }, { key: 'e', label: 'Ext.', render: x => x.extension }]} /></section>
      <section className="stack"><h3>Phone numbers</h3><Table rows={d.numbers} empty="None" cols={[{ key: 'n', label: 'Number', render: x => fmtPhone(x.e164) }, { key: 'c', label: 'Carrier', render: x => x.carrier === 'bulkvs' ? 'BulkVS' : 'Telnyx' }, { key: 'd', label: 'Goes to', render: x => d.departments.find(y => y.id === x.deptId)?.name ?? '' }, { key: 'a', label: '', render: x => x.active ? '' : <Tag tone="mute">Off</Tag> }]} /></section>
      <section className="stack"><h3>Latest changes</h3><Table rows={d.audit.slice(0, 15)} empty="None" cols={[{ key: 'at', label: 'When', render: x => dayTime(Date.parse(x.at)) }, { key: 'w', label: 'Person', render: x => x.who }, { key: 'a', label: 'Action', render: x => x.action.replace(/_/g, ' ') }]} /></section></>}
  </Dialog>
}
