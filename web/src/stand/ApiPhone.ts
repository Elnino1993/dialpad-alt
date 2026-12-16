import JsSIP from 'jssip'
import type { RTCSession, UA } from 'jssip'
import { api, ApiError } from '../live/api'
import { fmtPhone } from '../lib'
import { look, measure, Warning, type Sample } from './linkStats'
import type { DialRequest, LiveCall, PhoneClient, TransferTarget } from '../phone/PhoneClient'

type SessionEvent = Parameters<UA['newRTCSession']>[1]

interface ServerCall { id: string; dir: 'in' | 'out'; customer: string; line: string; state: 'connecting' | 'ringing' | 'notice' | 'active' | 'voicemail' | 'ended'; startedAt: number; answeredAt?: number; recording: boolean; unrecorded?: boolean; status?: string; mine: boolean; onMobile?: boolean; onDesk?: boolean; third?: LiveCall['third']; guest?: boolean; by?: string; news?: string; offer?: boolean; need?: string; intercom?: boolean; room?: LiveCall['room'] }
/** As the server sends it: you is this person's own key in the room, control whether they may change it. */
export interface RoomView { roomId: string; members: { key: string; name: string; host: boolean; muted: boolean; talking: boolean; waiting?: true }[]; locked: boolean; hostIn: boolean; you: string | null; control: boolean }
export interface Link { server: boolean; phone: boolean; error?: string; /** Another tab or computer of this person has the phone. */ elsewhere?: boolean; /** The connection of this person is failing during a call. */ weak?: boolean }
interface Login { uri: string; password: string; server: string; ice: RTCIceServer[] }

export interface PhoneOptions { onPatch?: (p: unknown) => void; onReconnect?: () => void; onMonitor?: (m: { id: string; agentId: string; callId: string; mode: 'listen' | 'whisper' | 'join'; ready: boolean } | null) => void; /** A conference room this person is in, owns or administers changed. */ onRoom?: (r: RoomView) => void; /** Live text, hints and alarms of calls. */ onLive?: (event: string, data: unknown) => void; microphone?: () => string; /** 0 to 1. */ ringVolume?: () => number; describe?: (c: { customer: string; by?: string; intercom?: boolean; offer?: boolean }) => { title: string; body: string } }

/** The real phone: the server owns the call, JsSIP only carries this person's audio. */
export class ApiPhone implements PhoneClient {
  link: Link = { server: false, phone: false }
  phase: ServerCall['state'] | '' = ''
  private call: LiveCall | null = null
  private subs = new Set<(c: LiveCall | null) => void>()
  private ua?: UA
  private session?: RTCSession
  private ice: RTCIceServer[] = []
  private events?: EventSource
  private audio = new Audio()
  private placing = false
  private tab: string = crypto.randomUUID()
  private begun = false
  private watching = false
  private stopped = false
  private retry = 0
  private renew = false
  private relisten = 0
  private monitorId = ''
  /** A room joined from the app: its leg is answered by itself. true while the join is being asked for. */
  private roomLeg: string | true | '' = ''
  private onError: (m: string) => void
  private opts: PhoneOptions
  constructor(onError: (m: string) => void, opts: PhoneOptions = {}) { this.onError = onError; this.opts = opts; this.audio.autoplay = true }

  subscribe(fn: (c: LiveCall | null) => void) { this.subs.add(fn); return () => { this.subs.delete(fn) } }
  private emit() { this.subs.forEach(f => f(this.call)) }
  private setLink(p: Partial<Link>) { this.link = { ...this.link, ...p }; this.emit() }
  get busy() { return this.placing || !!this.monitorId || !!this.roomLeg || (!!this.call && this.call.state !== 'ended') }

