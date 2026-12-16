/**
 * The only door between the UI and telephony.
 * Today: MockPhone. Later: a client backed by our call service and JsSIP → FreeSWITCH.
 * Screens must never import a SIP or carrier SDK directly.
 */
export type CallState = 'ringing-in' | 'dialing' | 'active' | 'held' | 'ended'
export interface LiveCall {
  /** The person took this call on their mobile, so microphone buttons here do nothing. */
  onMobile?: boolean
  /** The person talks on their desk phone; the app only shows and steers the call. */
  onDesk?: boolean
  /** Someone brought into this call. */
  third?: { userId?: string; phone?: string; name: string; state: 'ringing' | 'talking' | 'together' }
  /** A colleague brought this person in and still owns the call. */
  guest?: boolean; by?: string
  /** A promised call back, offered to this person. The customer is dialled after they take it. */
  offer?: boolean
  /** What the caller asked for, for example Spanish. */
  need?: string
  /** A colleague on the other end, no customer. */
  intercom?: boolean
  /** Everyone else in a group call, besides the customer and the owner of the call. */
  room?: { key: string; userId?: string; phone?: string; name: string; state: 'ringing' | 'in'; muted: boolean }[]
  id: string; number: string; name: string; contactId?: string; dir: 'in' | 'out'; line: string; deptId?: string; state: CallState; startedAt: number; connectedAt?: number; endedAt?: number; muted: boolean; recording: boolean; /** The company does not record this call. */ unrecorded?: boolean; digits: string; endedBy?: string; phase?: string }
export interface DialRequest { number: string; name: string; contactId?: string; line: string; deptId?: string; overrideReason?: string }
export interface TransferTarget { name: string; userId?: string; deptId?: string; phone?: string }
export interface PhoneClient {
  readonly busy: boolean
  subscribe(fn: (c: LiveCall | null) => void): () => void
  /** May reject with a refusal from the server, such as calling hours. */
  dial(r: DialRequest): void | Promise<void>
  answer(): void
  hangup(reason?: string): void
  setMuted(v: boolean): void
  setHeld(v: boolean): void
  setRecording(v: boolean): void
  sendDigit(d: string): void
  transfer(target: TransferTarget): void | Promise<void>
  dropVoicemail(): void | Promise<void>
  /** Ask someone while the customer waits, then go back, talk together or hand over. Only in live mode. */
  bringIn?(target: TransferTarget): Promise<void>
  third?(what: 'back' | 'together' | 'hand-over'): Promise<void>
  /** Leaves the customer on hold where any colleague can pick the call up. Returns the place. Only in live mode. */
  park?(): Promise<number>
  /** Brings someone straight into the conversation. Only in live mode. */
  addToCall?(target: TransferTarget): Promise<void>
  roomMember?(key: string, what: 'remove' | 'mute' | 'unmute'): Promise<void>
  pickUp?(id: string): Promise<void>
  callColleague?(userId: string): Promise<void>
  clear(): void
}
export class MockPhone implements PhoneClient {
  private call: LiveCall | null = null
  private subs = new Set<(c: LiveCall | null) => void>()
  private timer = 0
  subscribe(fn: (c: LiveCall | null) => void) { this.subs.add(fn); return () => { this.subs.delete(fn) } }
  private set(c: LiveCall | null) { this.call = c; this.subs.forEach(f => f(c)) }
  private patch(p: Partial<LiveCall>) { if (this.call && this.call.state !== 'ended') this.set({ ...this.call, ...p }) }
  get busy() { return !!this.call && this.call.state !== 'ended' }
  private make(r: DialRequest, dir: 'in' | 'out', state: CallState): LiveCall { return { id: 'live' + Date.now(), ...r, dir, state, startedAt: Date.now(), muted: false, recording: false, digits: '' } }
  dial(r: DialRequest) { if (this.busy) return; this.set(this.make(r, 'out', 'dialing')); this.timer = window.setTimeout(() => this.patch({ state: 'active', connectedAt: Date.now(), recording: true }), 2200) }
  /** Demo only: pretend the carrier delivered a call. */
  simulateIncoming(r: DialRequest) { if (this.busy) return; this.set(this.make(r, 'in', 'ringing-in')); this.timer = window.setTimeout(() => { if (this.call?.state === 'ringing-in') this.hangup('missed') }, 25_000) }
  answer() { clearTimeout(this.timer); this.patch({ state: 'active', connectedAt: Date.now(), recording: true }) }
  hangup(reason = 'you') { clearTimeout(this.timer); this.patch({ state: 'ended', endedAt: Date.now(), recording: false, endedBy: reason }) }
  setMuted(muted: boolean) { this.patch({ muted }) }
  setHeld(v: boolean) { this.patch({ state: v ? 'held' : 'active' }) }
  setRecording(recording: boolean) { this.patch({ recording }) }
  sendDigit(d: string) { if (this.call) this.patch({ digits: this.call.digits + d }) }
  transfer(_target: TransferTarget) { this.hangup('transfer') }
  dropVoicemail() { this.hangup('voicemail') }
  clear() { if (!this.busy) this.set(null) }
}
export let phone: PhoneClient = new MockPhone()
export const usePhoneClient = (p: PhoneClient) => { phone = p }
