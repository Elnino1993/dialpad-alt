import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import type { Db, Query, Row } from './db.ts'
import type { Esl, Headers, InboundCall } from './esl.ts'
import { contactName, ensureContact, trackCallback } from './crm.ts'
import { cost, destination, isEmergency, isOpen, normalize, refuse, type Hours, type Refusal } from './rules.ts'
import { clockOf } from './tasks.ts'
import { Digits, type Dialed } from './digits.ts'

// The company switch, the billing hold and a pause by the operator all stop outgoing calls. Incoming calls do not use it.
const CAN_CALL = 'calling_enabled and not billing_hold and suspended_at is null'
import { deskUser, deviceOf } from './devices.ts'
import { DEFAULT_TEXT, type Speak } from './voice.ts'
import { parseLeg, saveLeg, type Side } from './quality.ts'
import type { Status } from './watch.ts'
import type { LiveAudio } from './live/audio.ts'
import { checkPin } from './rooms.ts'
import { blfToken, isBlfToken, Lamps, type Lamp, type LampStates } from './blf.ts'

export interface Config { sipDomain: string; soundsDir: string; recordingsDir: string; maxCallSeconds: number; speak: Speak; menuWait?: number; digitWait?: number; queueTick?: number; /** When a parked customer rings back. */ parkBack?: number; /** Shorter calls are not rated. */ surveyAfter?: number; /** How long a caller on the rooms line may take for a room code or a PIN. */ roomWait?: number; /** The most people in one room (ROOMS_MAX_MEMBERS). */ roomMax?: number; /** DIRECTORY_SECRET: makes the presence ids of the lamps on desk phones. Without it no lamp is lit. */ blfSecret?: string; /** At most how often a phone watching an unknown id makes the lamps read everyone's ids again, in ms. */ lampReload?: number }
export type LiveState = 'connecting' | 'queued' | 'ringing' | 'notice' | 'active' | 'voicemail' | 'parked'
interface Live {
  id: string; tenantId: string; dir: 'in' | 'out'; customer: string; line: string; carrier: string; state: LiveState; startedAt: number; answeredAt?: number
  userId?: string; agentUuid?: string; customerUuid: string; legs: Map<string, string>; over: boolean; recording: boolean; /** Live text hears this call: FreeSWITCH streams its audio to the core. */ stream?: boolean; /** Live text must not hear the call now (recording paused, on hold), even while its stream is still starting. */ streamPaused?: boolean; /** The company switched live text off during this call. */ liveOff?: boolean; /** Decided when the call starts and only ever turns off: nothing is recorded and no notice is played. */ record: boolean; recordFile?: string; voicemailAt?: number
  /** A person's mobile that is being rung or is in use, and since when it costs money. */
  mobile?: { userId: string; uuid: string }; mobileAt?: number; onMobile?: boolean
  /** A colleague or an outside number that was brought into this call. */
  third?: Third; extraCost: number; news?: string
  /** A call back that is offered to people like an incoming call. Once someone takes it, it is an ordinary outgoing call. */
  offer?: boolean
  /** What the person who answers should know, for example Spanish. */
  need?: string
  /** A group call: everyone talks in a conference room. The customer and the owner of the call are not in this list. */
  room?: { name: string; members: Member[] }
  /** A caller on the rooms line: never routed, forwarded or turned into a callback. roomId: the room it was let into. */
  roomCall?: boolean; roomId?: string
  /** A person of the company who joined a room from the app: their browser phone is this call's only leg (customerUuid). It has no calls row. */
  appUser?: string
}
/** A conference room in use: everyone let in, also those still hearing the notice or waiting for the host. */
interface RoomRun { id: string; tenantId: string; ownerId: string; name: string; record: boolean; waitForHost: boolean; members: Map<string, RoomMember>; hostSeen: boolean; locked: boolean; recording?: RoomRecording; /** Ends the meeting at its time limit. */ timer?: NodeJS.Timeout; /** The meeting is being ended for everyone: it never opens again. */ ending?: boolean }
/** key: what screens use to point at a member. name: a person's name, or only the last four digits of a caller's number. */
interface RoomMember { c: Live; host: boolean; inside: boolean; key: string; name: string; muted: boolean; talking: boolean }
/** What the people of a room see: everyone in it and who may change it. you: this person's own key when they are in it; control: whether they may mute, remove, lock or end. */
export interface RoomView { roomId: string; members: { key: string; name: string; host: boolean; muted: boolean; talking: boolean; waiting?: true }[]; locked: boolean; hostIn: boolean; you: string | null; control: boolean }
export type RoomAction = 'mute' | 'unmute' | 'mute-others' | 'remove' | 'lock' | 'unlock' | 'end'
const masked = (phone: string) => /\d{4}$/.test(phone) ? '…' + phone.slice(-4) : 'Hidden number'
/** ready: the id of its room_recordings row once it started, or null when it did not. */
interface RoomRecording { rel: string; at: number; ready: Promise<string | null> }
/** What a caller on the rooms line has typed and not used yet. */
interface Pad { buf: string; last: number; gone: boolean; speaking: boolean; wake(): void; close(): void }
/** Rooms of one company in use at once; failed tries of one calling number within an hour; wrong PINs for one room within an hour before it is locked. */
const ROOMS_AT_ONCE = 3, CALLER_TRIES = 6, ROOM_TRIES = 10
/** Someone added to a group call. key is what screens use to point at them. */
interface Member { key: string; uuid: string; userId?: string; phone?: string; name: string; state: 'ringing' | 'in'; muted: boolean; answeredAt?: number }
export interface MemberView { key: string; userId?: string; phone?: string; name: string; state: Member['state']; muted: boolean }
/** The owner of the call, the customer and up to five more. More voices than that cannot be followed anyway. */
const ROOM_MAX = 5
/** Which call and whose side a leg is, for its sound quality when it closes. */
interface LegRef { tenantId: string; callId: string; side: Side; userId?: string }
interface Third { userId?: string; phone?: string; name: string; uuid: string; state: 'ringing' | 'talking' | 'together'; stopMusic: () => Promise<unknown>; answeredAt?: number }
/** later: the customer hung up and keeps the place; we call them when it is their turn. */
interface Waiting { c: Live; dept: string; since: number; ringing: boolean; later?: boolean; /** The waiting time is over: better anybody than voicemail. */ anyone?: boolean; /** Whether this person may take this caller right now. */ wants(userId: string): boolean }
/** On hold where every colleague can pick it up. */
interface Parked { c: Live; slot: number; by: string; since: number; dept: string | null; ringing: boolean; stop: () => Promise<unknown> }
export interface ParkedView { id: string; slot: number; customer: string; by: string; since: number; ringing: boolean }
/** Two colleagues talking. Not recorded and not kept anywhere. */
interface Intercom { id: string; tenantId: string; from: string; to: string; names: Record<string, string>; a: string; b: string; startedAt: number; answeredAt?: number }
export interface WaitingView { id: string; deptId: string; customer: string; since: number; later: boolean }
type RingMode = 'all' | 'idle' | 'order' | 'turn'
interface Line { id: string; record: boolean; ring: number; open: boolean; greeting: string; missedTo: string | null; mobile: string | null; mobileMode: 'off' | 'missed' | 'both' }
interface Monitor { id: string; tenantId: string; userId: string; uuid: string; agentId: string; callId: string; mode: MonitorMode; ready: boolean }
export type MonitorMode = 'listen' | 'whisper' | 'join'
export interface MonitorView { id: string; agentId: string; callId: string; mode: MonitorMode; ready: boolean }
/** Keys understood by FreeSWITCH's eavesdrop when it is attached to the agent's leg: 0 silent, 2 only the agent hears, 3 everyone hears. */
const MODE_KEY: Record<MonitorMode, string> = { listen: '0', whisper: '2', join: '3' }
interface Desk { id: string; later: boolean; areas: { codes: string[]; deptId: string }[]; ring: number; mode: RingMode; wait: number; waitText: string; members: string[]; lastCall: Map<string, number>; hours: Hours; closedTo: string | null; greeting: string; closedText: string; menuText: string; menu: { key: string; deptId: string | null; skill?: string }[]; record: boolean; open: boolean; skills: Map<string, string[]>; skillWait: number | null }
export interface CallView { id: string; dir: 'in' | 'out'; customer: string; line: string; state: LiveState | 'ended'; startedAt: number; answeredAt?: number; recording: boolean; /** The company chose not to record this call. */ unrecorded?: true; status?: string; mine: boolean; onMobile?: boolean; third?: { userId?: string; phone?: string; name: string; state: Third['state'] }; /** A promised call back: the customer is dialled after someone takes it. */ offer?: boolean; /** This person was only brought in by someone else. */ guest?: boolean; by?: string; news?: string; need?: string; /** The person talks on their desk phone, so the microphone buttons of the app do nothing. */ onDesk?: boolean; /** A colleague on the other end, no customer. */ intercom?: boolean; /** Everyone else in a group call. */ room?: MemberView[] }
export class CallError extends Error { refusal: Refusal; constructor(refusal: Refusal) { super(refusal.message); this.refusal = refusal } }

export const sipUser = (userId: string) => 'u' + userId.replace(/-/g, '')
const GATEWAYS = new Set(['bulkvs', 'telnyx'])
const RINGBACK = 'tone_stream://%(2000,4000,440,480);loops=-1'
const causeOf = (reply: string) => /-ERR\s+([A-Z_]+)/.exec(reply)?.[1] ?? 'UNKNOWN'

const firstTrue = (all: Promise<boolean>[]) => new Promise<boolean>((ok, no) => { let left = all.length; for (const p of all) p.then(x => { if (x || !--left) ok(x) }, no) })

/**
 * Owns every call. FreeSWITCH only runs primitives: originate, play, record, bridge, hang up.
 * Both directions work the same way: park two legs, play the recording notice to the customer, then bridge.
 */
export class Calls extends EventEmitter {
  private live = new Map<string, Live>()
  private byLeg = new Map<string, string>()
  /** Legs that left their call but have not closed yet: the call and side they had. */
  private gone = new Map<string, { ref: LegRef; timer: NodeJS.Timeout }>()
  private monitors = new Map<string, Monitor>()
  private online: (userId: string) => boolean = () => false
  private present: (userId: string) => boolean = u => this.online(u)
  private queue: Waiting[] = []
  private lastCall = new Map<string, number>()
  private parked: Parked[] = []
  private intercoms = new Map<string, Intercom>()
  /** Desk phones that are signed in, by person; and the legs that ring one. */
  private desks = new Map<string, string>()
  private deskLegs = new Set<string>()
  /** Where each person wants calls: only people with a desk phone have a choice. */
  private ringOn = new Map<string, string>()
  /** A second leg that rings at the same time: the desk phone next to the app. */
  private alt = new Map<string, string>()
  private app: (userId: string) => boolean = () => true
  /** Who was rung last in departments that ring strictly in turn. */
  private turn = new Map<string, string>()
  /** Conference rooms in use, by room. */
  private rooms = new Map<string, RoomRun>()
  private db: Db
  private esl: Esl
  private cfg: Config
  private audio?: Pick<LiveAudio, 'open' | 'pause' | 'end'>
  readonly lamps?: Lamps
  private unhook: (() => void)[] = []
  /** Stops listening to FreeSWITCH and stops the lamps. Calls in progress are left as they are. */
  stop() { for (const f of this.unhook.splice(0)) f(); this.lamps?.stop() }

  constructor(db: Db, esl: Esl, cfg: Config) {
    super()
    this.db = db; this.esl = esl; this.cfg = cfg
    if (cfg.blfSecret) this.lamps = new Lamps(this, esl, db, { secret: cfg.blfSecret, domain: cfg.sipDomain, reload: cfg.lampReload }, () => this.lampStates())
    const on = (name: string, fn: (...a: any[]) => void) => { esl.on(name, fn); this.unhook.push(() => esl.off(name, fn)) }
    on('event', (e: Headers) => { if (e['Event-Name'] === 'CHANNEL_HANGUP_COMPLETE') { this.measure(e); this.onHangup(e['Unique-ID'], e['Hangup-Cause'] ?? ''); this.closedLeg(e['Unique-ID']); for (const m of this.monitors.values()) if (m.uuid === e['Unique-ID']) this.endMonitor(m); for (const i of this.intercoms.values()) if (i.a === e['Unique-ID'] || (i.b === e['Unique-ID'] && i.answeredAt)) this.endIntercom(i) } })
    on('up', () => { void this.reconcile().catch(e => console.error('reconcile:', e.message)); void this.loadDesks() })
    on('event', (e: Headers) => { if (e['Event-Name'] === 'CUSTOM' && e['Event-Subclass'] === 'conference::maintenance') this.roomTalk(e) })
    on('event', (e: Headers) => { if (e['Event-Name'] !== 'CUSTOM' || e['profile-name'] !== 'phones') return; const id = deviceOf(e['from-user'] ?? e['user'] ?? ''); if (id) void this.deskEvent(id, e['Event-Subclass'] === 'sofia::register').catch(err => console.error('desk phone:', err.message)) })
  }

  setLiveAudio(a: Pick<LiveAudio, 'open' | 'pause' | 'end'>) { this.audio = a }
  // ---------- live text: it hears a call only while the call is recorded
  private async streamStart(c: Live) {
    const url = await this.audio?.open(c.tenantId, c.id); if (!url) return
    // A recording paused meanwhile only pauses the stream: it starts paused and resumes with the recording.
    if (c.over || c.liveOff) return this.audio!.end(c.id)
    if (c.streamPaused) this.audio!.pause(c.id, true)
    const r = await this.quiet(`uuid_audio_stream ${c.customerUuid} start ${url} stereo 16k`)
    if (!r.startsWith('+OK')) { console.error('live text: the stream did not start, is mod_audio_stream loaded?', r.trim()); return this.audio!.end(c.id) } // the call goes on without it
    c.stream = true
    if (c.over || c.liveOff) await this.streamStop(c); else if (c.streamPaused) await this.quiet(`uuid_audio_stream ${c.customerUuid} pause`) // paused or put on hold while it started
  }
  /** Noted at once and paused in the core first, so nothing that FreeSWITCH still sends is used, even while the stream is starting. */
  private async streamPause(c: Live, paused: boolean) { c.streamPaused = paused; this.audio?.pause(c.id, paused); if (c.stream) await this.quiet(`uuid_audio_stream ${c.customerUuid} ${paused ? 'pause' : 'resume'}`) }
  /** The company switched live text off: every stream it has ends now, the calls go on. Its people see live text as off. */
  async stopLiveText(tenantId: string) {
    for (const c of [...this.live.values()]) if (c.tenantId === tenantId && !c.over) { c.liveOff = true; if (c.state === 'active') this.emit('live', c.id, 'live-paused', { callId: c.id, reason: 'off' }); await this.streamStop(c) }
  }
  private async streamStop(c: Live) { this.audio?.end(c.id); if (!c.stream) return; c.stream = false; await this.quiet(`uuid_audio_stream ${c.customerUuid} stop`) }

  // ---------- desk phones
  hasDesk(userId: string) { return this.desks.has(userId) }
  setApp(fn: (userId: string) => boolean) { this.app = fn }
  async setRingOn(userId: string, mode: string) { this.ringOn.set(userId, mode) }
  /** Whether a person can be rung at all, given where they want their calls. */
  canRing(userId: string, appUp: boolean) { const m = this.ringOn.get(userId) ?? 'auto', desk = this.desks.has(userId); return m === 'app' ? appUp : m === 'desk' ? desk : appUp || desk }
  deskOnline(deviceId: string) { return [...this.desks.values()].includes(deviceId) }
  private async deskEvent(deviceId: string, up: boolean) {
    const d = up ? (await this.db.system('select * from device_login($1)', [deviceId]))[0] : undefined
    for (const [u, dev] of this.desks) if (dev === deviceId) { this.desks.delete(u); this.emit('desk', d?.tenant_id ?? '', u) }
    if (d?.user_id) { this.desks.set(d.user_id, deviceId); this.ringOn.set(d.user_id, d.ring_on); this.emit('desk', d.tenant_id, d.user_id) }
  }
  /** The phone was given to someone else, removed or got a new password: it has to sign in again. */
  async deskChanged(deviceId: string) { await this.deskEvent(deviceId, false); await this.quiet(`sofia profile phones flush_inbound_reg ${deskUser(deviceId)}@${this.cfg.sipDomain} reboot`) }
  /** After a restart FreeSWITCH still knows which phones are signed in. */
  private async loadDesks() { const r = await this.quiet('sofia status profile phones reg'); for (const m of r.matchAll(/User:\s+(d[0-9a-f]{32})@/g)) { const id = deviceOf(m[1]); if (id) await this.deskEvent(id, true).catch(() => {}) } }

