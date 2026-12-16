/**
 * Hint cards: words the customer says on a call bring the agent a short hint, or tell the supervisors of the agent's department, those of the whole company and the admins.
 * Each card at most once per call. An alarm leaves a line in the audit log with the card and the words, never the text of the call.
 */
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { Calls } from '../calls.ts'
import type { Person } from '../crm.ts'
import type { Db, Query } from '../db.ts'
import type { LiveLine } from './hear.ts'

export const MAX_CARDS = 100
const words = (s: string) => s.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
/** The first of the phrases said in the text: whole words in their order, any case, punctuation ignored. */
export const heardIn = (phrases: string[], text: string) => found(phrases, phrases.map(words), ` ${words(text)} `)
/** norms: the phrases through words(), once per card; t: the line through words(), padded with spaces. */
const found = (phrases: string[], norms: string[], t: string) => { const i = norms.findIndex(w => w && t.includes(` ${w} `)); return i < 0 ? null : phrases[i] }

export interface HintEvent { callId: string; cardId: string; text: string }
export interface AlarmEvent { callId: string; agentId: string; agentName: string; phrase: string; cardName: string }

/** Checks each line of the customer against the cards that apply to the call's agent. */
export class Hints {
  /** Cards already shown on each call in progress. */
  private shown = new Map<string, Set<string>>()
  private db: Db; private calls: Pick<Calls, 'liveCall' | 'emit'>
  constructor(db: Db, calls: Pick<Calls, 'liveCall' | 'emit'>) { this.db = db; this.calls = calls }
  forget(callId: string) { this.shown.delete(callId) }
  async heard(l: LiveLine) {
    if (l.who !== 'customer') return
    const c = this.calls.liveCall(l.callId); if (!c) return
    // A department's card applies to the people of that department; one without a department to everyone.
    const cards = await this.db.tenant(c.tenantId, q => q('select id, kind, name, phrases, text, department_id dept from hint_cards where department_id is null or department_id in (select department_id from department_members where user_id = $1) order by created_at, id', [c.userId]))
    const now = this.calls.liveCall(l.callId); if (now?.userId !== c.userId) return // ended or handed over meanwhile
    const shown = this.shown.get(l.callId) ?? new Set<string>(); this.shown.set(l.callId, shown)
    const t = ` ${words(l.text)} `, hits = cards.flatMap(k => { if (shown.has(k.id)) return []; const phrase = found(k.phrases, (k.phrases as string[]).map(words), t); if (!phrase) return []; shown.add(k.id); return [{ id: k.id as string, kind: k.kind as string, name: k.name as string, text: k.text as string, dept: k.dept as string | null, phrase }] })
    for (const k of hits) {
      if (k.kind === 'hint') { this.calls.emit('live-to', c.tenantId, [c.userId], 'live-hint', { callId: l.callId, cardId: k.id, text: k.text } satisfies HintEvent); continue }
      const { name, to } = await this.db.tenant(c.tenantId, async q => {
        await q("insert into audit_log (tenant_id, action, detail) values ($1,'live_alarm',$2)", [c.tenantId, JSON.stringify({ call: l.callId, id: c.userId, name: k.name, phrase: k.phrase })])
        return {
          name: (await q('select name from users where id = $1', [c.userId]))[0]?.name as string ?? '',
          // Admins, supervisors of the whole company (they may listen to any call), and supervisors of the card's department, or of any of the agent's departments for a card of the whole company. Never the agent.
          to: (await q(`select u.id from users u where u.active and u.id <> $1 and (u.role = 'admin' or (u.role = 'supervisor' and (not u.team_only or exists (select 1 from department_members m where m.user_id = u.id
            and m.department_id in (select department_id from department_members where user_id = $1 and ($2::uuid is null or department_id = $2))))))`, [c.userId, k.dept])).map(r => r.id as string),
        }
      })
      this.calls.emit('live-to', c.tenantId, to, 'live-alarm', { callId: l.callId, agentId: c.userId, agentName: name, phrase: k.phrase, cardName: k.name } satisfies AlarmEvent)
    }
  }
}

const uuid = { type: 'string', format: 'uuid' }, idParams = { type: 'object', properties: { id: uuid } }
const cardBody = { type: 'object', additionalProperties: false, required: ['kind', 'name', 'phrases', 'text', 'deptId'], properties: {
  kind: { enum: ['hint', 'alarm'] }, name: { type: 'string', minLength: 1, maxLength: 80 }, text: { type: 'string', maxLength: 200 }, deptId: { anyOf: [uuid, { type: 'null' }] },
  phrases: { type: 'array', minItems: 1, maxItems: 30, items: { type: 'string', minLength: 2, maxLength: 60 } } } }
interface CardBody { kind: 'hint' | 'alarm'; name: string; phrases: string[]; text: string; deptId: string | null }
class Refused extends Error { statusCode: number; constructor(message: string, statusCode = 400) { super(message); this.statusCode = statusCode } }