  /** No microphone: everything on screen stays up to date, but calls are not sent here. */
  watch(error: string) { this.watching = true; this.link = { server: false, phone: false, error }; this.listen() }
  /** The newest tab takes the phone. It starts after the server has told who has it now. */
  start() {
    this.listen()
    addEventListener('pagehide', () => { navigator.sendBeacon('/api/phone-release', new Blob([JSON.stringify({ tab: this.tab })], { type: 'application/json' })) })
  }
  /** "Use it here" */
  take() { if (!this.busy) void this.connect() }
  private onPhone(m: { tab: string | null; next?: string }) {
    if (this.watching) return
    const first = !this.begun; this.begun = true
    if (m.tab === this.tab) return this.setLink({ elsewhere: false })
    if (first) return void this.connect()
    if (m.tab) return this.release()
    if (this.ua) return void api('/phone-claim', { tab: this.tab }).catch(() => {})
    if (!m.next || m.next === this.tab) void this.connect()
  }
  private release() {
    clearTimeout(this.retry)
    if (this.session && !this.session.isEnded()) return // never cut a conversation; the server refuses to move the phone then anyway
    const ua = this.ua; this.ua = undefined; ua?.stop(); if (this.call && this.call.state !== 'ended') this.call = null
    this.setLink({ phone: false, elsewhere: true, error: undefined })
  }
  private listen() {
    if (this.stopped) return
    const es = this.events = new EventSource('/api/events' + (this.watching ? '' : '?tab=' + this.tab))
    es.onopen = () => { this.setLink({ server: true }); this.opts.onReconnect?.() } // also the first time: something may have happened between loading the page and listening
    es.addEventListener('patch', e => this.opts.onPatch?.(JSON.parse((e as MessageEvent).data)))
    es.onerror = () => {
      this.setLink({ server: false })
      // Browsers give up for good when the proxy answers with an error, for example while the service restarts.
      if (es.readyState === EventSource.CLOSED) { clearTimeout(this.relisten); this.relisten = window.setTimeout(() => this.listen(), 3000) }
    }
    es.addEventListener('phone', e => this.onPhone(JSON.parse((e as MessageEvent).data)))
    es.addEventListener('room', e => { const r = JSON.parse((e as MessageEvent).data) as RoomView; if (!r.you && this.roomLeg && this.roomLeg !== true && this.roomRoom === r.roomId) { this.roomLeg = ''; this.emit() } this.opts.onRoom?.(r) })
    es.addEventListener('monitor', e => { const m = JSON.parse((e as MessageEvent).data); this.monitorId = m?.id ?? ''; this.opts.onMonitor?.(m) })
    // Another tab of the same person has finished with this call.
    es.addEventListener('done', () => { if (this.call?.state === 'ended') { this.call = null; this.emit() } })
    es.addEventListener('call', e => this.onServer(JSON.parse((e as MessageEvent).data)))
    for (const ev of ['live', 'live-paused', 'live-resumed', 'live-hint', 'live-alarm']) es.addEventListener(ev, e => this.opts.onLive?.(ev, JSON.parse((e as MessageEvent).data)))
  }
  stop() { this.stopped = true; clearTimeout(this.retry); clearTimeout(this.relisten); this.events?.close(); this.session?.terminate(); this.ua?.stop() }
  private async connect() {
    if (this.stopped) return
    try {
      const l = await api<Login>('/phone-login', { tab: this.tab })
      if (this.stopped) return
      this.ua?.stop(); this.setLink({ elsewhere: false })
      this.ice = l.ice
      const socket = new JsSIP.WebSocketInterface(l.server); socket.via_transport = 'ws' // Caddy adds TLS; FreeSWITCH itself sees a plain socket
      const ua = this.ua = new JsSIP.UA({ sockets: [socket], uri: l.uri, password: l.password, register: true, register_expires: 120, session_timers: false, user_agent: 'Switchyard' })
      const mine = (p: Partial<Link>) => { if (this.ua === ua) this.setLink(p) } // an old phone that is shutting down must not change the picture
      ua.on('registered', () => mine({ phone: true, error: undefined }))
      ua.on('unregistered', () => mine({ phone: false }))
      ua.on('disconnected', () => mine({ phone: false }))
      // The login expires after 12 hours or a server restart, so fetch a new one instead of retrying the old password.
      // Never during a conversation: stopping JsSIP would hang up on the customer.
      ua.on('registrationFailed', () => { if (this.ua !== ua) return; this.setLink({ phone: false }); if (this.session) this.renew = true; else this.reconnect() })
      ua.on('newRTCSession', (e: SessionEvent) => this.onSession(e))
      ua.start()
    } catch (e) { if (e instanceof ApiError && e.code === 'elsewhere') return this.setLink({ phone: false, elsewhere: true }); this.setLink({ phone: false, error: (e as Error).message }); this.later() }
  }
  private reconnect() { this.renew = false; const ua = this.ua; this.ua = undefined; ua?.stop(); this.later() }
  private later() { if (!this.stopped) { clearTimeout(this.retry); this.retry = window.setTimeout(() => void this.connect(), 5000) } }