  /** Who can take calls right now: signed in, browser open, not away. */
  setOnline(fn: (userId: string) => boolean) { this.online = fn }
  /** Who is at work, even if they are finishing a call. Nobody should wait for people who went home. */
  setPresent(fn: (userId: string) => boolean) { this.present = fn }
  waiting(tenantId: string): WaitingView[] { return this.queue.filter(w => w.c.tenantId === tenantId && !w.ringing).map(w => ({ id: w.c.id, deptId: w.dept, customer: w.c.customer, since: w.since, later: !!w.later })) }
  private involves(c: Live, userId: string) { return c.userId === userId || c.appUser === userId || c.legs.has(userId) || c.mobile?.userId === userId || c.third?.userId === userId || !!c.room?.members.some(m => m.userId === userId) }
  private ofUser(userId: string) { for (const c of this.live.values()) if (this.involves(c, userId)) return c; return undefined }
  private intercomOf(userId: string) { for (const i of this.intercoms.values()) if (i.from === userId || i.to === userId) return i; return undefined }
  busy(userId: string) { return !!this.ofUser(userId) || this.monitors.has(userId) || !!this.intercomOf(userId) }
  current(userId: string): CallView | null { const i = this.intercomOf(userId); if (i) return this.intercomView(i, userId); const c = this.ofUser(userId); return c && (c.userId === userId || c.legs.has(userId) || c.third?.userId === userId || c.room?.members.some(m => m.userId === userId)) ? this.view(c, userId) : null }

  /** Everyone whose lamp is lit: ringing where they could take the call from a lamp key (desk phone or browser), or on a call on any device. Everyone else is free; a call that rings only their mobile is not shown. */
  lampStates(): LampStates {
    const out: LampStates = new Map(), rank = { idle: 0, ringing: 1, busy: 2 }
    const put = (userId: string | undefined, tenantId: string, lamp: Lamp) => { if (userId && rank[lamp] > rank[out.get(userId)?.lamp ?? 'idle']) out.set(userId, { tenantId, lamp }) }
    for (const c of this.live.values()) {
      if (c.over) continue
      put(c.userId, c.tenantId, 'busy'); put(c.appUser, c.tenantId, 'busy')
      if (!c.userId) for (const u of c.legs.keys()) put(u, c.tenantId, 'ringing')
      put(c.third?.userId, c.tenantId, c.third?.state === 'ringing' ? 'ringing' : 'busy')
      for (const m of c.room?.members ?? []) put(m.userId, c.tenantId, m.state === 'ringing' ? 'ringing' : 'busy')
    }
    for (const i of this.intercoms.values()) { put(i.from, i.tenantId, 'busy'); put(i.to, i.tenantId, i.answeredAt ? 'busy' : 'ringing') }
    for (const m of this.monitors.values()) put(m.userId, m.tenantId, 'busy')
    return out
  }

  private view(c: Live, userId: string, status?: string): CallView {
    const room = c.room?.members.map(m => ({ key: m.key, userId: m.userId, phone: m.phone, name: m.name, state: m.state, muted: m.muted })), guest = c.room?.members.find(m => m.userId === userId)
    if (guest && c.userId !== userId) return { id: c.id, dir: 'in', customer: c.customer, line: c.line, state: status ? 'ended' : guest.state === 'ringing' ? 'ringing' : 'active', startedAt: c.startedAt, answeredAt: guest.answeredAt, recording: c.recording, status, mine: false, guest: true, by: c.userId, room }
    if (c.third?.userId === userId && c.userId !== userId) return { id: c.id, dir: 'in', customer: c.customer, line: c.line, state: status ? 'ended' : c.third.state === 'ringing' ? 'ringing' : 'active', startedAt: c.startedAt, answeredAt: c.third.answeredAt, recording: c.recording, status, mine: false, guest: true, by: c.userId }
    return { id: c.id, dir: c.offer && c.userId !== userId ? 'in' : c.dir, ...(c.offer ? { offer: true } : {}), customer: c.customer, line: c.line, state: status ? 'ended' : c.state, startedAt: c.startedAt, answeredAt: c.answeredAt, recording: c.recording, ...(c.record ? {} : { unrecorded: true as const }), status, mine: c.userId === userId, ...(c.onMobile ? { onMobile: true } : {}), ...(c.agentUuid && this.deskLegs.has(c.agentUuid) && c.userId === userId ? { onDesk: true } : {}), ...(c.third ? { third: { userId: c.third.userId, phone: c.third.phone, name: c.third.name, state: c.third.state } } : {}), ...(c.news ? { news: c.news } : {}), ...(c.need ? { need: c.need } : {}), ...(room ? { room } : {}) }
  }
  private people(c: Live) { return [...(c.userId ? [c.userId] : c.legs.keys()), ...(c.third?.userId ? [c.third.userId] : []), ...(c.room?.members.flatMap(m => m.userId ? [m.userId] : []) ?? [])] }
  private tell(c: Live, users = this.people(c), status?: string) { for (const u of users) this.emit('call', u, this.view(c, u, status)) }
  private log(c: Live, event: string, detail: object = {}) {
    return this.db.tenant(c.tenantId, q => q('insert into call_events (tenant_id, call_id, event, detail) values ($1,$2,$3,$4)', [c.tenantId, c.id, event, JSON.stringify(detail)])).catch(e => console.error('call event:', e.message))
  }
  private async quiet(cmd: string) { try { return await this.esl.api(cmd) } catch (e) { console.error(cmd.split(' ')[0] + ':', (e as Error).message); return '-ERR' } }
  private kill(uuid: string | undefined, cause = 'NORMAL_CLEARING') { const second = uuid && this.alt.get(uuid); if (second) void this.quiet(`uuid_kill ${second} ${cause}`); return uuid ? this.quiet(`uuid_kill ${uuid} ${cause}`) : Promise.resolve('') }
  /** When a person's desk phone and app ring together, the answer says which of the two legs is in the call now. */
  private adopt(uuid: string, reply: string) { const real = /^\+OK\s+(\S+)/.exec(reply)?.[1]; if (!real || real === uuid) return uuid; const id = this.byLeg.get(uuid); if (id) { this.byLeg.delete(uuid); this.byLeg.set(real, id) } return real }

  // ---------- outgoing
  async dial(user: { id: string; tenantId: string }, input: string, opts: { from?: string; overrideReason?: string } = {}, /** A desk phone that dialled: its leg is up already. */ deskLeg?: string): Promise<CallView> {
    if (isEmergency(input)) throw new CallError({ code: 'emergency', message: 'This system cannot reach 911 yet. Use a mobile phone now.' })
    const to = normalize(input), reason = opts.overrideReason?.trim().slice(0, 200)
    if (!to) throw new CallError({ code: 'number', message: 'Enter a 10-digit US number.' })
    if (!this.esl.ready) throw new CallError({ code: 'offline', message: 'The phone system is restarting. Try again in a moment.' })
    const made = await this.db.tenant(user.tenantId, async q => {
      // One company at a time, so parallel clicks cannot slip past the limits between the check and the insert.
      await q('select pg_advisory_xact_lock(hashtext($1))', [user.tenantId])
      const t = (await q(`select max_calls, max_calls_per_minute, max_spend_per_day, ${CAN_CALL} calling_enabled, call_from, call_to, max_attempts from tenants where id = $1`, [user.tenantId]))[0]
      // Rooms-line calls are nobody's customer call and cost no outgoing minutes, so they never block one.
      const n = (await q(`select count(*) filter (where ended_at is null and not room_line)::int as active, count(*) filter (where ended_at is null and user_id = $1)::int as own,
        count(*) filter (where user_id = $1 and direction = 'out' and started_at > now() - interval '1 minute')::int as per_minute,
        coalesce(sum(cost_estimate) filter (where started_at > now() - interval '24 hours' and not room_line), 0)::float as spent from calls where ended_at is null or started_at > now() - interval '24 hours'`, [user.id]))[0]
      const contact = (await q('select tz from contacts where phone = $1', [to]))[0], dnc = (await q('select 1 from dnc_entries where phone = $1', [to])).length > 0
      // A customer who called us in the meantime wants to talk, so the count starts again.
      const attempts = t.max_attempts ? (await q(`select count(*)::int n from calls where customer = $1 and direction = 'out' and status not in ('cancelled','failed') and started_at > greatest(now() - interval '24 hours', (select max(started_at) from calls where customer = $1 and direction = 'in' and transferred_from is null and started_at > now() - interval '24 hours'))`, [to]))[0].n as number : 0
      const no = refuse(to, { from: t.call_from, to: t.call_to, attempts, maxAttempts: t.max_attempts, enabled: t.calling_enabled, activeCalls: n.active, maxCalls: t.max_calls, userBusy: n.own > 0 || this.busy(user.id), lastMinute: n.per_minute, maxPerMinute: t.max_calls_per_minute, spentToday: n.spent, maxSpend: Number(t.max_spend_per_day), dnc, tz: contact?.tz ?? null, overrideHours: !!reason })
      if (no) throw new CallError(no)
      const line = await this.pickLine(q, user.id, to, opts.from)
      if (!line) throw new CallError({ code: 'line', message: opts.from ? 'You cannot call from that number.' : 'This company has no number to call from.' })
      await ensureContact(q, user.tenantId, to)
      const row = (await q("insert into calls (tenant_id, direction, customer, line, carrier, user_id) values ($1,'out',$2,$3,$4,$5) returning id", [user.tenantId, to, line.e164, line.carrier, user.id]))[0]
      if (reason) await q("insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,'call_outside_hours',$3)", [user.tenantId, user.id, JSON.stringify({ call: row.id, reason })])
      return { id: row.id as string, line: line.e164 as string, carrier: line.carrier as string, record: await this.officeRecords(q, user.id) }
    })
    const c: Live = { ...made, tenantId: user.tenantId, dir: 'out', customer: to, state: 'connecting', startedAt: Date.now(), userId: user.id, agentUuid: deskLeg ?? randomUUID(), customerUuid: randomUUID(), legs: new Map(), over: false, recording: false, record: made.record, extraCost: 0 }
    this.live.set(c.id, c); this.byLeg.set(c.agentUuid!, c.id); this.byLeg.set(c.customerUuid, c.id); if (deskLeg) this.deskLegs.add(deskLeg)
    ;(deskLeg ? this.reachCustomer(c) : this.runOutgoing(c)).catch(e => { console.error('outgoing call:', e.message); return this.end(c, 'failed', 'INTERNAL') })
    this.tell(c)
    return this.view(c, user.id)
  }
  /** A person's calls follow the recording choice of their office; no office means recorded. */
  private async officeRecords(q: Query, userId: string) { return (await q('select coalesce(o.record, true) record from users u left join offices o on o.id = u.office_id where u.id = $1', [userId]))[0]?.record !== false }
  /** Same area code first, then the person's own number, then a main number. Other people's numbers are never used. A call always leaves through the carrier that owns the number. */
  private async pickLine(q: Query, userId: string, to: string, from?: string) {
    if (from) return (await q('select e164, carrier from numbers where e164 = $1 and active and not rooms and (user_id is null or user_id = $2)', [from, userId]))[0]
    return (await q('select e164, carrier from numbers where active and not rooms and (user_id is null or user_id = $2) order by (substr(e164,3,3) = $1) desc, user_id nulls last, local_pool, e164 limit 1', [to.slice(2, 5), userId]))[0]
  }
  /** Rings the person's desk phone if it is signed in, otherwise their browser. A desk phone gets a little longer, because a handset has to be picked up. */
  private agentLeg(c: { id: string; customer: string; dir: string; offer?: boolean }, uuid: string, userId: string, timeout: number, app = '&park()', extra: Record<string, string | number | boolean> = {}) {
    const desk = this.desks.get(userId), mode = this.ringOn.get(userId) ?? 'auto', browser = `sofia/browser/${sipUser(userId)}%${this.cfg.sipDomain}`, forget = (u: string) => setTimeout(() => this.deskLegs.delete(u), 4 * 3600_000).unref()
    if (!desk || mode === 'app') return this.originate(c, uuid, browser, timeout, app, extra)
    const phone = `sofia/phones/${deskUser(desk)}%${this.cfg.sipDomain}`, t = Math.max(timeout, 30)
    if (mode !== 'both' || !this.app(userId)) { this.deskLegs.add(uuid); return this.originate(c, uuid, phone, t, app, extra).finally(() => forget(uuid)) }
    // Both at once: the first that answers wins, the other stops ringing. The caller learns which leg it got from the answer.
    const second = randomUUID(); this.alt.set(uuid, second); this.deskLegs.add(second)
    return new Promise<string>(resolve => {
      let left = 2, won = false
      const one = (leg: string, other: string, p: Promise<string>) => p.catch(() => '-ERR UNKNOWN').then(r => {
        if (won) { if (r.startsWith('+OK')) void this.quiet(`uuid_kill ${leg} LOSE_RACE`); return }
        if (r.startsWith('+OK')) { won = true; this.alt.delete(uuid); void this.quiet(`uuid_kill ${other} LOSE_RACE`); return resolve(`+OK ${leg}`) }
        if (!--left) { this.alt.delete(uuid); resolve(r) }
      })
      void one(uuid, second, this.originate(c, uuid, browser, timeout, app, extra)); void one(second, uuid, this.originate(c, second, phone, t, app, extra).finally(() => forget(second)))
    })
  }
  private originate(c: { id: string; customer: string; dir: string; offer?: boolean }, uuid: string, to: string, timeout: number, app: string, extra: Record<string, string | number | boolean>) {
    const vars = { origination_uuid: uuid, originate_timeout: timeout, ignore_early_media: true, presence_privacy: true, origination_caller_id_number: c.customer, origination_caller_id_name: c.customer, 'sip_h_X-Switchyard-Call': c.id, 'sip_h_X-Switchyard-Answer': c.dir === 'out' && !c.offer ? 'auto' : 'ask', media_timeout: 20000, media_hold_timeout: 1800000, hangup_after_bridge: true, ...extra }
    return this.esl.bgapi(`originate {${Object.entries(vars).map(([k, v]) => `${k}=${v}`).join(',')}}${to} ${app}`)
  }
  private async runOutgoing(c: Live) {
    const a = await this.agentLeg(c, c.agentUuid!, c.userId!, 15); c.agentUuid = this.adopt(c.agentUuid!, a)
    if (c.over) return void await this.kill(c.agentUuid)
    if (!a.startsWith('+OK')) return this.end(c, 'failed', causeOf(a) === 'USER_NOT_REGISTERED' ? 'BROWSER_OFFLINE' : causeOf(a))
    return this.reachCustomer(c)
  }
  /** The agent is on the line; now the customer. */
  private async reachCustomer(c: Live) {
    if (c.over) return; c.state = 'ringing'; this.tell(c)
    if (!GATEWAYS.has(c.carrier)) return this.end(c, 'failed', 'NO_CARRIER')
    void this.quiet(`uuid_broadcast ${c.agentUuid} ${RINGBACK} aleg`)
    const vars = `origination_uuid=${c.customerUuid},originate_timeout=45,ignore_early_media=true,presence_privacy=true,origination_caller_id_number=${c.line.slice(1)},origination_caller_id_name=${c.line.slice(1)},media_timeout=120000,hangup_after_bridge=true`
    const b = await this.esl.bgapi(`originate {${vars}}sofia/gateway/${c.carrier}/${c.customer.slice(1)} &park()`)
    if (c.over) return void await this.kill(c.customerUuid)
    if (!b.startsWith('+OK')) {
      const why = causeOf(b)
      return this.end(c, why === 'USER_BUSY' ? 'busy' : /^(NO_ANSWER|NO_USER_RESPONSE|ORIGINATOR_CANCEL|ALLOTTED_TIMEOUT|PROGRESS_TIMEOUT)$/.test(why) ? 'no-answer' : 'failed', why)
    }
    c.answeredAt = Date.now(); c.state = 'notice'; this.tell(c)
    if (c.record) await this.say(c, DEFAULT_TEXT.notice)
    await this.join(c)
  }

