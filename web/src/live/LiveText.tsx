import { useEffect, useRef, useState } from 'react'
import { Lightbulb, Sparkles } from 'lucide-react'
import { Btn } from '../components/ui'
import { onLive, toast, userName, useStore, type PauseReason } from '../store'
import { api, ApiError } from './api'

const PAUSED: Record<PauseReason, string> = { busy: 'the server is busy. The call goes on normally.', engine: 'the speech engine does not answer. The call goes on normally.', off: 'it was switched off for your company.' }
const SUGGEST_EVERY = 20_000

/** Under the agent's call strip, while the call goes on. */
export function CallLiveText() {
  const id = useStore(s => s.call && s.call.state !== 'ended' ? s.call.id : '')
  return id ? <LiveLines key={id} callId={id} mine /> : null
}

/** What both sides said, a few seconds behind. agentId: whose words are "You"; a supervisor sees the agent's name instead. */
export function LiveLines({ callId, agentId, mine }: { callId: string; agentId?: string; mine: boolean }) {
  const t = useStore(s => s.live[callId]), box = useRef<HTMLDivElement>(null), agent = mine ? 'You' : userName(agentId).split(' ')[0]
  useEffect(() => { const b = box.current; if (b) b.scrollTop = b.scrollHeight }, [t?.lines.length])
  if (!t) return null
  return <section className="livetext" aria-label="Live text">
    {t.paused && <p className="livepause" role="status">Live text is paused: {PAUSED[t.paused]}</p>}
    {t.hints.length > 0 && <ul className="livehints" aria-label="Hints">{t.hints.map(h => <li key={h.key} className={h.kind}>{h.kind === 'suggestion' ? <Sparkles size={15} aria-hidden /> : <Lightbulb size={15} aria-hidden />}<span>{h.kind === 'suggestion' && <b>You could say: </b>}{h.text}</span></li>)}</ul>}
    <div className="livelines" ref={box} aria-live="polite">{t.lines.length ? t.lines.map(l => <p key={`${l.who}${l.at}${l.text}`} className={l.who}><b>{l.who === 'customer' ? 'Customer' : agent}</b>{l.text}</p>) : <small>Nothing heard yet.</small>}</div>
    {mine && <Suggest callId={callId} />}
  </section>
}

/** Asks the AI for one short reply. Off where the company has AI or live text off, or has spent today's AI limit; the server checks everything again. */
function Suggest({ callId }: { callId: string }) {
  const on = useStore(s => !!s.company?.liveAi), heard = useStore(s => !!s.live[callId]?.lines.length), off = useStore(s => s.live[callId]?.paused === 'off')
  const [busy, setBusy] = useState(false), [until, setUntil] = useState(0), [, tick] = useState(0), [no, setNo] = useState('')
  useEffect(() => { if (until <= Date.now()) return; const t = setTimeout(() => tick(x => x + 1), until - Date.now() + 50); return () => clearTimeout(t) }, [until])
  const ask = async () => {
    setBusy(true); setUntil(Date.now() + SUGGEST_EVERY)
    try { onLive('live-hint', await api<{ callId: string; id: string; text: string; kind: 'suggestion' }>(`/calls/${callId}/suggest`, {})) }
    catch (e) {
      if (e instanceof ApiError && ['ai-off', 'ai-limit', 'live-off'].includes(e.code)) setNo(e.message); else if (!(e instanceof ApiError && e.code === 'wait')) toast((e as Error).message)
      if (!(e instanceof ApiError) || e.code === 'ai-down') setUntil(0) // the server frees the call's turn when the service was the problem
    } finally { setBusy(false) }
  }
  const wait = until > Date.now(), why = !on ? 'AI answers are off for your company.' : no || (off ? 'Live text is off.' : busy ? '' : wait ? 'You can ask again in a few seconds.' : !heard ? 'Available once something is said.' : '')
  return <div className="row nowrap"><Btn icon={Sparkles} disabled={!on || !!no || off || busy || wait || !heard} onClick={() => void ask()}>{busy ? 'Thinking' : 'Suggest an answer'}</Btn><small>{why}</small></div>
}