  private onSession(e: SessionEvent) {
    const s = e.session, id = e.request.getHeader('X-Switchyard-Call')
    if (s.direction !== 'incoming' || !id || (this.session && !this.session.isEnded())) return s.terminate({ status_code: 486 })
    this.session = s
    const attach = (pc: RTCPeerConnection) => pc.addEventListener('track', t => { this.audio.srcObject = t.streams[0] ?? new MediaStream([t.track]); this.audio.play().catch(() => this.onError('The browser blocked sound. Click anywhere on the page.')) })
    let pc: RTCPeerConnection | undefined
    s.on('peerconnection', (p: { peerconnection: RTCPeerConnection }) => { pc = p.peerconnection; attach(pc) })
    const monitor = this.monitorId === id || (!!this.roomLeg && (this.roomLeg === true || this.roomLeg === id)) // a supervisor listening in, or someone in a room, is warned too, but the call is not theirs to report
    s.on('confirmed', () => { if (pc) this.measuring(pc, String(id), s, !monitor) })
    s.on('getusermediafailed', () => { this.onError('No access to the microphone. Allow it in the address bar.'); if (this.call) void api(`/calls/${this.call.id}/hangup`, {}).catch(() => {}); if (this.roomLeg) void this.leaveRoom(this.roomRoom).catch(() => {}) })
    const gone = () => { if (this.session !== s) return; this.session = undefined; if (this.renew) this.reconnect() }
    s.on('ended', gone); s.on('failed', gone)
    // A call this person has just placed is answered at once; a customer's call waits for a click.
    if (e.request.getHeader('X-Switchyard-Answer') === 'auto' && (this.placing || this.call?.id === id || this.monitorId === id || this.roomLeg === true || this.roomLeg === id)) this.openSound()
  }
  /** Looks at what the browser receives every 2 seconds while the call lasts, warns when it is bad, and reports it once at the end. */
  private measuring(pc: RTCPeerConnection, id: string, s: RTCSession, report: boolean) {
    const all: Sample[] = [], warning = new Warning(); let busy = false
    const tick = async () => {
      if (busy) return; busy = true
      try {
        const now = Date.now(), one = await look(pc, now)
        if (one) { all.push(one); if (all.length > 1800) all.splice(1, 1) } // the first look stays, so the loss still counts from the start of a long call
        const weak = warning.tick(one, now); if (weak !== !!this.link.weak && this.session === s) this.setLink({ weak })
      } finally { busy = false }
    }
    const timer = setInterval(() => void tick(), 2000)
    const end = () => {
      clearInterval(timer); if (this.link.weak) this.setLink({ weak: false })
      const m = measure(all); if (!report || m.lossPct === null) return
      void api(`/calls/${id}/quality`, { lossPct: m.lossPct, ...(m.jitterMs === null ? {} : { jitterMs: m.jitterMs }), ...(m.rttMs === null ? {} : { rttMs: m.rttMs }) }).catch(() => {})
    }
    s.on('ended', end); s.on('failed', end)
  }
  private openSound() {
    if (this.session?.direction === 'incoming' && !this.session.isEstablished() && !this.session.isInProgress()) return
    this.session?.answer({ mediaConstraints: { audio: { ...(this.opts.microphone?.() ? { deviceId: { ideal: this.opts.microphone() } } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false }, pcConfig: { iceServers: this.ice } })
  }
  private onServer(c: ServerCall | null) {
    if (!c) { this.bell?.stop(); this.bell = undefined; if (this.call && this.call.state !== 'ended') { this.call = { ...this.call, state: 'ended', endedAt: Date.now(), endedBy: 'interrupted' }; this.emit() } return }
    if (c.state === 'ended' && this.call?.id !== c.id) return
    if ((this.link.elsewhere || this.watching) && c.state !== 'ended') return // shown only where it can be answered
    const old = this.call?.id === c.id ? this.call : undefined
    if (c.news) this.onError(c.news)
    this.phase = c.state
    if (c.state === 'ended' && ((c.dir === 'in' && !c.mine) || c.intercom || c.status === 'parked')) this.call = null // someone else answered, or the caller gave up
    else this.call = { id: c.id, number: c.customer, name: c.intercom ? '' : c.customer === 'anonymous' ? 'Hidden number' : fmtPhone(c.customer), dir: c.dir, line: c.line, startedAt: c.startedAt, connectedAt: c.answeredAt ?? old?.connectedAt, muted: old?.muted ?? false, digits: old?.digits ?? '', recording: c.recording, unrecorded: c.unrecorded, phase: c.state, onMobile: c.onMobile, onDesk: c.onDesk, third: c.third, guest: c.guest, by: c.by, offer: c.offer, need: c.need, intercom: c.intercom, room: c.room,
      state: c.state === 'ended' ? 'ended' : c.state === 'active' ? (old?.state === 'held' ? 'held' : 'active') : c.dir === 'in' && !c.mine ? 'ringing-in' : 'dialing', endedAt: c.state === 'ended' ? Date.now() : undefined, endedBy: c.status }
    this.emit(); this.ring(c)
  }
  private bell?: { stop(): void; id: string }
  /** Two short tones like a desk phone, and a message from the system when the window is not in front. */
  private ring(c: ServerCall) {
    const on = this.call?.state === 'ringing-in' && !this.placing; if (!on || this.bell?.id !== this.call?.id) { this.bell?.stop(); this.bell = undefined } if (!on || this.bell) return
    const id = this.call!.id, ctx = new AudioContext(), out = ctx.createGain(); out.gain.value = 0; out.connect(ctx.destination); for (const hz of [440, 480]) { const o = ctx.createOscillator(); o.frequency.value = hz; o.connect(out); o.start() }
    const beat = () => { const t = ctx.currentTime; for (const [a, b] of [[0, .4], [.6, 1]]) { out.gain.setValueAtTime(this.opts.ringVolume?.() ?? .12, t + a); out.gain.setValueAtTime(0, t + b) } }; beat(); const timer = setInterval(beat, 3000)
    let note: Notification | undefined; if (document.hidden || !document.hasFocus()) { const text = this.opts.describe?.(c) ?? { title: 'Incoming call', body: this.call!.name }; if (typeof Notification !== 'undefined' && Notification.permission === 'granted') { note = new Notification(text.title, { body: text.body, tag: 'call', requireInteraction: true }); note.onclick = () => { window.focus(); note?.close() } } }
    this.bell = { id, stop: () => { clearInterval(timer); void ctx.close(); note?.close() } }
  }
  private post(path: string, body: unknown = {}) { if (this.call) void api(`/calls/${this.call.id}${path}`, body).catch(e => { if (e.code !== 'gone') this.onError(e.message) }) }

  dial(r: DialRequest & { overrideReason?: string }) { return this.place(r) }
  async place(r: { number: string; line?: string; overrideReason?: string }) {
    if (this.busy) return
    this.placing = true; this.call = null; this.emit()
    try { this.onServer(await api<ServerCall>('/calls', { to: r.number, ...(r.line ? { from: r.line } : {}), ...(r.overrideReason ? { overrideReason: r.overrideReason } : {}) })) } finally { this.placing = false; this.emit() }
  }
  async addToCall(to: TransferTarget) { if (this.call) await api(`/calls/${this.call.id}/room`, to.userId ? { userId: to.userId } : { phone: to.phone }) }
  async roomMember(key: string, what: 'remove' | 'mute' | 'unmute') { if (this.call) await api(`/calls/${this.call.id}/room/${key}/${what}`, {}) }
  async park() { const { slot } = await api<{ slot: number }>(`/calls/${this.call!.id}/park`, {}); return slot }
  async pickUp(id: string) { if (this.busy) return; await api(`/calls/${id}/pick-up`, {}) }
  async callColleague(userId: string) {
    if (this.busy) return; this.placing = true; this.call = null; this.emit()
    try { this.onServer(await api<ServerCall>('/colleague', { userId })) } finally { this.placing = false; this.emit() }
  }
  private roomRoom = ''
  /** Joins a conference room: the server rings this browser, which answers by itself. */
  async joinRoom(roomId: string) {
    if (this.busy) throw new Error('Finish the current call first.')
    if (!this.link.phone) throw new Error('Your phone is not connected here.')
    this.roomLeg = true; this.roomRoom = roomId; this.emit()
    try { this.roomLeg = (await api<{ id: string }>(`/rooms/${roomId}/join`, {})).id } catch (e) { this.roomLeg = ''; throw e } finally { this.emit() }
  }
  async leaveRoom(roomId: string) { await api(`/rooms/${roomId}/leave`, {}); if (this.roomRoom === roomId) { this.roomLeg = ''; this.emit() } }
  answer() { this.openSound() }
  hangup() { this.post('/hangup') }
  setMuted(v: boolean) { if (!this.call || !this.session) return; if (v) this.session.mute({ audio: true }); else this.session.unmute({ audio: true }); this.call = { ...this.call, muted: v }; this.emit() }
  setHeld(v: boolean) { if (!this.call || !this.session) return; if (v ? this.session.hold() : this.session.unhold()) { this.call = { ...this.call, state: v ? 'held' : 'active' }; this.emit() } else this.onError('Hold did not work. Try again.') }
  setRecording(v: boolean) { this.post('/recording', { paused: !v }) }
  sendDigit(d: string) { if (!this.call || !this.session) return; this.session.sendDTMF(d, { transportType: JsSIP.C.DTMF_TRANSPORT.RFC2833 }); this.call = { ...this.call, digits: this.call.digits + d }; this.emit() }
  async transfer(to: TransferTarget) { if (this.call) await api(`/calls/${this.call.id}/transfer`, to.userId ? { userId: to.userId } : { deptId: to.deptId }) }
  async dropVoicemail() { if (this.call) await api(`/calls/${this.call.id}/voicemail-drop`, {}) }
  async bringIn(to: TransferTarget) { if (this.call) await api(`/calls/${this.call.id}/third`, to.userId ? { userId: to.userId } : { phone: to.phone }) }
  async third(what: 'back' | 'together' | 'hand-over') { if (this.call) await api(`/calls/${this.call.id}/third/${what}`, {}) }
  /** Closes the finished call and tells the server this person can take the next one. */
  clear() { if (!this.busy) { if (this.call) void api('/wrap-up/done', {}).catch(() => {}); this.call = null; this.phase = ''; this.emit() } }
}