  // ---------- incoming
  async incoming(i: InboundCall): Promise<void> {
    if (!/^[0-9a-f-]{36}$/i.test(i.uuid)) return
    if (i.profile === 'phones') return this.fromDesk(i)
    const line = normalize(i.to), customer = normalize(i.from) ?? 'anonymous'
    const n = line && (await this.db.system('select * from number_lookup($1)', [line]))[0]
    if (!n) return void await this.kill(i.uuid, 'UNALLOCATED_NUMBER')
    if (n.rooms && n.paused) return void await this.kill(i.uuid, 'CALL_REJECTED') // a paused company's rooms are shut, like its app
    // Before answering: a refused call costs nothing and nobody hears it. It is only counted.
    const gate = await this.db.tenant(n.tenant_id, async q => (await q('update blocked_callers set hits = hits + 1, last_at = now() where phone = $1 returning 1', [customer])).length ? 'refuse' : customer === 'anonymous' ? (await q('select hidden_callers h from tenants'))[0].h as string : 'ring')
    if (gate === 'refuse') return void await this.kill(i.uuid, 'CALL_REJECTED')
    // A caller on the rooms line is no customer: no contact, and the row is marked before anything else happens.
    const id = await this.db.tenant(n.tenant_id, async q => { if (!n.rooms) await ensureContact(q, n.tenant_id, customer); return (await q("insert into calls (tenant_id, direction, customer, line, carrier, department_id, direct_user_id, room_line) values ($1,'in',$2,$3,$4,$5,$6,$7) returning id", [n.tenant_id, customer, line, n.carrier, n.department_id, n.user_id, !!n.rooms]))[0].id as string })
    const c: Live = { id, tenantId: n.tenant_id, dir: 'in', customer, line: line!, carrier: n.carrier, state: 'connecting', startedAt: Date.now(), customerUuid: i.uuid, legs: new Map(), over: false, recording: false, record: true, extraCost: 0, need: n.skill ?? undefined, ...(n.rooms ? { roomCall: true } : {}) }
    this.live.set(c.id, c); this.byLeg.set(i.uuid, c.id)
    try {
      if (!(await this.esl.api(`uuid_answer ${i.uuid}`)).startsWith('+OK')) return await this.end(c, 'abandoned', 'GONE')
      if (n.rooms) return await this.room(c) // a hidden number may still be a guest with a PIN; there is no voicemail to send it to
      if (gate === 'voicemail') { await this.say(c, DEFAULT_TEXT.greeting); if (!c.over) await this.voicemail(c, DEFAULT_TEXT.voicemail); return }
      await (n.user_id ? this.personal(c, n.user_id) : this.route(c, n.department_id))
    } catch (e) { console.error('incoming call:', (e as Error).message); await this.end(c, 'missed', 'INTERNAL') }
  }
  private async desk(tenantId: string, id: string | null): Promise<Desk | null> {
    if (!id) return null
    return this.db.tenant(tenantId, async q => {
      const d = (await q('select id, record, ring_seconds, ring_mode, wait_seconds, wait_text, offer_callback, areas, office_id, hours, closed_department_id, greeting, closed_text, menu_text, menu, skill_wait from departments where id = $1', [id]))[0]; if (!d) return null
      const { tz, holidays } = await clockOf(q, d.office_id)
      const rows = await q(`select m.user_id, u.skills, (select extract(epoch from max(k.ended_at)) * 1000 from calls k where k.user_id = m.user_id and k.started_at > now() - interval '1 day')::float last from department_members m join users u on u.id = m.user_id where m.department_id = $1 and u.active order by m.position, u.name`, [id])
      return { id: d.id, later: d.offer_callback, areas: d.areas, ring: d.ring_seconds, mode: d.ring_mode, wait: d.wait_seconds, waitText: d.wait_text, members: rows.map(r => r.user_id as string), lastCall: new Map(rows.map(r => [r.user_id as string, (r.last as number) ?? 0])), hours: d.hours, closedTo: d.closed_department_id, greeting: d.greeting, record: d.record, closedText: d.closed_text, menuText: d.menu_text, menu: d.menu, open: isOpen(d.hours, holidays, tz), skills: new Map(rows.map(r => [r.user_id as string, (r.skills as string[]).map(s => s.toLowerCase())])), skillWait: d.skill_wait }
    })
  }
  /** greeting → keypad menu → people → voicemail. At most three departments are visited, so settings cannot send a caller in circles. */
  private async route(c: Live, first: string | null, transferred = false): Promise<void> {
    let d = await this.desk(c.tenantId, first), greeted = transferred, menuDone = transferred
    const exts = new Map<string, { userId?: string; deptId?: string }>(transferred ? [] : (await this.db.tenant(c.tenantId, q => q('select extension e, id u, null d from users where extension is not null and active union all select extension, null, id from departments where extension is not null'))).map(r => [r.e as string, { userId: r.u ?? undefined, deptId: r.d ?? undefined }]))
    // Before anything is said: customers from some area codes belong to another department.
    const area = !transferred && d?.areas.find(a => a.codes.includes(c.customer.slice(2, 5))), local = area ? await this.desk(c.tenantId, area.deptId) : null
    if (local) { d = local; void this.log(c, 'area', { department: local.id }); await this.db.tenant(c.tenantId, q => q('update calls set department_id = $2 where id = $1', [c.id, local.id])) }
    for (let hop = 0; d && hop < 3; hop++) {
      if (hop) await this.db.tenant(c.tenantId, q => q('update calls set department_id = $2 where id = $1', [c.id, d!.id]))
      if (!d.open) {
        void this.log(c, 'closed', { department: d.id })
        const next = hop < 2 ? await this.desk(c.tenantId, d.closedTo) : null
        if (!next?.open) return this.voicemail(c, d.closedText || DEFAULT_TEXT.closed)
        d = next; continue // somebody else is open: no need to tell the caller about it
      }
      if (!transferred) c.record &&= d.record // a department that does not record also does not tell the caller it does
      // Keys count from the first word of the greeting, but never cut it short: it carries the recording notice.
      const menu = !menuDone && d.menu.length > 0 && !!d.menuText, ears = menu || (!greeted && exts.size) ? this.ears(c.customerUuid, menu ? d.menu.map(m => m.key) : [], [...exts.keys()]) : undefined
      let dialed: Dialed | undefined
      try {
        if (!greeted) { greeted = true; await this.say(c, d.greeting || (c.record ? DEFAULT_TEXT.greeting : DEFAULT_TEXT.greetingPlain)); if (c.over) return }
        if (ears) dialed = await ears.answer(menu ? await this.cfg.speak(d.menuText) : undefined); if (c.over) return
      } finally { ears?.close() }
      if (dialed?.ext) {
        const to = exts.get(dialed.ext)!; void this.log(c, 'extension', { to: to.userId ?? to.deptId }); menuDone = true
        if (to.userId) { await this.db.tenant(c.tenantId, q => q('update calls set department_id = null, direct_user_id = $2 where id = $1', [c.id, to.userId])); return this.personal(c, to.userId, true, false) }
        if (to.deptId !== d.id) { const next = await this.desk(c.tenantId, to.deptId!); if (next) { d = next; continue } }
      }
      if (menu && !menuDone) {
        menuDone = true; void this.log(c, 'menu', { department: d.id, key: dialed?.key ?? null })
        const choice = d.menu.find(m => m.key === dialed?.key); if (choice?.skill) c.need = choice.skill
        if (choice && !choice.deptId) return this.voicemail(c, DEFAULT_TEXT.voicemail)
        if (choice && choice.deptId !== d.id) { const next = await this.desk(c.tenantId, choice.deptId); if (next) { d = next; continue } }
      }
      if (await this.seat(c, d)) { await this.quiet(`uuid_break ${c.customerUuid} all`); return this.join(c) }
      break
    }
    if (!c.over) await this.voicemail(c, DEFAULT_TEXT.voicemail)
  }
  /** Finds a person for the caller. While everyone is busy the caller waits in line; first come, first served. False: take a message. */
  private async seat(c: Live, d: Desk): Promise<boolean> {
    const me: Waiting = { c, dept: d.id, since: Date.now(), ringing: false, wants: () => false }, until = me.since + d.wait * 1000, tick = this.cfg.queueTick ?? 500, tried = new Map<string, number>()
    let stopHold: (() => Promise<unknown>) | undefined, leave = false, later = false, alone = 0; const canCallBack = d.later && c.customer !== 'anonymous' && destination(c.customer) === 'ok'
    const changed = () => this.emit('queue', c.tenantId), key = (e: Headers) => { if (stopHold && e['Unique-ID'] === c.customerUuid && e['Event-Name'] === 'DTMF') { if (e['DTMF-Digit'] === '1') leave = true; else if (e['DTMF-Digit'] === '2' && canCallBack) later = true } }
    this.queue = this.queue.filter(w => !(w.later && w.c.tenantId === c.tenantId && w.c.customer === c.customer)) // they called again themselves
    me.wants = this.wanted(me, d); this.queue.push(me); this.esl.on('event', key)
    try {
      while (!c.over && !leave && !later) {
        const now = Date.now(), late = now >= until
        // Someone who did not pick up gets a pause, and after the waiting time is over nobody is rung twice.
        const free = this.mayRing(me, d).filter(u => late ? !tried.has(u) : (tried.get(u) ?? 0) <= now)
        if (free.length) {
          const pick = this.choose(d, free, c.need)
          me.ringing = true; for (const u of pick) tried.set(u, now + d.ring * 1000 + 20_000)
          const won = this.ringAll(c, pick, d.ring, () => { const s = stopHold; stopHold = undefined; return s?.() }); changed() // claimed before anything is awaited, so two callers cannot take the same person
          if (await won) return true
          me.ringing = false; continue
        }
        if (late) { if (me.anyone || !c.need || d.skillWait === null) return false; me.anyone = true; continue }
        alone = d.members.some(u => me.wants(u) && this.present(u)) ? 0 : alone || now
        if (alone && (!stopHold || now - alone > 20_000)) return false // 20 seconds, because reloading the page also looks like leaving
        if (!stopHold) { c.state = 'queued'; stopHold = this.hold(c, d, canCallBack); changed(); void this.log(c, 'queued', { department: d.id }) }
        await new Promise(r => setTimeout(r, tick))
      }
      if (later && !c.over) {
        const v: Waiting = { c, dept: d.id, since: me.since, ringing: false, later: true, wants: me.wants }; this.queue[this.queue.indexOf(me)] = v; changed(); await stopHold?.(); stopHold = undefined
        await this.say(c, DEFAULT_TEXT.later); await this.end(c, 'callback', 'CALLBACK'); void this.callLater(v).catch(e => console.error('call back:', e.message)).finally(() => { this.queue = this.queue.filter(w => w !== v); changed() })
      }
      return false
    } finally { this.esl.off('event', key); this.queue = this.queue.filter(w => w !== me); void stopHold?.(); changed() }
  }
  private knows(d: Desk, u: string, need: string) { return !!d.skills.get(u)?.includes(need.toLowerCase()) }
  /** The right people first. After the agreed time, or when none of them is at work, everyone, unless the department insists. */
  private wanted(w: Waiting, d: Desk) {
    const need = w.c.need; if (!need) return (u: string) => d.members.includes(u)
    const able = d.members.filter(u => this.knows(d, u, need))
    return (u: string) => able.includes(u) || (d.skillWait !== null && d.members.includes(u) && (w.anyone || Date.now() - w.since >= d.skillWait * 1000 || !able.some(a => this.present(a))))
  }
  /** Free people for this caller. Whoever came earlier and could take the same person goes first. */
  private mayRing(w: Waiting, d: Desk) {
    const before = this.queue.slice(0, Math.max(0, this.queue.indexOf(w))).filter(x => x.dept === w.dept && !x.ringing)
    return d.members.filter(u => this.online(u) && !this.busy(u) && w.wants(u) && !before.some(x => x.wants(u)))
  }
  private choose(d: Desk, all: string[], need?: string): string[] {
    const right = need ? all.filter(u => this.knows(d, u, need)) : [], free = right.length ? right : all; if (!free.length || d.mode === 'all') return free
    if (d.mode === 'turn') { const at = d.members.indexOf(this.turn.get(d.id) ?? '') + 1, u = [...d.members.slice(at), ...d.members.slice(0, at)].find(x => free.includes(x))!; this.turn.set(d.id, u); return [u] }
    const idle = (u: string) => Math.max(d.lastCall.get(u) ?? 0, this.lastCall.get(u) ?? 0)
    return [d.mode === 'order' ? free[0] : free.reduce((a, b) => idle(b) < idle(a) ? b : a)]
  }
  /** Waits for the turn of someone who hung up, offers the call to the next free person, then dials the customer. The open callback in the list stays until they are reached, so nothing is lost if this program stops. */
  private async callLater(v: Waiting) {
    const { tenantId, customer } = v.c, until = v.since + 2 * 3600_000, tried = new Map<string, number>()
    while (this.queue.includes(v) && Date.now() < until) {
      await new Promise(r => setTimeout(r, this.cfg.queueTick ?? 500)); const now = Date.now()
      if (!this.queue.includes(v)) continue
      const d = await this.desk(tenantId, v.dept); if (!d) return; v.wants = this.wanted(v, d); const free = this.mayRing(v, d).filter(u => (tried.get(u) ?? 0) <= now); if (!free.length || !this.queue.includes(v)) continue
      const made = await this.db.tenant(tenantId, async q => {
        const ok = (await q(`select ${CAN_CALL} and (select coalesce(sum(cost_estimate), 0) from calls where started_at > now() - interval '24 hours' and not room_line) < max_spend_per_day and (select count(*) from calls where ended_at is null and not room_line) < max_calls ok from tenants`))[0].ok
        if (!ok || (await q('select 1 from dnc_entries where phone = $1 union select 1 from blocked_callers where phone = $1', [customer])).length) return null
        // Reached in the meantime, or somebody closed the callback by hand.
        return (await q('select 1 from callbacks b join contacts k on k.id = b.contact_id where k.phone = $1 and b.done_at is null', [customer])).length > 0
      }); if (made === false) return; if (made === null) { await new Promise(r => setTimeout(r, 5000)); continue }
      const pick = this.choose(d, free.filter(u => this.online(u) && !this.busy(u)), v.c.need); if (!pick.length) continue
      const c: Live = { id: randomUUID(), tenantId, dir: 'out', customer, line: v.c.line, carrier: v.c.carrier, state: 'ringing', startedAt: Date.now(), customerUuid: randomUUID(), legs: new Map(), over: false, recording: false, record: v.c.record, extraCost: 0, offer: true, need: v.c.need }
      v.ringing = true; for (const u of pick) tried.set(u, now + d.ring * 1000 + 60_000); this.live.set(c.id, c); const won = this.ringAll(c, pick, d.ring); this.emit('queue', tenantId)
      if (!await won) { c.over = true; this.live.delete(c.id); v.ringing = false; continue }
      this.queue = this.queue.filter(w => w !== v); this.emit('queue', tenantId); this.byLeg.set(c.customerUuid, c.id)
      await this.db.tenant(tenantId, q => q("insert into calls (id, tenant_id, direction, customer, line, carrier, user_id, department_id) values ($1,$2,'out',$3,$4,$5,$6,$7)", [c.id, tenantId, customer, c.line, c.carrier, c.userId, v.dept]))
      return void await this.reachCustomer(c).catch(e => { console.error('call back:', e.message); return this.end(c, 'failed', 'INTERNAL') })
    }
  }
  /** Says the waiting text and the place in line about once a minute, with music in between. */
  private hold(c: Live, d: Desk, canCallBack: boolean) {
    let on = true
    const say = async (text: string) => { const f = await this.cfg.speak(text); if (on && !c.over) await this.play(c.customerUuid, f) }
    void (async () => {
      await this.quiet(`uuid_break ${c.customerUuid} all`)
      while (on && !c.over) {
        const t = Date.now(), place = this.queue.filter(w => w.dept === d.id && !w.ringing).findIndex(w => w.c === c) + 1
        await say(d.waitText || DEFAULT_TEXT.wait); if (on && canCallBack) await say(DEFAULT_TEXT.offer); if (on && place > 0 && place <= 20) await say(place === 1 ? 'You are next in line.' : `You are number ${place} in line.`)
        if (on && !c.over) await this.play(c.customerUuid, `${this.cfg.soundsDir}/hold.wav`)
        if (Date.now() - t < 1000) await new Promise(r => setTimeout(r, 1000)) // a broken file must not turn this into a busy loop
      }
    })().catch(e => console.error('hold:', e.message))
    return () => { on = false; return this.quiet(`uuid_break ${c.customerUuid} all`) }
  }
  /** Listens to the keys of one leg until closed. */
  private ears(leg: string, keys: string[], exts: string[]) {
    const digits = new Digits(keys, exts); let got: Dialed | undefined, gone = false, speaking = false, timer: ReturnType<typeof setTimeout> | undefined, wake = () => {}
    const take = (r: Dialed | null) => { got ??= r ?? undefined; if (speaking && (got || digits.waiting)) { speaking = false; void this.quiet(`uuid_break ${leg} all`) } wake() }
    const on = (e: Headers) => {
      if (e['Unique-ID'] !== leg) return
      if (e['Event-Name'] === 'CHANNEL_HANGUP_COMPLETE') { gone = true; wake() } else if (e['Event-Name'] === 'DTMF' && !got) { clearTimeout(timer); take(digits.push(e['DTMF-Digit'])); if (digits.waiting) timer = setTimeout(() => take(digits.flush()), this.cfg.digitWait ?? 2500) }
    }
    this.esl.on('event', on)
    return {
      /** Plays the menu twice and waits for a key. Without a file it only lets a started number be finished. No answer returns undefined: the caller may have an old phone or no free hand, so they still reach a person. */
      answer: async (file?: string): Promise<Dialed | undefined> => {
        for (let i = 0; i < 2 && !got && !gone; i++) {
          if (file && !digits.waiting) { speaking = true; await this.play(leg, file); speaking = false }
          const end = Date.now() + (file ? this.cfg.menuWait ?? 4000 : 0)
          while (!got && !gone && (digits.waiting || Date.now() < end)) await new Promise<void>(r => { const t = setTimeout(r, digits.waiting ? 3000 : end - Date.now()); wake = () => { clearTimeout(t); r() } })
          if (!file) break
        }
        return got
      },
      close: () => { clearTimeout(timer); this.esl.off('event', on) },
    }
  }
  private async ask(leg: string, text: string, keys: string[]) { const ears = this.ears(leg, keys, []); try { return (await ears.answer(await this.cfg.speak(text)))?.key } finally { ears.close() } }
  /** Resolves true at the first answer, false when nobody took the call. */
  private ringAll(c: Live, members: string[], seconds: number, quietFirst?: () => Promise<unknown> | undefined, /** They asked for this call, so it opens by itself, even while they finish the previous one. */ asked = false): Promise<boolean> {
    const free = members.filter(u => (asked || this.online(u)) && !this.busy(u))
    if (!free.length) return Promise.resolve(false)
    c.state = 'ringing'
    void Promise.resolve(quietFirst?.()).then(() => { if (!c.over && !c.userId && !c.offer) return this.quiet(`uuid_broadcast ${c.customerUuid} ${RINGBACK} aleg`) })
    for (const u of free) { const uuid = randomUUID(); c.legs.set(u, uuid); this.byLeg.set(uuid, c.id) }
    this.tell(c)
    return new Promise(resolve => {
      const tries = [...c.legs].map(async ([u, uuid]) => {
        const r = await this.agentLeg(c, uuid, u, seconds, '&park()', asked ? { 'sip_h_X-Switchyard-Answer': 'auto' } : {}).catch(() => '-ERR UNKNOWN'), up = r.startsWith('+OK')
        if (up && !c.over && !c.userId) { // first answer wins: no await between this check and the claim
          this.claim(c, u, this.adopt(uuid, r)); return resolve(true)
        }
        this.byLeg.delete(uuid) // never part of the talk, so its sound is not kept
        if (up) void this.kill(this.adopt(uuid, r), 'LOSE_RACE')
        if (c.legs.delete(u)) this.tell(c, [u], 'missed')
      })
      void Promise.all(tries).then(() => resolve(!!c.userId && !c.over))
    })
  }
  private claim(c: Live, userId: string, uuid: string) {
    const losers = [...c.legs].filter(([, leg]) => leg !== uuid), mobile = c.mobile
    c.userId = userId; c.agentUuid = uuid; c.legs.clear(); c.mobile = undefined
    for (const [x, leg] of losers) { void this.kill(leg, 'LOSE_RACE'); if (x !== userId) this.tell(c, [x], 'answered-elsewhere') }
    if (mobile && mobile.uuid !== uuid) void this.kill(mobile.uuid, 'LOSE_RACE')
    this.emit('lamps')
  }

