import { createHmac } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import type { Db } from './db.ts'
import type { Esl, Headers } from './esl.ts'

/** What a colleague's lamp on a desk phone shows. A break or away counts as free: the lamp answers "can I hand a call to them now". */
export type Lamp = 'idle' | 'ringing' | 'busy'
export type LampStates = Map<string, { tenantId: string; lamp: Lamp }>
/** The presence id of a person on desk phones. FreeSWITCH knows no companies, so the id is unguessable and tied to the company: a phone that subscribes to anything else learns nothing. */
export const blfToken = (secret: string, tenantId: string, userId: string) => 'b' + createHmac('sha256', secret).update(tenantId + ':' + userId).digest('hex').slice(0, 20)
export const isBlfToken = (s: string) => /^b[0-9a-f]{20}$/.test(s)

const STATE = { idle: ['terminated', 'CS_HANGUP', 'Available', 'unknown'], ringing: ['early', 'CS_ROUTING', 'Ringing', 'on-the-phone'], busy: ['confirmed', 'CS_EXECUTE', 'On The Phone', 'on-the-phone'] } as const
/**
 * The event mod_sofia turns into dialog NOTIFYs for phones that watch this token (sofia_presence.c). Only the state goes out:
 * the dialog id, the caller shown and the call-back target are the token itself, and privacy hides even that, so no customer number or name is ever in it.
 */
export function presenceIn(token: string, domain: string, lamp: Lamp): Headers {
  const [answer, channel, status, rpid] = STATE[lamp], id = `${token}@${domain}`
  return { proto: 'sip', from: id, login: id, status, rpid, event_type: 'presence', alt_event_type: 'dialog', event_count: '1', 'unique-id': token, 'channel-state': channel, 'answer-state': answer, 'presence-call-direction': 'outbound', 'Caller-Caller-ID-Number': token, 'Caller-Caller-ID-Name': token, 'Presence-Privacy': 'true' }
}

/** Keeps the lamps of every person on the phones' BLF keys in step with their calls. Only changes are sent; everything again whenever FreeSWITCH (re)connects, so no lamp stays lit after a restart. */
export class Lamps {
  /** What FreeSWITCH was last told per person. 'stale': sending failed, so the next pass sends again. */
  private shown = new Map<string, { tenantId: string; lamp: Lamp | 'stale' }>()
  private tokens = new Map<string, { tenantId: string; userId: string }>()
  private queued = false
  /** When everyone's ids were last read from the database: a probe for an unknown id reads them again, at most every RELOAD ms. */
  private loadedAt = -Infinity
  private reload: number
  private timer: NodeJS.Timeout
  private unhook: (() => void)[] = []
  private esl: Esl; private db: Db; private secret: string; private domain: string; private states: () => LampStates
  constructor(calls: EventEmitter, esl: Esl, db: Db, cfg: { secret: string; domain: string; reload?: number }, states: () => LampStates) {
    this.esl = esl; this.db = db; this.secret = cfg.secret; this.domain = cfg.domain; this.states = states; this.reload = cfg.reload ?? 10_000
    const on = (from: EventEmitter, name: string, fn: (...a: any[]) => void) => { from.on(name, fn); this.unhook.push(() => from.off(name, fn)) }
    for (const name of ['call', 'room', 'presence', 'monitor', 'parked', 'queue', 'lamps']) on(calls, name, () => this.soon())
    on(esl, 'up', () => void this.all().catch(e => console.error('lamps:', e.message)))
    // A phone that starts watching gets the state at once, not only at the next change.
    on(esl, 'event', (e: Headers) => { if (e['Event-Name'] === 'PRESENCE_PROBE') void this.probe(e['to'] ?? '').catch(err => console.error('lamps:', err.message)) })
    this.timer = setInterval(() => this.soon(), 30_000); this.timer.unref() // a missed change still ends up right
  }
  stop() { clearInterval(this.timer); for (const f of this.unhook.splice(0)) f() }
  token(tenantId: string, userId: string) { const t = blfToken(this.secret, tenantId, userId); this.tokens.set(t, { tenantId, userId }); return t }
  /** Many changes in one go are sent once, after the call state has settled. */
  soon() { if (this.queued) return; this.queued = true; setImmediate(() => { this.queued = false; this.update() }) }
  update() {
    if (!this.esl.ready) return
    const now = this.states()
    for (const [u, s] of now) if (this.shown.get(u)?.lamp !== s.lamp) this.send(u, s.tenantId, s.lamp)
    for (const [u, s] of this.shown) if (s.lamp !== 'idle' && !now.has(u)) this.send(u, s.tenantId, 'idle')
  }
  /** Everyone of every company, so lamps left lit by a previous run of the core go off. */
  async all() {
    const people = await this.people()
    if (!this.esl.ready) return
    const now = this.states(); this.shown.clear()
    for (const p of people) if (!now.has(p.userId)) this.send(p.userId, p.tenantId, 'idle')
    for (const [u, s] of now) this.send(u, s.tenantId, s.lamp)
  }
  /** Every active person of every company; their ids become known to probes. */
  private async people() {
    this.loadedAt = Date.now(); const people: { tenantId: string; userId: string }[] = []
    for (const t of await this.db.system('select * from tenant_ids() id')) for (const u of await this.db.tenant(t.id, q => q('select id from users where active'))) { people.push({ tenantId: t.id, userId: u.id }); this.token(t.id, u.id) }
    return people
  }
  private async probe(to: string) {
    const id = to.split('@')[0]; if (!isBlfToken(id)) return
    // Someone who joined since the last connect is not known yet: read everyone again, but not for every made-up id a phone tries.
    if (!this.tokens.has(id) && Date.now() - this.loadedAt >= this.reload) await this.people()
    const who = this.tokens.get(id); if (!who || !this.esl.ready) return // another company's id or a made-up one: FreeSWITCH alone answers, with nothing
    // Someone who has left since their id was learned: forgotten, and nothing more is said about them.
    if (!(await this.db.tenant(who.tenantId, q => q('select 1 from users where id = $1 and active', [who.userId]))).length) return void this.tokens.delete(id)
    const lamp = this.states().get(who.userId)?.lamp ?? 'idle'; this.send(who.userId, who.tenantId, lamp)
  }
  private send(userId: string, tenantId: string, lamp: Lamp) {
    const s = { tenantId, lamp: lamp as Lamp | 'stale' }; this.shown.set(userId, s)
    this.esl.sendEvent('PRESENCE_IN', presenceIn(this.token(tenantId, userId), this.domain, lamp)).catch(e => { if (this.shown.get(userId) === s) s.lamp = 'stale'; console.error('lamps:', e.message) })
  }
}
