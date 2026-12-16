import { useEffect, useState } from 'react'
import { Btn, Dialog } from '../components/ui'
import { api } from './api'

export const KIND: Record<string, string> = { terms: 'Terms of use', dpa: 'Data processing agreement', recording: 'Call recording notice', e911: '911 notice' }
const Err = ({ children }: { children: string }) => children ? <p role="alert" style={{ color: 'var(--bad)' }}>{children}</p> : null

/** The text of one version, for reading. Works without a session, so the sign-up page uses it too. */
export function ReadText({ kind, version, onClose }: { kind: string; version: number; onClose: () => void }) {
  const [d, setD] = useState<{ title: string; body: string }>(), [err, setErr] = useState('')
  useEffect(() => { void api<{ title: string; body: string }>(`/documents/${kind}/${version}`).then(setD).catch(e => setErr((e as Error).message)) }, [kind, version])
  return <Dialog title={`${KIND[kind] ?? kind}, version ${version}`} onClose={onClose} foot={<Btn onClick={onClose}>Close</Btn>}><Err>{err}</Err>{d && <><h3>{d.title}</h3><div style={{ whiteSpace: 'pre-wrap' }}>{d.body}</div></>}</Dialog>
}