  // ---------- conference rooms: callers on the rooms line type the room code and the PIN
  /** Three tries in all. Nothing tells the caller whether the room code or the PIN was wrong, that the room is locked, or that this number has tried too often. */
  private async room(c: Live): Promise<void> {
    c.record = false // this leg is never recorded on its own; a room that records does it for the whole meeting
    await this.quiet(`sched_hangup +${this.cfg.maxCallSeconds} ${c.customerUuid} ALLOTTED_TIMEOUT`) // from the answer: nobody waits for a host, or anything else, for ever
    for (let i = 0; i < 3; i++) {
      if (i) { await this.say(c, DEFAULT_TEXT.roomWrong); if (c.over) return }
      // One listener for the whole try, so a caller who types the code, pound, the PIN and pound at once is understood.
      const pad = this.keypad(c.customerUuid); let code: string, pin: string
      try { code = await this.typed(c, pad, DEFAULT_TEXT.roomCode); if (c.over) return; pin = await this.typed(c, pad, DEFAULT_TEXT.roomPin); if (c.over) return } finally { pad.close() }
      const r = await this.roomPin(c, code, pin); if (c.over) return
      if (r) return this.enterRoom(c, r.room, r.host)
    }
    void this.log(c, 'room_refused', { why: 'tries' })
    await this.say(c, DEFAULT_TEXT.roomBye); await this.end(c, 'failed', 'ROOM_REFUSED')
  }
  /** The keys of one leg in the order they came, so nothing typed ahead is lost. A key while a question plays cuts the question short. */
  private keypad(leg: string): Pad {
    const pad: Pad = { buf: '', last: 0, gone: false, speaking: false, wake: () => {}, close: () => {} }
    const on = (e: Headers) => {
      if (e['Unique-ID'] !== leg) return
      if (e['Event-Name'] === 'CHANNEL_HANGUP_COMPLETE') pad.gone = true
      else if (e['Event-Name'] === 'DTMF') {
        const d = e['DTMF-Digit'] ?? ''; if (/^[0-9#]$/.test(d) && pad.buf.length < 40) { pad.buf += d; pad.last = Date.now() } // a key that is not kept does not buy more time
        if (pad.speaking) { pad.speaking = false; void this.quiet(`uuid_break ${leg} all`) }
      } else return
      pad.wake()
    }
    this.esl.on('event', on); pad.close = () => this.esl.off('event', on); return pad
  }
  /** One entry, ended by pound, by a while without keys, or at the latest after three waits (30 s), so key presses cannot hold the prompt. The question is skipped when the caller is already typing. */
  private async typed(c: Live, pad: Pad, text: string): Promise<string> {
    if (!pad.buf) { const file = await this.cfg.speak(text); pad.speaking = !pad.buf; if (pad.speaking && !c.over) await this.play(c.customerUuid, file); pad.speaking = false }
    const from = Date.now(), wait = this.cfg.roomWait ?? 10_000, until = from + Math.min(30_000, wait * 3)
    while (!pad.buf.includes('#') && !pad.gone && !c.over) { const left = Math.min(Math.max(pad.last, from) + wait, until) - Date.now(); if (left <= 0) break; await new Promise<void>(r => { const t = setTimeout(r, left); pad.wake = () => { clearTimeout(t); r() } }) }
    const i = pad.buf.indexOf('#'), entry = i < 0 ? pad.buf : pad.buf.slice(0, i); pad.buf = i < 0 ? '' : pad.buf.slice(i + 1)
    return entry.slice(0, 16)
  }
  /** The room for a code and a PIN, and whether it is the host's PIN. Both PINs are always checked, so the time taken tells neither a wrong room code from a wrong PIN nor whether the room has a host PIN.
   * A number that failed too often in the last hour gets nowhere, whatever it types. */
  private async roomPin(c: Live, code: string, pin: string): Promise<{ room: Row; host: boolean } | null> {
    const { r, blocked } = await this.db.tenant(c.tenantId, async q => ({
      r: /^[0-9]{6}$/.test(code) ? (await q('select id, name, owner_id, guest_pin_hash, host_pin_hash, wait_for_host, record, size, coalesce(locked_until > now(), false) locked from conference_rooms where code = $1', [code]))[0] : undefined,
      blocked: (await q("select count(*)::int n from room_caller_failures where caller = $1 and at > now() - interval '1 hour'", [c.customer]))[0].n >= CALLER_TRIES,
    }))
    const guest = await checkPin(r?.guest_pin_hash, pin), host = await checkPin(r?.host_pin_hash, pin)
    if (!blocked && r && !r.locked && /^[0-9]{4,8}$/.test(pin) && (guest || host)) return { room: r, host }
    // Counted after the answer, so a wrong PIN for a real room takes no longer than a wrong room code. A locked room sounds like one more wrong PIN.
    if (!blocked) void this.failed(c, r && !r.locked ? r : undefined).catch(e => console.error('room PIN:', e.message))
    return null
  }
  /** A failed try counts against the calling number, and a wrong PIN also against its room: ten within an hour lock dial-in to the room for an hour. Its owner and the admins are told; the audit log keeps it. */
  private async failed(c: Live, r?: Row) {
    const told = await this.db.tenant(c.tenantId, async q => {
      await q("delete from room_caller_failures where caller = $1 and at < now() - interval '1 hour'", [c.customer]); await q('insert into room_caller_failures (tenant_id, caller) values ($1,$2)', [c.tenantId, c.customer])
      // The room's row is locked first, so wrong PINs at the same moment are counted one after the other and only one of them locks the room.
      if (!r || !(await q('select 1 from conference_rooms where id = $1 and (locked_until is null or locked_until <= now()) for update', [r.id])).length) return null
      await q("delete from room_pin_failures where room_id = $1 and at < now() - interval '1 hour'", [r.id]); await q('insert into room_pin_failures (tenant_id, room_id) values ($1,$2)', [c.tenantId, r.id])
      if ((await q('select count(*)::int n from room_pin_failures where room_id = $1', [r.id]))[0].n < ROOM_TRIES) return null
      await q("update conference_rooms set locked_until = now() + interval '1 hour' where id = $1", [r.id]); await q('delete from room_pin_failures where room_id = $1', [r.id])
      await q("insert into audit_log (tenant_id, action, detail) values ($1,'room_locked',$2)", [c.tenantId, JSON.stringify({ id: r.id, name: r.name })])
      return (await q("select id from users where active and (role = 'admin' or id = $1)", [r.owner_id])).map(u => u.id as string)
    })
    if (told) { void this.log(c, 'room_locked', { room: r!.id }); this.emit('live-to', c.tenantId, told, 'room-locked', { roomId: r!.id, name: r!.name }) }
  }
  /** A room that is closed by its host, full, or one more than the company may use at once refuses the caller. Otherwise: the recording notice, the wait for the host, the room. */
  private async enterRoom(c: Live, r: Row, host: boolean) {
    if (c.over) return
    const no = this.roomSeat(c, r, host, masked(c.customer))
    if (no) { void this.log(c, 'room_refused', { room: r.id, why: no[1] }); await this.say(c, DEFAULT_TEXT[no[0]]); return this.end(c, 'failed', no[1]) }
    await this.db.tenant(c.tenantId, q => q('update calls set room_id = $2 where id = $1', [c.id, r.id])); void this.log(c, 'room', { room: r.id, host })
    await this.intoRoom(c)
  }
  /** Checks and takes the seat without a pause in between, so two people cannot both take the last seat or the last room. The same for callers and for people joining from the app. */
  private roomSeat(c: Live, r: Row, host: boolean, name: string) {
    const run: RoomRun = this.rooms.get(r.id) ?? { id: r.id, tenantId: c.tenantId, ownerId: r.owner_id, name: 'rm' + r.id.replace(/-/g, ''), record: r.record, waitForHost: r.wait_for_host, members: new Map(), hostSeen: false, locked: false }
    const inUse = [...this.rooms.values()].filter(x => x.tenantId === c.tenantId).length
    const no = run.locked ? ['roomClosed', 'ROOM_CLOSED'] as const : run.members.size >= Math.min(r.size, this.cfg.roomMax ?? 25) ? ['roomFull', 'ROOM_FULL'] as const : !this.rooms.has(r.id) && inUse >= ROOMS_AT_ONCE ? ['roomsBusy', 'ROOMS_BUSY'] as const : null
    if (no) return no
    run.members.set(c.id, { c, host, inside: false, key: randomUUID().slice(0, 8), name, muted: false, talking: false }); c.roomId = r.id; c.record = run.record
    if (!this.rooms.has(r.id)) { this.rooms.set(r.id, run); run.timer = setTimeout(() => void this.timeUp(run).catch(e => console.error('room time limit:', e.message)), this.cfg.maxCallSeconds * 1000); run.timer.unref() } // a meeting is as long as any call may be
    this.roomChanged(run); return null
  }
  /** After the seat is taken: the recording notice, the wait for the host, then into the conference. */
  private async intoRoom(c: Live) {
    const run = this.rooms.get(c.roomId ?? ''), m = run?.members.get(c.id); if (!run || !m || c.over) return
    if (run.record) { await this.say(c, DEFAULT_TEXT.notice); if (c.over) return } // everyone in a recorded room has to know, also who comes late
    if (run.waitForHost && !m.host && !run.hostSeen) {
      // Only until the first host comes: when the host leaves later, the meeting goes on. The music is ours, outside the room, so it is never in the recording.
      c.state = 'queued'; await this.say(c, DEFAULT_TEXT.roomWait); const stop = this.music(c)
      while (!c.over && !run.hostSeen) await new Promise(ok => setTimeout(ok, this.cfg.queueTick ?? 500))
      await stop(); if (c.over) return
    }
    await this.quiet(`uuid_setvar ${c.customerUuid} socket_resume false`)
    if (!(await this.quiet(`uuid_transfer ${c.customerUuid} conference:${run.name}@rooms${m.host ? '+flags{moderator}' : ''} inline`)).startsWith('+OK')) return this.end(c, 'failed', 'ROOM')
    if (c.over) return
    m.inside = true; if (m.host) run.hostSeen = true
    c.answeredAt = Date.now(); c.state = 'active'; this.roomChanged(run)
    if (!c.appUser) await this.db.tenant(c.tenantId, q => q('update calls set answered_at = $2 where id = $1', [c.id, new Date(c.answeredAt!)]))
    if (run.record && !run.recording) await this.recordRoom(run)
  }
  /** One file for the meeting, started once the room exists, that is, once its first member is in. Only a clear -ERR counts as failed: the answer's wording differs between versions. */
  private recordRoom(run: RoomRun) {
    const rec: RoomRecording = run.recording = { rel: `${run.tenantId}/room-${randomUUID()}.wav`, at: Date.now(), ready: Promise.resolve(null) } // claimed first, so two people coming in together start one recording
    rec.ready = (async () => {
      for (let i = 0; i < 30 && run.recording === rec && !(await this.members(run.name)).length; i++) await new Promise(ok => setTimeout(ok, 100))
      if (run.recording !== rec) return null
      if ((await this.quiet(`conference ${run.name} record ${this.cfg.recordingsDir}/${rec.rel}`)).startsWith('-ERR')) { console.error('room recording did not start:', run.id); if (run.recording === rec) run.recording = undefined; return null }
      // Listed at once, so a file whose meeting a restart cut off is still known, closed by housekeeping and removed by retention.
      return (await this.db.tenant(run.tenantId, q => q('insert into room_recordings (tenant_id, room_id, path, started_at, ended_at) values ($1,$2,$3,$4,null) returning id', [run.tenantId, run.id, rec.rel, new Date(rec.at)])))[0].id as string
    })().catch(e => { console.error('room recording:', e.message); return null })
    return rec.ready
  }
  /** A caller left their room. The last one out of the conference closes the meeting's recording; the last one of all ends the room's use. */
  private roomLeft(c: Live) {
    const run = c.roomId ? this.rooms.get(c.roomId) : undefined; if (!run?.members.delete(c.id)) return
    if (run.recording && ![...run.members.values()].some(m => m.inside)) { const rec = run.recording; run.recording = undefined; void this.roomRecorded(run, rec).catch(e => console.error('room recording:', e.message)) }
    if (!run.members.size) { clearTimeout(run.timer); this.rooms.delete(run.id) }
    this.roomChanged(run, c.appUser) // who left from the app learns it too
  }
  /** Only a recording that really started has a row to close. */
  private async roomRecorded(run: RoomRun, rec: RoomRecording) {
    const id = await rec.ready; if (!id) return
    await this.quiet(`conference ${run.name} norecord ${this.cfg.recordingsDir}/${rec.rel}`) // usually the room has closed with its last member, which ends the file anyway
    await this.db.tenant(run.tenantId, q => q('update room_recordings set ended_at = now() where id = $1', [id])) // by id: a room deleted meanwhile leaves the row
  }
  /** The meeting has lasted as long as any call may: everyone hears why, then the room ends. Nobody new comes in meanwhile, and no host can open it again. */
  private async timeUp(run: RoomRun) {
    if (this.rooms.get(run.id) !== run) return
    run.locked = true; run.ending = true; this.roomChanged(run); const file = await this.cfg.speak(DEFAULT_TEXT.roomTimeUp), all = [...run.members.values()].map(m => m.c)
    await Promise.all(all.map(async c => { if (c.over) return; await this.quiet(`uuid_break ${c.customerUuid} all`); await this.play(c.customerUuid, file) }))
    for (const c of all) if (!c.over) await this.end(c, c.state === 'active' ? 'answered' : 'failed', 'ROOM_TIME_LIMIT')
  }
  /** Closes a room in use to new people, or opens it again. Only for the room's current meeting, and never once it is ending. */
  lockRoom(tenantId: string, roomId: string, locked: boolean) { const run = this.rooms.get(roomId); if (!run || run.tenantId !== tenantId || run.ending) return false; run.locked = locked; this.roomChanged(run); return true }
  /** Who talks right now, from the conference's own events. */
  private roomTalk(e: Headers) {
    const a = e['Action']; if (a !== 'start-talking' && a !== 'stop-talking') return
    const run = [...this.rooms.values()].find(x => x.name === e['Conference-Name']), m = run && [...run.members.values()].find(x => x.c.customerUuid === e['Unique-ID'])
    if (!m || m.talking === (a === 'start-talking')) return; m.talking = !m.talking; this.roomChanged(run)
  }
  /** Tells the room's people what changed: those in it from the app, its owner and the admins. Who they are is decided per person by the server, which knows their role. */
  private roomChanged(run: RoomRun, also?: string) { this.emit('room', run.tenantId, this.roomViewer(run, also)); if (also) this.emit('presence', run.tenantId, also) }
  private roomViewer(run: RoomRun, also?: string) {
    const all = this.rooms.get(run.id) === run ? [...run.members.values()] : [], locked = run.locked, hostIn = all.some(m => m.host && m.inside)
    const members = all.map(m => ({ key: m.key, name: m.name, host: m.host, muted: m.muted, talking: m.talking, ...(m.inside ? {} : { waiting: true as const }) }))
    const apps = new Map(all.filter(m => m.c.appUser).map(m => [m.c.appUser!, m]))
    return (u: { id: string; role: string }): RoomView | null => apps.has(u.id) || u.id === also || u.id === run.ownerId || u.role === 'admin'
      ? { roomId: run.id, members, locked, hostIn, you: apps.get(u.id)?.key ?? null, control: u.role === 'admin' || u.id === run.ownerId || !!apps.get(u.id)?.host } : null
  }
  /** The room as one person sees it now, or null when it is not in use or not theirs to see. */
  roomLive(u: { id: string; tenantId: string; role: string }, room: { id: string; owner_id: string }): RoomView | null {
    const run = this.rooms.get(room.id); if (!run || run.tenantId !== u.tenantId) return null
    run.ownerId = room.owner_id; return this.roomViewer(run)(u)
  }
  /** A person in the room from the app, or null. */
  private appMember(run: RoomRun | undefined, userId: string) { return run && [...run.members.values()].find(m => m.c.appUser === userId) }
  /** Whether this person joined the room from the app as a host. */
  roomHost(tenantId: string, roomId: string, userId: string) { const run = this.rooms.get(roomId); return run?.tenantId === tenantId && !!this.appMember(run, userId)?.host }
  inRoom(userId: string) { for (const c of this.live.values()) if (c.appUser === userId) return true; return false }
  /** A person of the company joins from the app: their browser phone is rung and answers by itself, then they go the same way as a caller.
   * No calls row: it is nobody's customer call, it costs nothing at the carrier and stays out of reports and minutes. */
  async joinRoom(user: { id: string; tenantId: string; name: string }, r: Row, host: boolean): Promise<{ id: string }> {
    if (!this.esl.ready) throw new CallError({ code: 'offline', message: 'The phone system is restarting. Try again in a moment.' })
    if (this.busy(user.id)) throw new CallError({ code: 'busy', message: 'Finish the current call first.' })
    const c: Live = { id: randomUUID(), tenantId: user.tenantId, dir: 'in', customer: '', line: '', carrier: '', state: 'connecting', startedAt: Date.now(), customerUuid: randomUUID(), legs: new Map(), over: false, recording: false, record: false, extraCost: 0, roomCall: true, appUser: user.id }
    const no = this.roomSeat(c, r, host, user.name); if (no) throw new CallError({ code: 'room', message: DEFAULT_TEXT[no[0]] })
    this.live.set(c.id, c); this.byLeg.set(c.customerUuid, c.id); this.emit('presence', c.tenantId, user.id)
    void (async () => {
      const a = await this.agentLeg({ id: c.id, customer: 'room', dir: 'out' }, c.customerUuid, user.id, 20).catch(() => '-ERR UNKNOWN')
      c.customerUuid = this.adopt(c.customerUuid, a)
      if (c.over) return void await this.kill(c.customerUuid)
      if (!a.startsWith('+OK')) return this.end(c, 'failed', causeOf(a))
      await this.intoRoom(c)
    })().catch(e => { console.error('room join:', e.message); return this.end(c, 'failed', 'ROOM') })
    return { id: c.id }
  }
  /** Ends a meeting for everyone: by a host, or because its room was deleted. */
  async endRoom(tenantId: string, roomId: string, why = 'ROOM_ENDED') {
    const run = this.rooms.get(roomId); if (!run || run.tenantId !== tenantId) return
    run.ending = true; run.locked = true; await this.quiet(`conference ${run.name} hup all`)
    for (const m of [...run.members.values()]) await this.end(m.c, m.c.state === 'active' ? 'answered' : 'failed', why)
  }
  /** A person who was removed from the company leaves every room they joined from the app, host or not. */
  async leaveRooms(userId: string) { for (const c of [...this.live.values()]) if (c.appUser === userId) await this.end(c, 'answered', 'PERSON_REMOVED') }
  /** The person leaves the room they joined from the app. */
  async quitRoom(userId: string, roomId: string) { const m = this.appMember(this.rooms.get(roomId), userId); if (!m) throw new CallError({ code: 'gone', message: 'You are not in this room.' }); await this.end(m.c, 'answered', 'NORMAL_CLEARING') }
  /** A host's change to a room in use. Who may do it is checked by the caller. Returns the name of the member it touched, for the audit log. */
  async roomAct(u: { id: string; tenantId: string }, roomId: string, what: RoomAction, key?: string): Promise<string | undefined> {
    const run = this.rooms.get(roomId); if (!run || run.tenantId !== u.tenantId || run.ending) throw new CallError({ code: 'gone', message: 'This room is not in use.' })
    if (what === 'lock' || what === 'unlock') { if (!this.lockRoom(u.tenantId, roomId, what === 'lock')) throw new CallError({ code: 'gone', message: 'This room is not in use.' }); return }
    if (what === 'end') return void await this.endRoom(u.tenantId, roomId)
    const ids = new Map((await this.members(run.name)).map(x => [x.uuid, x.id])), mine = this.appMember(run, u.id)
    const mute = async (m: RoomMember, on: boolean) => {
      const id = m.inside ? ids.get(m.c.customerUuid) : undefined; if (!id) throw new CallError({ code: 'state', message: 'Wait until they have joined.' })
      if (!(await this.quiet(`conference ${run.name} ${on ? 'mute' : 'unmute'} ${id}`)).startsWith('+OK')) throw new CallError({ code: 'state', message: 'That did not work. Try again.' })
      m.muted = on
    }
    if (what === 'mute-others') { for (const m of run.members.values()) if (m !== mine && m.inside && !m.muted && ids.has(m.c.customerUuid)) await mute(m, true).catch(() => {}); this.roomChanged(run); return }
    const m = [...run.members.values()].find(x => x.key === key); if (!m) throw new CallError({ code: 'gone', message: 'This person is no longer in the room.' })
    if (what === 'remove') await this.end(m.c, m.c.state === 'active' ? 'answered' : 'failed', 'ROOM_REMOVED')
    else { await mute(m, what === 'mute'); this.roomChanged(run) }
    return m.name
  }

  /** Someone dialled on a desk phone: a colleague's extension or a customer. The same rules apply as in the app; what is refused is said aloud. */
  private async fromDesk(i: InboundCall) {
    const id = deviceOf(i.user ?? ''), d = id ? (await this.db.system('select * from device_login($1)', [id]))[0] : undefined
    if (!d?.user_id) return void await this.kill(i.uuid, 'CALL_REJECTED')
    const user = { id: d.user_id as string, tenantId: d.tenant_id as string }, input = i.to.replace(/[^\d+*#]/g, ''), pick = /^\*\*(\d{3,5}|b[0-9a-f]{20})$/.exec(i.to.trim())
    const refuse = async (text: string) => { await this.quiet(`uuid_answer ${i.uuid}`); await this.play(i.uuid, await this.cfg.speak(text)); await this.kill(i.uuid) }
    try {
      if (isEmergency(input)) return await refuse('This phone cannot reach nine one one. Use a mobile phone now.')
      if (pick) { const no = await this.deskPickup(user, pick[1], i.uuid); return no ? await refuse(no) : undefined }
      // A lamp key pressed while the colleague is free dials their lamp id: the same as their extension, within the company only.
      const lamp = isBlfToken(i.to.trim()) ? await this.lampPerson(user.tenantId, i.to.trim()) : undefined
      if (lamp !== undefined && !lamp?.extension) return await refuse('There is no one with this extension.')
      if (lamp || /^\d{3,5}$/.test(input)) {
        const to = lamp ? lamp.id : (await this.db.tenant(user.tenantId, q => q('select id from users where extension = $1 and active', [input])))[0]?.id
        if (!to) return await refuse('There is no one with this extension.')
        await this.quiet(`uuid_answer ${i.uuid}`); this.deskLegs.add(i.uuid); await this.callColleague(user, to, i.uuid); return
      }
      await this.quiet(`uuid_answer ${i.uuid}`); await this.dial(user, input, {}, i.uuid)
    } catch (e) { if (e instanceof CallError) return refuse(e.refusal.message + (e.refusal.code === 'hours' ? ' To call anyway, use the app and give a reason.' : '')); console.error('desk phone call:', (e as Error).message); await this.kill(i.uuid) }
  }

  /** The active person of this company whose lamp id this is; null when there is none. */
  private async lampPerson(tenantId: string, key: string): Promise<{ id: string; extension: string | null } | null> {
    if (!this.cfg.blfSecret) return null
    const r = (await this.db.tenant(tenantId, q => q('select id, extension from users where active'))).find(u => blfToken(this.cfg.blfSecret!, tenantId, u.id as string) === key)
    return r ? { id: r.id as string, extension: r.extension as string | null } : null
  }
  /** A lamp key pressed while it blinks, or star star and the extension: takes the call that rings for this colleague onto this desk phone.
   * Only a customer call that rings for them right now, only in the caller's own company. Returns what to say when there is nothing to take. */
  private async deskPickup(user: { id: string; tenantId: string }, key: string, leg: string): Promise<string | null> {
    const to = isBlfToken(key)
      ? (await this.lampPerson(user.tenantId, key))?.id
      : (await this.db.tenant(user.tenantId, q => q('select id from users where extension = $1 and active', [key])))[0]?.id as string | undefined
    if (!to) return 'There is no one with this extension.'
    const ringing = () => [...this.live.values()].find(c => c.tenantId === user.tenantId && !c.over && !c.userId && !c.appUser && c.legs.has(to))
    // Busy with something else: the same call ringing for this person too does not count.
    const busy = (c: Live) => [...this.live.values()].some(x => x !== c && !x.over && this.involves(x, user.id)) || this.monitors.has(user.id) || !!this.intercomOf(user.id)
    const first = to === user.id ? undefined : ringing(); if (!first) return 'There is no call to pick up.'
    if (busy(first)) return 'Finish the current call first.'
    await this.quiet(`uuid_answer ${leg}`)
    const c = ringing(); if (!c || busy(c)) return 'Someone has just taken this call.' // things may have changed while the phone was answered
    this.deskLegs.add(leg); this.byLeg.set(leg, c.id); void this.log(c, 'picked_up', { by: user.id, for: to })
    this.claim(c, user.id, leg) // the colleague's phone stops ringing; whoever rang them goes on to connect the call, as when they answer
    return null
  }

  // ---------- a person's own number
  private async line(tenantId: string, userId: string): Promise<Line | null> {
    return this.db.tenant(tenantId, async q => {
      const u = (await q('select id, (select coalesce(o.record, true) from offices o where o.id = office_id) record, office_id, line_ring_seconds, line_hours, line_greeting, line_missed_to, mobile, mobile_mode from users where id = $1 and active', [userId]))[0]; if (!u) return null
      const { tz, holidays } = await clockOf(q, u.office_id)
      return { id: u.id, record: u.record !== false, ring: u.line_ring_seconds, open: isOpen(u.line_hours, u.line_hours ? holidays : [], tz), greeting: u.line_greeting, missedTo: u.line_missed_to, mobile: u.mobile, mobileMode: u.mobile ? u.mobile_mode : 'off' }
    })
  }
  /** greeting → browser and mobile → department or the person's own voicemail. */
  private async personal(c: Live, userId: string, transferred = false, /** A colleague sent this caller, so closed hours do not matter. */ anyHour = transferred): Promise<void> {
    const p = await this.line(c.tenantId, userId)
    if (!transferred) { c.record = p?.record ?? true; await this.say(c, c.record ? DEFAULT_TEXT.greeting : DEFAULT_TEXT.greetingPlain); if (c.over) return }
    if (p && (p.open || anyHour)) {
      const browser = () => this.ringAll(c, [userId], p.ring), mobile = () => this.ringMobile(c, p)
      const got = p.mobileMode === 'both' ? await firstTrue([browser(), mobile()]) : await browser() || (p.mobileMode === 'missed' && !c.over && await mobile())
      if (got) { await this.quiet(`uuid_break ${c.customerUuid} all`); return this.join(c) }
      if (c.over) return
    }
    if (p?.missedTo) {
      await this.quiet(`uuid_break ${c.customerUuid} all`)
      await this.db.tenant(c.tenantId, q => q('update calls set department_id = $2, direct_user_id = null where id = $1', [c.id, p.missedTo]))
      return this.route(c, p.missedTo, true)
    }
    await this.voicemail(c, p?.greeting || DEFAULT_TEXT.voicemail)
  }
  /** Costs money like any outgoing call, so it obeys the same limits. The person must press 1, otherwise their mobile's own voicemail would take the customer. */
  private async ringMobile(c: Live, p: Line): Promise<boolean> {
    const to = p.mobile!, busy = this.ofUser(p.id)
    if (this.monitors.has(p.id) || (busy && busy !== c) || !GATEWAYS.has(c.carrier) || destination(to) !== 'ok') return false
    // An incoming call keeps reaching the person during a billing hold, as on the browser.
    const ok = await this.db.tenant(c.tenantId, async q => (await q(`select calling_enabled and suspended_at is null and (select coalesce(sum(cost_estimate), 0) from calls where started_at > now() - interval '24 hours' and not room_line) < max_spend_per_day and (select count(*) from calls where ended_at is null and not room_line) <= max_calls ok from tenants`))[0].ok)
    if (!ok || c.over || c.userId) { if (!ok) void this.log(c, 'mobile_refused'); return false }
    const uuid = randomUUID(), m = c.mobile = { userId: p.id, uuid }, done = () => { void this.kill(uuid); if (c.mobile === m) { c.mobile = undefined; this.emit('lamps') } return false }
    c.state = 'ringing'; if (!c.legs.size) void this.quiet(`uuid_broadcast ${c.customerUuid} ${RINGBACK} aleg`)
    void this.log(c, 'mobile', { user: p.id }); this.emit('lamps')
    const r = await this.esl.bgapi(`originate {origination_uuid=${uuid},originate_timeout=${Math.max(p.ring, 20)},ignore_early_media=true,presence_privacy=true,origination_caller_id_number=${c.line.slice(1)},origination_caller_id_name=${c.line.slice(1)},media_timeout=120000,hangup_after_bridge=true}sofia/gateway/${c.carrier}/${to.slice(1)} &park()`).catch(() => '-ERR')
    if (!r.startsWith('+OK')) return done()
    c.mobileAt ??= Date.now()
    if (c.over || c.userId || c.mobile !== m) return done()
    this.byLeg.set(uuid, c.id)
    const key = await this.ask(uuid, DEFAULT_TEXT.mobile, ['1'])
    if (key !== '1' || c.over || c.userId) { this.byLeg.delete(uuid); return done() }
    c.onMobile = true; this.claim(c, p.id, uuid); return true
  }
  private async voicemail(c: Live, text: string) {
    await this.quiet(`uuid_break ${c.customerUuid} all`)
    c.state = 'voicemail'
    await this.say(c, text)
    if (!c.over) await this.play(c.customerUuid, `${this.cfg.soundsDir}/beep.wav`)
    if (c.over) return
    c.recordFile = `${this.cfg.recordingsDir}/${c.tenantId}/${c.id}.wav`; c.voicemailAt = Date.now()
    // Not uuid_record: on a call that is not bridged yet it writes silence (checked on 1.11.5).
    await this.quiet(`uuid_broadcast ${c.customerUuid} record::${c.recordFile} aleg`)
    setTimeout(() => { if (!c.over) void this.kill(c.customerUuid) }, 120_000).unref()
  }

  // ---------- shared
  private async say(c: Live, text: string, leg = c.customerUuid) { const file = await this.cfg.speak(text, !c.record); if (!c.over) await this.play(leg, file) }
  /** Plays a file and waits for its end, a hangup, or one minute. */
  private play(uuid: string, file: string): Promise<void> {
    return new Promise(resolve => {
      const stop = () => { clearTimeout(timer); this.esl.off('event', on); resolve() }
      const on = (e: Headers) => { if (e['Unique-ID'] === uuid && (e['Event-Name'] === 'CHANNEL_HANGUP_COMPLETE' || (e['Event-Name'] === 'PLAYBACK_STOP' && e['Playback-File-Path'] === file))) stop() }
      const timer = setTimeout(stop, 60_000)
      this.esl.on('event', on)
      void this.quiet(`uuid_broadcast ${uuid} ${file} aleg`).then(r => { if (!r.startsWith('+OK')) stop() })
    })
  }
  private async join(c: Live) {
    if (c.over) return
    // Without this, restarting the service would close the socket and throw a live caller back into the fallback dialplan.
    if (c.dir === 'in') await this.quiet(`uuid_setvar ${c.customerUuid} socket_resume false`)
    await this.quiet(`uuid_break ${c.agentUuid} all`)
    const file = `${this.cfg.recordingsDir}/${c.tenantId}/${c.id}.wav`
    if (c.record) {
      await this.quiet(`uuid_setvar ${c.customerUuid} RECORD_STEREO true`)
      if ((await this.quiet(`uuid_record ${c.customerUuid} start ${file} ${this.cfg.maxCallSeconds}`)).startsWith('+OK')) { c.recordFile = file; c.recording = true }
    }
    await this.quiet(`sched_hangup +${this.cfg.maxCallSeconds} ${c.customerUuid} ALLOTTED_TIMEOUT`)
    const ok = await this.bridge(c.customerUuid, c.agentUuid!)
    if (c.over) return
    if (!ok) return this.end(c, 'failed', 'BRIDGE')
    c.answeredAt ??= Date.now(); c.state = 'active'; this.tell(c)
    if (c.recording) void this.streamStart(c).catch(e => console.error('live text:', e.message))
    await this.db.tenant(c.tenantId, q => q('update calls set answered_at = $2, user_id = $3 where id = $1', [c.id, new Date(c.answeredAt!), c.userId]))
    await this.log(c, 'connected', { user: c.userId, recording: c.recording })
  }
  /** Which call a leg belongs to now, and as whose side. */
  private whose(uuid: string): LegRef | undefined {
    const c = this.live.get(this.byLeg.get(uuid) ?? ''); if (!c || c.appUser) return undefined // a room joined from the app has no calls row to measure
    const at = (side: Side, userId?: string): LegRef => ({ tenantId: c.tenantId, callId: c.id, side, ...(userId ? { userId } : {}) })
    if (uuid === c.customerUuid) return at('customer')
    if (uuid === c.agentUuid) return at('agent', c.mobile?.uuid === uuid ? c.mobile.userId : c.userId)
    if (uuid === c.mobile?.uuid) return at('agent', c.mobile.userId)
    if (uuid === c.third?.uuid) return at('third', c.third.userId)
    const m = c.room?.members.find(x => x.uuid === uuid); if (m) return at('third', m.userId)
    for (const [u, leg] of c.legs) if (leg === uuid) return at('agent', u)
  }
  /** A leg leaves its call before it closes: remember what it was, so its sound quality still lands on that call. */
  private unleg(uuid: string) {
    const ref = this.whose(uuid); this.byLeg.delete(uuid); if (!ref) return
    clearTimeout(this.gone.get(uuid)?.timer)
    const g = { ref, timer: setTimeout(() => { if (this.gone.get(uuid) === g) this.gone.delete(uuid) }, 4 * 3600_000).unref() }; this.gone.set(uuid, g)
  }
  /** The leg has closed and its sound is saved. Its call id stays: with the app and the desk phone ringing together, the answer moves it to the other leg. */
  private closedLeg(uuid: string) { clearTimeout(this.gone.get(uuid)?.timer); this.gone.delete(uuid) }
  /** Runs before the call reacts to the hangup and forgets the leg. */
  private measure(e: Headers) {
    try {
      const uuid = e['Unique-ID'], g = this.gone.get(uuid), ref = this.whose(uuid) ?? g?.ref
      if (g) { clearTimeout(g.timer); this.gone.delete(uuid) }
      const q = ref && parseLeg(e); if (ref && q) void saveLeg(this.db, ref, q).then(() => this.resend(ref.tenantId, ref.callId))
      if (ref) this.emit('leg closed', ref, e) // for the SIP capture
    } catch (err) { console.error('call quality:', (err as Error).message) }
  }
  /** The legs close after the call is saved; one more patch (for both legs together) brings the verdict to the screens. */
  resend(tenantId: string, callId: string) {
    clearTimeout(this.resaving.get(callId)); this.resaving.set(callId, setTimeout(() => { this.resaving.delete(callId); this.emit('saved', tenantId, callId) }, 1000).unref())
  }
  private resaving = new Map<string, NodeJS.Timeout>()
  private onHangup(uuid: string, why: string) {
    const id = this.byLeg.get(uuid), c = id ? this.live.get(id) : undefined
    if (!c) return
    if (uuid === c.customerUuid) {
      if (c.dir === 'out' && !c.answeredAt) return // the attempt failed; runOutgoing gets the exact cause
      const spoke = c.voicemailAt && Date.now() - c.voicemailAt > 2000
      void this.end(c, c.state === 'voicemail' ? (spoke ? 'voicemail' : 'missed') : c.dir === 'out' || c.state === 'active' ? 'answered' : 'abandoned', why)
    } else if (c.room?.members.some(m => m.uuid === uuid)) {
      this.leaveRoom(c, c.room.members.find(m => m.uuid === uuid)!)
    } else if (uuid === c.third?.uuid) {
      void this.thirdLeft(c, c.third).catch(e => console.error('third person:', e.message))
    } else if (uuid === c.agentUuid) {
      if (c.dir === 'out' && c.state === 'connecting') return
      void this.end(c, c.state === 'active' ? 'answered' : c.dir === 'out' ? 'cancelled' : 'missed', why)
    }
  }
  private mine(userId: string, callId: string) {
    const c = this.live.get(callId)
    if (!c || (c.userId !== userId && !c.legs.has(userId) && c.third?.userId !== userId && !c.room?.members.some(m => m.userId === userId))) throw new CallError({ code: 'gone', message: 'This call has already ended.' })
    return c
  }
  async hangup(userId: string, callId: string) {
    { const c = this.live.get(callId), m = c?.room?.members.find(x => x.userId === userId); if (c && m && c.userId !== userId) return this.leaveRoom(c, m) }
    const i = this.intercoms.get(callId); if (i && (i.from === userId || i.to === userId)) return this.endIntercom(i, !i.answeredAt && i.to === userId)
    const c = this.mine(userId, callId)
    if (c.third?.userId === userId) return void await this.kill(c.third.uuid, c.third.state === 'ringing' ? 'CALL_REJECTED' : 'NORMAL_CLEARING')
    if (c.userId !== userId) return void await this.kill(c.legs.get(userId), 'CALL_REJECTED')
    if (c.third && c.third.state !== 'together') throw new CallError({ code: 'state', message: 'The customer is on hold. Go back to them or hand the call over first.' })
    if (c.state === 'active' && c.dir === 'in' && !c.third && !c.room && Date.now() - c.answeredAt! >= (this.cfg.surveyAfter ?? 20_000) && await this.survey(c, userId)) return
    await this.end(c, c.state === 'active' ? 'answered' : 'cancelled', 'NORMAL_CLEARING')
  }
  /** The agent is done; the customer stays for one question. False: there is no question, hang up as usual. */
  private async survey(c: Live, userId: string): Promise<boolean> {
    const t = await this.db.tenant(c.tenantId, async q => (await q('select survey_enabled, survey_text from tenants'))[0]).catch(() => null); if (!t?.survey_enabled || c.over || c.state !== 'active' || c.third) return false
    try { await this.release(userId, c.id, 90) } catch { return c.over }
    const leg = c.customerUuid; this.unleg(leg); await this.end(c, 'answered', 'NORMAL_CLEARING', true)
    void (async () => {
      const key = await this.ask(leg, t.survey_text || DEFAULT_TEXT.survey, ['1', '2', '3', '4', '5']); if (!key) return
      await this.db.tenant(c.tenantId, q => q('update calls set rating = $2 where id = $1', [c.id, +key])); this.emit('saved', c.tenantId, c.id, c.userId); await this.play(leg, await this.cfg.speak(DEFAULT_TEXT.thanks))
    })().catch(e => console.error('rating:', e.message)).finally(() => this.kill(leg))
    return true
  }
  /** Takes the customer off the bridge without hanging up, closes this person's part of the call and its recording. */
  private async release(userId: string, callId: string, /** Hang up after so many seconds if this service dies meanwhile. */ seconds?: number) {
    const c = this.mine(userId, callId)
    if (c.userId !== userId || c.state !== 'active') throw new CallError({ code: 'state', message: 'This works only during a conversation.' })
    if (c.third) throw new CallError({ code: 'state', message: 'Finish with the third person first.' })
    if (c.room) throw new CallError({ code: 'state', message: 'In a group call you can only end the call.' })
    await this.streamStop(c); if (c.recordFile) await this.quiet(`uuid_record ${c.customerUuid} stop ${c.recordFile}`)
    await this.quiet(`uuid_setvar ${c.customerUuid} hangup_after_bridge false`)
    if (seconds) await this.quiet(`uuid_setvar ${c.customerUuid} park_timeout ${seconds}`)
    // Parking the customer drops the agent's leg. Forget that leg first, or its hangup would end the whole call.
    this.unleg(c.agentUuid!)
    if (!(await this.quiet(`uuid_park ${c.customerUuid}`)).startsWith('+OK') || c.over) { await this.end(c, 'answered', 'GONE'); throw new CallError({ code: 'gone', message: 'The customer has already hung up.' }) }
    return c
  }
  async transfer(userId: string, callId: string, to: { userId?: string; deptId?: string }) {
    const before = this.mine(userId, callId)
    const target = await this.db.tenant(before.tenantId, async q => to.userId ? (await q('select id, name from users where id = $1 and active', [to.userId]))[0] : (await q('select id, name from departments where id = $1', [to.deptId ?? null]))[0])
    if (!target || to.userId === userId) throw new CallError({ code: 'target', message: 'Choose another person or department.' })
    if (to.userId && (!this.online(to.userId) || this.busy(to.userId))) throw new CallError({ code: 'target', message: `${target.name} cannot take a call right now.` })
    const old = await this.release(userId, callId)
    const id = await this.db.tenant(old.tenantId, async q => (await q("insert into calls (tenant_id, direction, customer, line, carrier, department_id, transferred_from, direct_user_id) values ($1,'in',$2,$3,$4,$5,$6,$7) returning id", [old.tenantId, old.customer, old.line, old.carrier, to.deptId ?? null, old.id, to.userId ?? null]))[0].id as string)
    const c: Live = { id, tenantId: old.tenantId, dir: 'in', customer: old.customer, line: old.line, carrier: old.carrier, state: 'connecting', startedAt: Date.now(), customerUuid: old.customerUuid, legs: new Map(), over: false, recording: false, record: old.record, extraCost: 0 }
    this.live.set(c.id, c); this.byLeg.set(c.customerUuid, c.id) // from here a hangup by the customer belongs to the new part
    const left = old.over // the customer hung up while we were writing to the database
    void this.log(old, 'transferred', { to: target.id, name: target.name })
    await this.end(old, 'answered', 'TRANSFER', true)
    if (left) return this.end(c, 'abandoned', 'GONE')
    const next = async () => {
      return to.deptId ? this.route(c, to.deptId, true) : this.personal(c, to.userId!, true)
    }
    next().catch(e => { console.error('transfer:', e.message); return this.end(c, 'missed', 'INTERNAL') })
  }
  /** Leaves the prepared message on the customer's answering machine while this person moves on. */
  async dropVoicemail(userId: string, callId: string) {
    if (this.mine(userId, callId).dir !== 'out') throw new CallError({ code: 'state', message: 'Messages can be left only on calls you placed.' })
    const c = await this.release(userId, callId), file = await this.cfg.speak((await this.db.tenant(c.tenantId, q => q('select drop_text from tenants')))[0].drop_text || DEFAULT_TEXT.drop)
    this.unleg(c.customerUuid); void this.log(c, 'voicemail_dropped')
    await this.end(c, 'answered', 'VOICEMAIL_DROP', true, 'voicemail')
    void this.play(c.customerUuid, file).finally(() => this.kill(c.customerUuid))
  }

  // ---------- a third person: ask a colleague first, hand over, or talk together
  /** FreeSWITCH answers "+OK" when it has accepted a command, not when it has done it. The next step must wait for the real event, or two steps mix and somebody sits in silence. */
  private until(event: string, uuids: string[], all: boolean, ms = 2000): { done: Promise<boolean>; cancel(): void } {
    const left = new Set(uuids); let finish = (_: boolean) => {}
    const on = (e: Headers) => { if (!left.has(e['Unique-ID'])) return; if (e['Event-Name'] === 'CHANNEL_HANGUP_COMPLETE') finish(false); else if (e['Event-Name'] === event) { left.delete(e['Unique-ID']); if (!all || !left.size) finish(true) } }
    const done = new Promise<boolean>(r => { const t = setTimeout(() => finish(false), ms); finish = x => { clearTimeout(t); this.esl.off('event', on); r(x) } }); this.esl.on('event', on)
    return { done, cancel: () => finish(false) }
  }
  private async bridge(a: string, b: string): Promise<boolean> {
    for (let i = 0; i < 3; i++) { const w = this.until('CHANNEL_BRIDGE', [a, b], false); if (!(await this.quiet(`uuid_bridge ${a} ${b}`)).startsWith('+OK')) { w.cancel(); await new Promise(r => setTimeout(r, 150)); continue } if (await w.done) return true }
    return false
  }
  /** Takes a leg, and the one it is connected to, off the bridge and keeps both. */
  private async park(uuid: string, other?: string): Promise<boolean> { const w = this.until('CHANNEL_PARK', other ? [uuid, other] : [uuid], true); if (!(await this.quiet(`uuid_transfer ${uuid} ${other ? '-both ' : ''}park inline`)).startsWith('+OK')) { w.cancel(); return false } await w.done; return true }
  private async afterBridge(uuid: string, stay: boolean) { await this.quiet(`uuid_setvar ${uuid} hangup_after_bridge ${!stay}`); await this.quiet(`uuid_setvar ${uuid} park_after_bridge ${stay}`) }
  private music(c: Live): () => Promise<unknown> {
    let on = true
    void (async () => { while (on && !c.over) { const t = Date.now(); await this.play(c.customerUuid, `${this.cfg.soundsDir}/hold.wav`); if (Date.now() - t < 1000) await new Promise(r => setTimeout(r, 1000)) } })().catch(e => console.error('music:', e.message))
    return () => { if (!on) return Promise.resolve(); on = false; return this.quiet(`uuid_break ${c.customerUuid} all`) }
  }
  private bill(c: Live, k: Third) { if (k.phone && k.answeredAt) { c.extraCost += cost((Date.now() - k.answeredAt) / 1000, 'out'); k.answeredAt = undefined } }
  private owner(userId: string, callId: string) { const c = this.mine(userId, callId); if (c.userId !== userId || c.state !== 'active') throw new CallError({ code: 'state', message: 'This works only during a conversation.' }); return c }
  async consult(userId: string, callId: string, to: { userId?: string; phone?: string }) {
    const c = this.owner(userId, callId); if (c.third || c.room) throw new CallError({ code: 'state', message: 'Someone else is already in this call.' }); if (c.onMobile) throw new CallError({ code: 'state', message: 'This does not work while you talk on your mobile.' })
    const { phone, name } = await this.target(c, userId, to)
    if (c.over || c.third || c.state !== 'active') throw new CallError({ code: 'gone', message: 'This call has already ended.' }) // things may have changed while the database answered
    const k: Third = c.third = { userId: to.phone ? undefined : to.userId, phone, name, uuid: randomUUID(), state: 'ringing', stopMusic: async () => {} }; this.byLeg.set(k.uuid, c.id)
    await this.holdForThird(c, k)
  }
  /** Checks a colleague or an outside number before they are brought into a call. Outside numbers obey the company's limits. */
  private async target(c: Live, userId: string, to: { userId?: string; phone?: string }) {
    let phone: string | undefined, name = ''
    if (to.phone) {
      if (isEmergency(to.phone)) throw new CallError({ code: 'emergency', message: 'This system cannot reach 911 yet. Use a mobile phone now.' })
      phone = normalize(to.phone) ?? undefined; if (!phone) throw new CallError({ code: 'number', message: 'Enter a 10-digit US number.' }); if (phone === c.customer) throw new CallError({ code: 'target', message: 'This is the customer you are talking to.' })
      const no = await this.db.tenant(c.tenantId, async q => {
        const t = (await q(`select max_calls, max_spend_per_day, ${CAN_CALL} calling_enabled from tenants`))[0], n = (await q("select count(*) filter (where ended_at is null and not room_line)::int active, coalesce(sum(cost_estimate) filter (where started_at > now() - interval '24 hours' and not room_line), 0)::float spent from calls where ended_at is null or started_at > now() - interval '24 hours'"))[0]
        name = (await q('select name from contacts where phone = $1', [phone]))[0]?.name ?? contactName(phone!)
        // The customer asked for this person now, so the hour of the day does not matter. Everything else does.
        return refuse(phone!, { enabled: t.calling_enabled, activeCalls: n.active, maxCalls: t.max_calls, userBusy: false, lastMinute: 0, maxPerMinute: 1, spentToday: n.spent, maxSpend: Number(t.max_spend_per_day), dnc: (await q('select 1 from dnc_entries where phone = $1', [phone])).length > 0, tz: null, overrideHours: true })
      }); if (no) throw new CallError(no); if (!GATEWAYS.has(c.carrier)) throw new CallError({ code: 'line', message: 'This company has no number to call from.' })
    } else {
      const u = (await this.db.tenant(c.tenantId, q => q('select name from users where id = $1 and active', [to.userId ?? null])))[0]; if (!u || to.userId === userId) throw new CallError({ code: 'target', message: 'Choose another person.' }); name = u.name
      if (!this.online(to.userId!) || this.busy(to.userId!)) throw new CallError({ code: 'target', message: `${name} cannot take a call right now.` })
    }
    return { phone, name }
  }
  private async holdForThird(c: Live, k: Third) {
    await this.streamPause(c, true); if (c.recordFile) await this.quiet(`uuid_record ${c.customerUuid} mask ${c.recordFile}`) // what the customer says to themselves on hold is nobody's business
    await this.afterBridge(c.customerUuid, true); await this.afterBridge(c.agentUuid!, true)
    await this.quiet(`uuid_setvar ${c.customerUuid} park_timeout 900`) // if this service dies now, the customer is not left with silence for hours
    if (!await this.park(c.customerUuid, c.agentUuid)) { this.unleg(k.uuid); c.third = undefined; throw new CallError({ code: 'gone', message: 'The customer has already hung up.' }) }
    if (c.over) return; k.stopMusic = this.music(c); this.tell(c); void this.log(c, 'third_called', { to: k.userId ?? k.phone })
    void this.quiet(`uuid_broadcast ${c.agentUuid} ${RINGBACK} aleg`)
    void this.reach(c, k).catch(e => { console.error('third person:', e.message); return this.backToCustomer(c, k, `${k.name} could not be reached.`) })
  }
  // ---------- a group call: the owner adds people straight into the conversation
  private roomOf(userId: string, callId: string) { const c = this.owner(userId, callId); if (c.third && c.third.state !== 'together') throw new CallError({ code: 'state', message: 'Finish with the person you are asking first.' }); if (c.onMobile) throw new CallError({ code: 'state', message: 'This does not work while you talk on your mobile.' }); return c }
  private async members(room: string): Promise<{ id: string; uuid: string }[]> { try { const r = await this.esl.api(`conference ${room} json_list`); return r.startsWith('[') ? (JSON.parse(r)[0]?.members ?? []).map((m: { id: number; uuid: string }) => ({ id: String(m.id), uuid: m.uuid })) : [] } catch { return [] } }
  /** Moves the customer and the owner of the call, and a third person who talks with them, into a room. Their recording goes on, because it belongs to the customer's leg. */
  private async openRoom(c: Live) {
    const room = { name: 'sy' + c.id.replace(/-/g, ''), members: [] as Member[] }, k = c.third
    for (const u of [c.customerUuid, c.agentUuid!]) await this.afterBridge(u, true)
    // Off the bridge first, and only then each into the room: moving both legs in one step sometimes left one of them parked in silence.
    if (!await this.park(c.customerUuid, c.agentUuid) || c.over) throw new CallError({ code: 'gone', message: 'The customer has already hung up.' })
    const into = (u: string) => this.quiet(`uuid_transfer ${u} conference:${room.name}@sy inline`)
    for (const u of [c.customerUuid, c.agentUuid!]) await into(u)
    if (k) { room.members.push({ key: k.uuid.slice(0, 8), uuid: k.uuid, userId: k.userId, phone: k.phone, name: k.name, state: 'in', muted: false, answeredAt: k.answeredAt }); c.third = undefined; await this.quiet(`uuid_transfer ${k.uuid} conference:${room.name}@sy inline`) }
    c.room = room
    for (let i = 0; i < 30 && !c.over; i++) { const m = await this.members(room.name), out = [c.customerUuid, c.agentUuid!].filter(u => !m.some(x => x.uuid === u)); if (!out.length) break; if (i % 10 === 9) for (const u of out) await into(u); await new Promise(r => setTimeout(r, 100)) }
    void this.log(c, 'group_call')
  }
  async addToRoom(userId: string, callId: string, to: { userId?: string; phone?: string }) {
    const c = this.roomOf(userId, callId); if ((c.room?.members.length ?? (c.third ? 1 : 0)) >= ROOM_MAX) throw new CallError({ code: 'state', message: `A group call can have ${ROOM_MAX + 2} people at most.` })
    if (to.userId && c.room?.members.some(m => m.userId === to.userId)) throw new CallError({ code: 'target', message: 'This person is already in the call.' })
    const { phone, name } = await this.target(c, userId, to); if (c.over || c.state !== 'active') throw new CallError({ code: 'gone', message: 'This call has already ended.' })
    if (!c.room) await this.openRoom(c); const room = c.room!
    const uuid = randomUUID(), m: Member = { key: uuid.slice(0, 8), uuid, userId: to.phone ? undefined : to.userId, phone, name, state: 'ringing', muted: false }; room.members.push(m); this.byLeg.set(uuid, c.id); this.tell(c); void this.log(c, 'added_to_group', { to: m.userId ?? m.phone })
    void (async () => {
      const r = m.userId ? await this.agentLeg({ id: c.id, customer: c.customer, dir: 'in' }, uuid, m.userId, 25, `&conference(${room.name}@sy)`)
        : await this.esl.bgapi(`originate {origination_uuid=${uuid},originate_timeout=40,ignore_early_media=true,presence_privacy=true,origination_caller_id_number=${c.line.slice(1)},origination_caller_id_name=${c.line.slice(1)},media_timeout=120000}sofia/gateway/${c.carrier}/${m.phone!.slice(1)} &park()`)
      if (r.startsWith('+OK')) m.uuid = this.adopt(uuid, r)
      if (c.over || !room.members.includes(m)) return void await this.kill(m.uuid)
      if (!r.startsWith('+OK')) { this.unleg(uuid); room.members = room.members.filter(x => x !== m); c.news = `${m.name} did not answer.`; this.tell(c); c.news = undefined; return }
      m.answeredAt = Date.now()
      if (m.phone && c.record) { await this.say(c, DEFAULT_TEXT.notice, m.uuid); if (c.over || !room.members.includes(m)) return; await this.quiet(`uuid_transfer ${m.uuid} conference:${room.name}@sy inline`) } // everyone on a recorded call has to know
      m.state = 'in'; this.tell(c)
    })().catch(e => { console.error('group call:', e.message); this.leaveRoom(c, m) })
  }
  private leaveRoom(c: Live, m: Member) {
    if (!c.room?.members.includes(m)) return; this.unleg(m.uuid); c.room.members = c.room.members.filter(x => x !== m); void this.kill(m.uuid)
    if (m.phone && m.answeredAt) c.extraCost += cost((Date.now() - m.answeredAt) / 1000, 'out')
    if (m.userId) this.emit('call', m.userId, { id: c.id, dir: 'in', customer: c.customer, line: c.line, state: 'ended', startedAt: c.startedAt, recording: false, status: 'answered-elsewhere', mine: false, guest: true } satisfies CallView)
    if (!c.over) { c.news = m.state === 'in' ? `${m.name} left the call.` : undefined; this.tell(c); c.news = undefined }
  }
  /** The owner of the call takes someone out, or silences them; a colleague in the call may only leave. */
  async roomMember(userId: string, callId: string, key: string, what: 'remove' | 'mute' | 'unmute') {
    const c = this.owner(userId, callId), m = c.room?.members.find(x => x.key === key); if (!m) throw new CallError({ code: 'gone', message: 'This person is no longer in the call.' })
    if (what === 'remove') return this.leaveRoom(c, m)
    const id = (await this.members(c.room!.name)).find(x => x.uuid === m.uuid)?.id; if (!id) throw new CallError({ code: 'state', message: 'Wait until they have joined.' })
    if (!(await this.quiet(`conference ${c.room!.name} ${what} ${id}`)).startsWith('+OK')) throw new CallError({ code: 'state', message: 'That did not work. Try again.' })
    m.muted = what === 'mute'; this.tell(c)
  }

  private async reach(c: Live, k: Third) {
    const r = k.userId ? await this.agentLeg({ id: c.id, customer: c.customer, dir: 'in' }, k.uuid, k.userId, 25)
      : await this.esl.bgapi(`originate {origination_uuid=${k.uuid},originate_timeout=40,ignore_early_media=true,presence_privacy=true,origination_caller_id_number=${c.line.slice(1)},origination_caller_id_name=${c.line.slice(1)},media_timeout=120000}sofia/gateway/${c.carrier}/${k.phone!.slice(1)} &park()`)
    if (r.startsWith('+OK')) k.uuid = this.adopt(k.uuid, r)
    if (c.over || c.third !== k) return void await this.kill(k.uuid)
    if (!r.startsWith('+OK')) return this.backToCustomer(c, k, `${k.name} did not answer.`)
    k.answeredAt = Date.now()
    if (k.phone && c.record) { await this.say(c, DEFAULT_TEXT.notice, k.uuid); if (c.over || c.third !== k) return } // everyone on a recorded call has to know
    await this.quiet(`uuid_break ${c.agentUuid} all`); await this.afterBridge(k.uuid, true)
    if (!await this.bridge(c.agentUuid!, k.uuid)) return this.backToCustomer(c, k, `${k.name} could not be connected.`)
    if (c.over || c.third !== k) return; k.state = 'talking'; this.tell(c)
  }
  /** The customer and the agent hear each other again, and the recording goes on. */
  private async rejoin(c: Live, k: Third) {
    await k.stopMusic(); for (const u of [c.customerUuid, c.agentUuid!]) await this.afterBridge(u, false); await this.quiet(`uuid_setvar ${c.customerUuid} park_timeout`)
    if (c.over) return false; if (!await this.bridge(c.customerUuid, c.agentUuid!)) { if (!c.over) await this.end(c, 'answered', 'BRIDGE'); return false }
    if (c.recordFile && c.recording && (await this.quiet(`uuid_record ${c.customerUuid} unmask ${c.recordFile}`)).startsWith('+OK')) await this.streamPause(c, false); return !c.over
  }
  private forget(c: Live, k: Third) { this.bill(c, k); this.unleg(k.uuid); c.third = undefined; void this.kill(k.uuid); if (k.userId) this.emit('call', k.userId, { id: c.id, dir: 'in', customer: c.customer, line: c.line, state: 'ended', startedAt: c.startedAt, recording: false, status: 'answered-elsewhere', mine: false, guest: true } satisfies CallView) }
  private async backToCustomer(c: Live, k: Third, news?: string) {
    if (c.over || c.third !== k) return; const together = k.state === 'together'
    if (!together) { await (k.state === 'talking' ? this.park(c.agentUuid!, k.uuid) : this.park(c.agentUuid!)); if (c.over || c.third !== k) return }
    this.forget(c, k); if (!together && !await this.rejoin(c, k)) return
    c.news = news; this.tell(c); c.news = undefined
  }
  private thirdLeft(c: Live, k: Third) { if (k.state === 'ringing') return Promise.resolve(); return this.backToCustomer(c, k, `${k.name} left the call.`) } // while it rings, the failed attempt itself reports it
  async consultBack(userId: string, callId: string) { const c = this.owner(userId, callId); if (c.third) await this.backToCustomer(c, c.third) }
  private talking(userId: string, callId: string) { const c = this.owner(userId, callId), k = c.third; if (!k || k.state === 'ringing') throw new CallError({ code: 'state', message: 'Wait until they answer.' }); return { c, k } }
  async consultJoin(userId: string, callId: string) {
    const { c, k } = this.talking(userId, callId); if (k.state === 'together') return
    await this.park(c.agentUuid!, k.uuid); if (c.over || c.third !== k) return; if (!await this.rejoin(c, k) || c.third !== k) return
    // The third person is attached to the agent's leg and is heard by both sides.
    for (const v of ['eavesdrop_whisper_aleg', 'eavesdrop_whisper_bleg']) await this.quiet(`uuid_setvar ${k.uuid} ${v} true`); await this.afterBridge(k.uuid, false)
    if (!(await this.quiet(`uuid_transfer ${k.uuid} eavesdrop:${c.agentUuid} inline`)).startsWith('+OK')) return this.backToCustomer(c, k, `${k.name} could not be connected.`)
    k.state = 'together'; this.tell(c); void this.log(c, 'third_joined', { to: k.userId ?? k.phone })
  }
  /** The colleague keeps the customer. Their part is a call of its own, like any transfer. */
  async consultHandOver(userId: string, callId: string) {
    const { c: old, k } = this.talking(userId, callId); if (!k.userId) throw new CallError({ code: 'target', message: 'A call can be handed over only to a colleague.' })
    const id = await this.db.tenant(old.tenantId, async q => (await q("insert into calls (tenant_id, direction, customer, line, carrier, transferred_from, direct_user_id) values ($1,'in',$2,$3,$4,$5,$6) returning id", [old.tenantId, old.customer, old.line, old.carrier, old.id, k.userId]))[0].id as string)
    const c: Live = { id, tenantId: old.tenantId, dir: 'in', customer: old.customer, line: old.line, carrier: old.carrier, state: 'connecting', startedAt: Date.now(), userId: k.userId, agentUuid: k.uuid, customerUuid: old.customerUuid, legs: new Map(), over: false, recording: false, record: old.record, extraCost: 0 }
    const lost = old.over || old.third !== k
    if (!lost) { old.third = undefined; await k.stopMusic(); await this.streamStop(old); if (old.recordFile) await this.quiet(`uuid_record ${old.customerUuid} stop ${old.recordFile}`) }
    // The customer left before the colleague got them: marked so nobody is mailed about a missed call.
    this.live.set(c.id, c); if (lost || old.over) return this.end(c, 'abandoned', 'GONE_BEFORE_HANDOVER', lost)
    this.unleg(old.agentUuid!); this.byLeg.set(c.customerUuid, c.id); this.byLeg.set(c.agentUuid!, c.id)
    // The colleague first: in a three-way talk they hang on the agent's leg, which closes as soon as the customer is taken off it.
    for (const u of k.state === 'together' ? [k.uuid, old.customerUuid] : [k.uuid]) { if (u === old.customerUuid) await this.afterBridge(u, true); await this.park(u) }
    await this.quiet(`uuid_setvar ${c.customerUuid} park_timeout`); void this.log(old, 'transferred', { to: k.userId, name: k.name }); await this.end(old, 'answered', 'TRANSFER', true)
    for (const u of [c.customerUuid, c.agentUuid!]) await this.afterBridge(u, false)
    await this.join(c)
  }

  // ---------- parking: on hold where any colleague can pick it up
  parkedOf(tenantId: string): ParkedView[] { return this.parked.filter(p => p.c.tenantId === tenantId).map(p => ({ id: p.c.id, slot: p.slot, customer: p.c.customer, by: p.by, since: p.since, ringing: p.ringing })) }
  private unpark(p: Parked) { this.parked = this.parked.filter(x => x !== p); this.emit('parked', p.c.tenantId) }
  async parkCall(userId: string, callId: string): Promise<number> {
    const { tenantId } = this.mine(userId, callId); if (this.parked.filter(p => p.c.tenantId === tenantId).length >= 20) throw new CallError({ code: 'state', message: 'Too many calls are parked already.' })
    const old = await this.release(userId, callId, 3600)
    const row = await this.db.tenant(old.tenantId, async q => (await q("insert into calls (tenant_id, direction, customer, line, carrier, department_id, transferred_from) select tenant_id, 'in', customer, line, carrier, department_id, id from calls where id = $1 returning id, department_id", [old.id]))[0])
    const c: Live = { id: row.id, tenantId: old.tenantId, dir: 'in', customer: old.customer, line: old.line, carrier: old.carrier, state: 'parked', startedAt: Date.now(), customerUuid: old.customerUuid, legs: new Map(), over: false, recording: false, record: old.record, extraCost: 0, need: old.need }
    this.live.set(c.id, c); this.byLeg.set(c.customerUuid, c.id); const left = old.over
    await this.end(old, 'answered', 'PARKED', true, 'parked'); if (left || c.over) { if (!c.over) await this.end(c, 'abandoned', 'GONE'); throw new CallError({ code: 'gone', message: 'The customer has already hung up.' }) }
    const used = new Set(this.parked.filter(p => p.c.tenantId === c.tenantId).map(p => p.slot)); let slot = 1; while (used.has(slot)) slot++
    const p: Parked = { c, slot, by: userId, since: Date.now(), dept: row.department_id, ringing: false, stop: this.music(c) }; this.parked.push(p); this.emit('parked', c.tenantId)
    void this.remind(p).catch(e => { console.error('parked call:', e.message); this.unpark(p); return this.end(c, 'missed', 'INTERNAL') })
    return slot
  }
  /** Nobody is forgotten: the customer rings back to whoever parked them, and in the end goes to the department. */
  private async remind(p: Parked) {
    const c = p.c, every = this.cfg.parkBack ?? 180_000; let next = p.since + every
    while (!c.over && this.parked.includes(p)) {
      await new Promise(r => setTimeout(r, Math.min(1000, every / 10))); const now = Date.now(); if (c.over || !this.parked.includes(p)) return; if (p.ringing || now < next) continue
      if (now >= p.since + every * 4) {
        this.unpark(p); await p.stop(); await this.quiet(`uuid_setvar ${c.customerUuid} park_timeout`); await this.park(c.customerUuid); if (c.over) return // parked afresh, so the old time limit does not count any more
        return p.dept ? this.route(c, p.dept, true) : this.personal(c, p.by, true)
      }
      if (!this.online(p.by) || this.busy(p.by)) continue
      p.ringing = true; const got = this.ringAll(c, [p.by], 25, p.stop); this.emit('parked', c.tenantId)
      if (await got) { this.unpark(p); return this.join(c) }
      if (c.over) return; await this.repark(p); next = Date.now() + every / 2
    }
  }
  private async repark(p: Parked) { await this.quiet(`uuid_break ${p.c.customerUuid} all`); p.c.state = 'parked'; p.ringing = false; p.stop = this.music(p.c); this.emit('parked', p.c.tenantId) }
  async pickUp(user: { id: string; tenantId: string }, callId: string) {
    const p = this.parked.find(x => x.c.id === callId && x.c.tenantId === user.tenantId); if (!p || p.ringing) throw new CallError({ code: 'gone', message: 'Someone has just taken this call.' })
    if (this.busy(user.id)) throw new CallError({ code: 'busy', message: 'Finish the current call first.' })
    p.ringing = true; const got = this.ringAll(p.c, [user.id], 15, p.stop, true); this.emit('parked', user.tenantId)
    void got.then(async ok => { if (ok) { this.unpark(p); await this.join(p.c) } else if (!p.c.over) await this.repark(p) }).catch(e => { console.error('parked call:', e.message); this.unpark(p); return this.end(p.c, 'missed', 'INTERNAL') })
  }

  // ---------- colleagues call each other
  private intercomView(i: Intercom, userId: string, over = false, news?: string): CallView { const out = i.from === userId, other = out ? i.to : i.from; return { id: i.id, dir: out ? 'out' : 'in', customer: '', line: '', state: over ? 'ended' : i.answeredAt ? 'active' : out ? 'connecting' : 'ringing', startedAt: i.startedAt, answeredAt: i.answeredAt, recording: false, mine: false, guest: true, intercom: true, by: other, ...(news ? { news } : {}) } }
  private endIntercom(i: Intercom, declined = false) {
    if (!this.intercoms.delete(i.id)) return; void this.kill(i.a); void this.kill(i.b)
    this.emit('call', i.from, this.intercomView(i, i.from, true, i.answeredAt ? undefined : declined ? `${i.names[i.to]} cannot talk right now.` : undefined)); this.emit('call', i.to, this.intercomView(i, i.to, true, i.answeredAt || declined ? undefined : `${i.names[i.from]} tried to call you.`))
  }
  async callColleague(user: { id: string; tenantId: string }, to: string, /** A desk phone that dialled the extension. */ deskLeg?: string) {
    const names = Object.fromEntries((await this.db.tenant(user.tenantId, q => q('select id, name from users where id = any($1) and active', [[user.id, to]]))).map(r => [r.id, r.name])); if (!names[to] || to === user.id) throw new CallError({ code: 'target', message: 'Choose another person.' })
    if (!this.esl.ready) throw new CallError({ code: 'offline', message: 'The phone system is restarting. Try again in a moment.' })
    if (this.busy(user.id)) throw new CallError({ code: 'busy', message: 'Finish the current call first.' }); if (!this.online(to) || this.busy(to)) throw new CallError({ code: 'target', message: `${names[to]} cannot take a call right now.` })
    const i: Intercom = { id: randomUUID(), tenantId: user.tenantId, from: user.id, to, names, a: deskLeg ?? randomUUID(), b: randomUUID(), startedAt: Date.now() }, on = () => this.intercoms.has(i.id); this.intercoms.set(i.id, i); this.emit('call', i.from, this.intercomView(i, i.from))
    void (async () => {
      const a = deskLeg ? '+OK' : await this.agentLeg({ id: i.id, customer: '0', dir: 'out' }, i.a, i.from, 15); i.a = this.adopt(i.a, a); if (!on()) return void await this.kill(i.a); if (!a.startsWith('+OK')) return this.endIntercom(i)
      void this.quiet(`uuid_broadcast ${i.a} ${RINGBACK} aleg`); this.emit('call', i.to, this.intercomView(i, i.to))
      const b = await this.agentLeg({ id: i.id, customer: '0', dir: 'in' }, i.b, i.to, 30); i.b = this.adopt(i.b, b); if (!on()) return void await this.kill(i.b); if (!b.startsWith('+OK')) { const news = `${names[to]} did not answer.`; this.emit('call', i.from, { ...this.intercomView(i, i.from), news }); return this.endIntercom(i) }
      i.answeredAt = Date.now(); await this.quiet(`uuid_break ${i.a} all`); if (!await this.bridge(i.a, i.b)) return this.endIntercom(i); for (const u of [i.from, i.to]) this.emit('call', u, this.intercomView(i, u))
    })().catch(e => { console.error('colleague call:', e.message); this.endIntercom(i) })
    return this.intercomView(i, i.from)
  }

  // ---------- supervisors
  private endMonitor(m: Monitor) { if (this.monitors.get(m.userId) !== m) return; this.monitors.delete(m.userId); void this.kill(m.uuid); this.emit('monitor', m.userId, null) }
  monitorOf(userId: string): MonitorView | null { const m = this.monitors.get(userId); return m ? { id: m.id, agentId: m.agentId, callId: m.callId, mode: m.mode, ready: m.ready } : null }
  async monitor(user: { id: string; tenantId: string }, agentId: string, mode: MonitorMode) {
    const now = this.monitors.get(user.id)
    if (now && now.agentId === agentId) { // only switching between listen, whisper and join
      if (!now.ready) throw new CallError({ code: 'state', message: 'Connecting. Try again in a second.' })
      if (!(await this.quiet(`uuid_recv_dtmf ${now.uuid} ${MODE_KEY[mode]}`)).startsWith('+OK')) throw new CallError({ code: 'gone', message: 'This call has already ended.' })
      now.mode = mode; this.emit('monitor', user.id, this.monitorOf(user.id)); return this.auditMonitor(user, now)
    }
    const c = this.ofUser(agentId)
    if (!c || c.tenantId !== user.tenantId || c.userId !== agentId || c.state !== 'active' || c.third || c.room) throw new CallError({ code: 'gone', message: 'This person is not in a conversation.' })
    if (agentId === user.id || this.busy(user.id)) throw new CallError({ code: 'busy', message: 'Finish your own call first.' })
    const m: Monitor = { id: randomUUID(), tenantId: user.tenantId, userId: user.id, uuid: randomUUID(), agentId, callId: c.id, mode, ready: false }
    this.monitors.set(user.id, m); await this.auditMonitor(user, m); this.emit('monitor', user.id, this.monitorOf(user.id))
    const first: Record<string, string | boolean> = { eavesdrop_enable_dtmf: true, ...(mode !== 'listen' ? { eavesdrop_whisper_bleg: true } : {}), ...(mode === 'join' ? { eavesdrop_whisper_aleg: true } : {}) }
    void this.agentLeg({ id: m.id, customer: c.customer, dir: 'out' }, m.uuid, user.id, 15, `&eavesdrop(${c.agentUuid})`, first).then(r => {
      m.uuid = this.adopt(m.uuid, r)
      if (!r.startsWith('+OK') || this.monitors.get(user.id) !== m) { this.endMonitor(m); return void this.kill(m.uuid) }
      m.ready = true; this.emit('monitor', user.id, this.monitorOf(user.id))
    }).catch(() => this.endMonitor(m))
  }
  /** Who may see what is said on a call as it happens: its agent and the supervisors listening to it. Nobody once it has ended. */
  audience(callId: string): string[] { const c = this.live.get(callId); if (!c?.userId || c.over) return []; return [c.userId, ...[...this.monitors.values()].filter(m => m.callId === callId && m.tenantId === c.tenantId && m.ready).map(m => m.userId)] }
  /** The company and the agent of a call in progress, for its hints. */
  liveCall(callId: string) { const c = this.live.get(callId); return c?.userId && !c.over ? { tenantId: c.tenantId, userId: c.userId, liveOff: !!c.liveOff } : null }
  stopMonitor(userId: string) { const m = this.monitors.get(userId); if (m) this.endMonitor(m) }
  private auditMonitor(u: { id: string; tenantId: string }, m: Monitor) { return this.db.tenant(u.tenantId, q => q("insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,'call_monitored',$3)", [u.tenantId, u.id, JSON.stringify({ id: m.agentId, mode: m.mode, call: m.callId })])) }

  async pauseRecording(userId: string, callId: string, paused: boolean) {
    const c = this.mine(userId, callId)
    if (c.userId !== userId || c.state !== 'active' || !c.recordFile || (c.third && c.third.state !== 'together')) throw new CallError({ code: 'state', message: 'There is no recording to change.' })
    if (paused) await this.streamPause(c, true) // even if the mask fails: what follows may be card details
    if (!(await this.quiet(`uuid_record ${c.customerUuid} ${paused ? 'mask' : 'unmask'} ${c.recordFile}`)).startsWith('+OK')) throw new CallError({ code: 'recording', message: 'The recording could not be changed. Do not read card details aloud.' })
    c.recording = !paused; this.tell(c); if (!paused) await this.streamPause(c, false)
    await this.log(c, paused ? 'recording_paused' : 'recording_resumed')
  }
  /** keepCustomer: this person is done, but the customer stays on the line for someone or something else. shown: the status to show on screen. */
  private async end(c: Live, status: string, why: string, keepCustomer = false, shown = status) {
    if (c.over) return
    c.over = true
    if (c.appUser) { this.unleg(c.customerUuid); void this.kill(c.customerUuid); this.live.delete(c.id); this.roomLeft(c); return } // no row to save
    void this.streamStop(c)
    const people = this.people(c), legs = [...c.legs.values(), ...(c.room?.members.map(m => m.uuid) ?? [])]; for (const m of c.room?.members ?? []) if (m.phone && m.answeredAt) c.extraCost += cost((Date.now() - m.answeredAt) / 1000, 'out'); if (c.third) { void c.third.stopMusic(); this.bill(c, c.third); legs.push(c.third.uuid) }
    for (const leg of [c.agentUuid, c.mobile?.uuid, keepCustomer ? undefined : c.customerUuid, ...legs]) if (leg) { this.unleg(leg); void this.kill(leg) }
    this.live.delete(c.id); this.roomLeft(c); if (c.userId) this.lastCall.set(c.userId, Date.now()); const p = this.parked.find(x => x.c === c); if (p) { this.unpark(p); void p.stop() }
    const from = c.dir === 'in' ? c.startedAt : c.answeredAt, secs = from ? (Date.now() - from) / 1000 : 0
    const keep = c.recordFile && (status === 'voicemail' || status === 'answered')
    let saved = false
    try {
      await this.db.tenant(c.tenantId, async q => {
        await q('update calls set ended_at = now(), status = $2, hangup_cause = $3, answered_at = coalesce(answered_at, $4), cost_estimate = $5, record = $6 where id = $1', [c.id, status, why.slice(0, 60), c.answeredAt ? new Date(c.answeredAt) : null, cost(secs, c.dir) + (c.mobileAt ? cost((Date.now() - c.mobileAt) / 1000, 'out') : 0) + c.extraCost, c.record])
        if (keep) await q('insert into recordings (call_id, tenant_id, kind, path) values ($1,$2,$3,$4) on conflict do nothing', [c.id, c.tenantId, status === 'voicemail' ? 'voicemail' : 'call', `${c.tenantId}/${c.id}.wav`])
        if (!c.roomCall) await trackCallback(q, { tenantId: c.tenantId, dir: c.dir, customer: c.customer, status, callId: c.id, userId: c.userId }) // a guest of a meeting is nobody to call back
      }); saved = true
    } catch (e) { console.error('saving call:', (e as Error).message) }
    this.tell(c, people, shown)
    this.emit('saved', c.tenantId, c.id, c.userId)
    // Listeners read the saved row, so an unsaved call has nothing for them.
    if (saved) this.emit('ended', c.tenantId, c.id, status, c.voicemailAt ? Math.round((Date.now() - c.voicemailAt) / 1000) : 0)
  }
  liveCount() { return this.live.size + this.intercoms.size }
  /** A closed company: every call it has ends now, ringing, queued and parked ones too. */
  async endCompany(tenantId: string) {
    for (const c of [...this.live.values()]) if (c.tenantId === tenantId) await this.end(c, c.state === 'active' ? 'answered' : 'cancelled', 'COMPANY_CLOSED')
    for (const i of [...this.intercoms.values()]) if (i.tenantId === tenantId) this.endIntercom(i)
    this.queue = this.queue.filter(w => w.c.tenantId !== tenantId); this.emit('queue', tenantId) // promised call-backs are not made
  }
  /** For the watcher. Never throws: a broken database is part of the answer. */
  async status(): Promise<Status> {
    const s: Status = { database: false, telephony: this.esl.ready, liveCalls: this.live.size, failedCalls: 0, recentCalls: 0, spending: [] }
    try {
      for (const t of await this.db.system('select * from tenant_ids() id')) {
        const r = (await this.db.tenant(t.id, q => q(`select t.name, t.max_spend_per_day::float max, (select coalesce(sum(cost_estimate), 0)::float from calls where started_at > now() - interval '24 hours' and not room_line) spent,
          (select count(*)::int from calls where direction = 'out' and ended_at > now() - interval '15 minutes') recent, (select count(*)::int from calls where direction = 'out' and status = 'failed' and hangup_cause <> 'BROWSER_OFFLINE' and ended_at > now() - interval '15 minutes') failed from tenants t`)))[0]
        s.recentCalls += r.recent; s.failedCalls += r.failed; if (r.max > 0) s.spending.push({ company: r.name, percent: r.spent / r.max * 100 })
      }
      const b = (await this.db.system('select * from transcript_backlog()'))[0]; s.text = { waiting: b.waiting, oldestHours: b.oldest_hours, failed: b.failed }
      const o = (await this.db.system('select * from outbox_backlog()'))[0]; s.links = { late: o.late, broken: o.broken }
      const a = (await this.db.system('select * from insight_backlog()'))[0]; s.ai = { waiting: a.waiting, oldestHours: a.oldest_hours, failed: a.failed }
      s.database = true
    } catch (e) { console.error('status:', (e as Error).message) }
    return s
  }
  /** After FreeSWITCH comes back, close calls whose customer is no longer there. */
  private async reconcile() {
    for (const c of [...this.live.values()]) {
      if (c.state === 'connecting' || (c.dir === 'out' && !c.answeredAt)) continue
      if (await this.quiet(`uuid_exists ${c.customerUuid}`) === 'false') await this.end(c, c.state === 'active' ? 'answered' : 'interrupted', 'LOST')
    }
  }
}