/** Admins keep every card. Supervisors keep the cards of their own departments, and see those of the whole company. */
export function hintRoutes(app: FastifyInstance, db: Db) {
  const me = (r: { user?: Person }) => r.user!, no = (reply: FastifyReply) => reply.code(403).send({ code: 'role', message: 'Only admins and supervisors can do this.' })
  const own = async (q: Query, u: Person) => u.role === 'admin' ? null : (await q('select department_id from department_members where user_id = $1', [u.id])).map(r => r.department_id as string)
  const mayChange = (mine: string[] | null, dept: string | null) => !mine || (!!dept && mine.includes(dept))
  const tidy = (b: CardBody) => {
    const name = b.name.trim(), text = b.kind === 'hint' ? b.text.trim() : '', phrases = b.phrases.map(p => p.trim().replace(/\s+/g, ' '))
    if (!name) throw new Refused('Give the card a name.')
    if (b.kind === 'hint' && !text) throw new Refused('Write the hint the agent will see.') // an alarm shows the card's name and the words
    if (phrases.some(p => words(p).length < 2)) throw new Refused('Each word or phrase needs at least two letters or digits.')
    if (new Set(phrases.map(words)).size !== phrases.length) throw new Refused('The same words are on the card twice.')
    return { name, text, phrases }
  }
  const audit = (q: Query, u: Person, action: string, detail: object) => q('insert into audit_log (tenant_id, user_id, action, detail) values ($1,$2,$3,$4)', [u.tenantId, u.id, action, JSON.stringify(detail)])
  const dept = async (q: Query, id: string | null) => { if (id && !(await q('select 1 from departments where id = $1', [id])).length) throw new Refused('Department not found.', 404) }
  const card = async (q: Query, id: string) => { const r = (await q('select id, kind, name, department_id from hint_cards where id = $1', [id]))[0]; if (!r) throw new Refused('Card not found.', 404); return r }
  const forbidden = () => new Refused('You can change only the cards of your own departments.', 403)

  app.get('/api/hints', async (req, reply) => {
    const u = me(req); if (u.role === 'agent') return no(reply)
    return db.tenant(u.tenantId, async q => {
      const mine = await own(q, u)
      const cards = await q('select id, kind, name, phrases, text, department_id "deptId" from hint_cards where $1::uuid[] is null or department_id is null or department_id = any($1) order by created_at, id', [mine])
      return { cards: cards.map(c => ({ ...c, mine: mayChange(mine, c.deptId) })), depts: await q('select id, name from departments where $1::uuid[] is null or id = any($1) order by name', [mine]), max: MAX_CARDS, all: !mine }
    })
  })
  app.post<{ Body: CardBody }>('/api/hints', { schema: { body: cardBody } }, async (req, reply) => {
    const u = me(req), b = req.body; if (u.role === 'agent') return no(reply)
    return db.tenant(u.tenantId, async q => {
      const t = tidy(b); await dept(q, b.deptId); if (!mayChange(await own(q, u), b.deptId)) throw forbidden()
      await q('select pg_advisory_xact_lock(hashtext($1))', ['hint_cards:' + u.tenantId]) // two at once cannot pass the limit
      if ((await q('select count(*)::int n from hint_cards'))[0].n >= MAX_CARDS) throw new Refused(`A company can have up to ${MAX_CARDS} cards. Delete one first.`, 409)
      const r = (await q('insert into hint_cards (tenant_id, department_id, kind, name, phrases, text) values ($1,$2,$3,$4,$5,$6) returning id', [u.tenantId, b.deptId, b.kind, t.name, t.phrases, t.text]))[0]
      await audit(q, u, 'hint_card_changed', { name: t.name, kind: b.kind }); return r
    })
  })
  app.put<{ Params: { id: string }; Body: CardBody }>('/api/hints/:id', { schema: { params: idParams, body: cardBody } }, async (req, reply) => {
    const u = me(req), b = req.body; if (u.role === 'agent') return no(reply)
    return db.tenant(u.tenantId, async q => {
      const t = tidy(b), old = await card(q, req.params.id); await dept(q, b.deptId); const mine = await own(q, u)
      if (!mayChange(mine, old.department_id) || !mayChange(mine, b.deptId)) throw forbidden()
      await q('update hint_cards set department_id = $2, kind = $3, name = $4, phrases = $5, text = $6 where id = $1', [old.id, b.deptId, b.kind, t.name, t.phrases, t.text])
      await audit(q, u, 'hint_card_changed', { name: t.name, kind: b.kind }); return { id: old.id }
    })
  })
  app.delete<{ Params: { id: string } }>('/api/hints/:id', { schema: { params: idParams } }, async (req, reply) => {
    const u = me(req); if (u.role === 'agent') return no(reply)
    return db.tenant(u.tenantId, async q => {
      const old = await card(q, req.params.id); if (!mayChange(await own(q, u), old.department_id)) throw forbidden()
      await q('delete from hint_cards where id = $1', [old.id]); await audit(q, u, 'hint_card_deleted', { name: old.name, kind: old.kind }); return { ok: true }
    })
  })
}
