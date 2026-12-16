import { useSyncExternalStore } from 'react'
import * as mock from './data/mock'
import type { Activity, Callback, Contact, LeadList, User, Task } from './data/types'
import { phone, type LiveCall, type PhoneClient } from './phone/PhoneClient'
import { callBlock, toE164 } from './lib'
import { api, ApiError } from './live/api'
import { ME, mode, setMe } from './mode'
import type { RoomView } from './stand/ApiPhone'

/** Screens touch data only through the hooks and actions below. In demo mode they change memory, in live mode they call the server. */
const KEY = mode.live ? 'switchyard.live.v1' : 'switchyard.settings.v1'
const load = (): Record<string, unknown> => { try { return JSON.parse(localStorage.getItem(KEY) || '{}') } catch { return {} } }
export interface Toast { id: number; text: string; undo?: () => void }
type Data = Pick<typeof mock, 'users' | 'depts' | 'contacts' | 'activities' | 'callbacks' | 'numbers' | 'lists'>
const initial = {
  ...(mode.live ? { users: [], depts: [], contacts: [], activities: [], callbacks: [], numbers: [], lists: [] } as unknown as Data : mock as unknown as Data),
  /** People who left: only for names in old calls. */
  former: [] as { id: string; name: string }[],
  /** Set while a supervisor is on someone else's call. */
  monitor: null as null | { id: string; agentId: string; callId: string; mode: 'listen' | 'whisper' | 'join'; ready: boolean },
  /** Live text of the calls this person is on or listens to, by call. Only in memory. */
  live: {} as Record<string, LiveText>,
  /** Conference rooms in use that this person is in, owns or administers, by room. Only in memory. */
  rooms: {} as Record<string, RoomView>,
  /** Alarm words said on calls of this person's team, newest last. */
  alarms: [] as Alarm[],
  /** Callers waiting in line right now. */
  queue: [] as { id: string; deptId: string; customer: string; since: number; later?: boolean }[],
  /** On hold where anyone can pick them up. */
  parked: [] as { id: string; slot: number; customer: string; by: string; since: number; ringing: boolean }[],
  tasks: [] as Task[], offices: [] as { id: string; name: string }[],
  /** Name and logo of the signed-in company, live mode only. */
  company: null as null | { name: string; logo: string | null; /** AI and live text are both on: agents may ask for a suggested answer. */ liveAi?: boolean },
  /** Rights of the signed-in person beyond the role, live mode only. team: the people a supervisor of some departments may see. */
  rights: { team: null as string[] | null, operator: false, /** owner, support or billing: the part of the operator's desk this person sees. */ operatorRole: null as string | null },
  /** Grows when an admin changed something in the company. */
  reloads: 0,
  link: null as null | { server: boolean; phone: boolean; error?: string; elsewhere?: boolean; weak?: boolean },
  settings: load(), call: null as LiveCall | null, toasts: [] as Toast[], read: {} as Record<string, number>, pendingDial: null as null | { contact: Contact; why: string; hard: boolean },
}
export type State = typeof initial
export type PauseReason = 'busy' | 'engine' | 'off'
export interface LiveLine { callId: string; who: 'customer' | 'agent'; at: number; text: string }
export interface LiveText { lines: LiveLine[]; paused?: PauseReason; hints: { key: string; text: string; kind: 'hint' | 'suggestion' }[] }
export interface Alarm { key: string; callId: string; agentId: string; agentName: string; phrase: string; cardName: string; at: number; /** When the agent's presence became on-call, as this screen knew it when the alarm came. */ onCallSince?: number }
let state: State = initial
const subs = new Set<() => void>()
export const get = () => state
export const set = (p: Partial<State> | ((s: State) => Partial<State>)) => { state = { ...state, ...(typeof p === 'function' ? p(state) : p) }; subs.forEach(f => f()) }
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f) } }
/** Selectors must return a stored reference or a primitive, never a fresh array. */
export const useStore = <T,>(sel: (s: State) => T): T => useSyncExternalStore(subscribe, () => sel(state))

let tid = 0
export const closeToast = (id: number) => set(s => ({ toasts: s.toasts.filter(t => t.id !== id) }))
export const toast = (text: string, undo?: () => void) => { const id = ++tid; set(s => ({ toasts: [...s.toasts.slice(-2), { id, text, undo }] })); setTimeout(() => closeToast(id), undo ? 7000 : 3800) }

export const saveSetting = (key: string, v: unknown) => { const settings = { ...state.settings, [key]: v }; set({ settings }); try { localStorage.setItem(KEY, JSON.stringify(settings)) } catch { toast('This browser blocked saving. Changes last until you close the tab.') } }
export function useSetting<T>(key: string, fallback: T): [T, (v: T) => void] {
  const v = useStore(s => s.settings[key])
  return [v === undefined ? fallback : v as T, n => saveSetting(key, n)]
}
export const userName = (id?: string) => (state.users.find(u => u.id === id) ?? state.former.find(u => u.id === id))?.name ?? 'Unassigned'
/** Whether a supervisor may listen to this person and review their calls. The server checks it again. */
export const inTeam = (id: string) => state.rights.team?.includes(id) ?? true
export const deptName = (id?: string) => state.depts.find(d => d.id === id)?.name ?? ''
export const contactOf = (id?: string) => state.contacts.find(c => c.id === id)
export const byPhone = (n: string) => state.contacts.find(c => c.phone === n)
const fail = (e: unknown) => { if (e instanceof ApiError && e.code === 'signin') mode.signOut(); else toast((e as Error).message) }
export const setPresence = (id: string, presence: User['presence']) => mode.live ? void api('/presence', { status: presence }).catch(fail) : set(s => ({ users: s.users.map(u => u.id === id ? { ...u, presence, since: Date.now() } : u) }))
export const addActivity = (a: Omit<Activity, 'id'>) => { const id = 'x' + Date.now() + Math.random().toString(36).slice(2, 6); set(s => ({ activities: [{ ...a, id }, ...s.activities] })); return id }
const merge = <T extends { id: string }>(old: T[], fresh?: T[]) => { if (!fresh?.length) return old; const m = new Map(fresh.map(x => [x.id, x])), kept = old.map(x => { const n = m.get(x.id); m.delete(x.id); return n ? { ...x, ...n } : x }); return [...m.values(), ...kept] }
type Live = Partial<Data> & { former?: { id: string; name: string }[]; reload?: boolean; queue?: State['queue']; parked?: State['parked']; company?: State['company']; tasks?: Task[]; offices?: State['offices'] }
/** Changes pushed by the server, including those made by other people. */
/** A task that has just landed on this person. */
const known = new Set<string>()
function announce(tasks?: Task[]) {
  const fresh: Task[] = []
  for (const t of tasks ?? []) {
    const key = t.id + t.ownerId; if (t.gone || t.done || t.ownerId !== ME || t.by === ME || known.has(key) || t.at < Date.now() - 300_000) continue
    known.add(key); fresh.push(t)
  }
  if (!fresh.length) return; const text = fresh.length === 1 ? `New task: ${fresh[0].title}` : `${fresh.length} new tasks for you`
  toast(text); if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.hidden) new Notification(text)
}
/** News that arrive while everything is being loaded again are newer than that answer, so they are applied once more after it. */
let loading = 0, meanwhile: Live[] = []
export const applyPatch = (p: Live) => { if (loading && !p.reload) meanwhile.push(p); if (p.reload) { set(s => ({ reloads: s.reloads + 1 })); void loadLive().catch(() => {}); return } set(s => ({ contacts: merge(s.contacts, p.contacts?.map(c => unsaved.has(c.id) ? { ...c, ...unsaved.get(c.id)!.p } : c)), activities: p.activities?.length ? merge(s.activities, p.activities).sort((a, b) => b.at - a.at) : s.activities, /* a search can bring calls older than those on screen */ callbacks: merge(s.callbacks, p.callbacks), lists: merge(s.lists, p.lists), users: merge(s.users, p.users), queue: p.queue ?? s.queue, parked: p.parked ?? s.parked, tasks: merge(s.tasks, p.tasks).filter(t => !t.gone) })); announce(p.tasks) }
export async function loadLive() {
  loading++
  try { const { me, ...data } = await api<Live & { me: { id: string; team?: string[] | null; operator?: boolean; operatorRole?: string | null } }>('/state'), later = meanwhile; setMe(me.id); set({ ...data, rights: { team: me.team ?? null, operator: !!me.operator, operatorRole: me.operatorRole ?? null } }); loading--; later.forEach(applyPatch); loading++ } finally { if (!--loading) meanwhile = [] }
}

const unsaved = new Map<string, { p: Partial<Contact>; timer: number }>()
export const updateContact = (id: string, p: Partial<Contact>) => {
  set(s => ({ contacts: s.contacts.map(c => c.id === id ? { ...c, ...p } : c) }))
  if (!mode.live) return
  const all = { ...unsaved.get(id)?.p, ...p }; clearTimeout(unsaved.get(id)?.timer)
  unsaved.set(id, { p: all, timer: window.setTimeout(() => { unsaved.delete(id); api<Contact>('/contacts/' + id, all, 'PATCH').then(c => applyPatch({ contacts: [c] })).catch(e => { fail(e); void loadLive().catch(() => {}) }) }, 600) })
}
export const addNote = (contactId: string, text: string) => mode.live ? void api<Activity>(`/contacts/${contactId}/notes`, { text }).then(a => applyPatch({ activities: [a] })).catch(fail)
  : void addActivity({ contactId, kind: 'note', dir: 'out', at: Date.now(), agentId: ME, deptId: 'd1', line: '', text })
export const patchCallback = (id: string, p: Partial<Callback>) => {
  set(s => ({ callbacks: s.callbacks.map(c => c.id === id ? { ...c, ...p } : c) }))
  if (mode.live) api<Callback>('/callbacks/' + id, { ...('ownerId' in p ? { ownerId: p.ownerId ?? '' } : {}), ...(p.done !== undefined ? { done: p.done } : {}) }, 'PATCH').then(c => applyPatch({ callbacks: [c] })).catch(fail)
}
const blank = (name: string, phone: string, id: string): Contact => ({ id, name, phone, email: '', city: '', state: '', tz: '', from: '', to: '', moveDate: 0, size: '', stage: 'New', source: 'Added by hand', ownerId: ME, dnc: false, notes: '' })
/** Returns how many were new. Invalid numbers and duplicates are skipped. */
export async function addContacts(rows: { name: string; phone: string }[]): Promise<number> {
  if (mode.live) { const r = await api<{ added: number; contacts: Contact[] }>('/contacts', { contacts: rows }); applyPatch({ contacts: r.contacts }); return r.added }
  const have = new Set(state.contacts.map(c => c.phone)), fresh: Contact[] = []
  rows.forEach((r, i) => { const p = toE164(r.phone); if (p && r.name.trim() && !have.has(p)) { have.add(p); fresh.push(blank(r.name.trim(), p, 'm' + Date.now() + i)) } })
  set(s => ({ contacts: [...fresh, ...s.contacts] })); return fresh.length
}
export async function addList(name: string, script: string, contactIds: string[]): Promise<string> {
  const l: LeadList = mode.live ? await api<LeadList>('/lists', { name, script, contactIds }) : { id: 'l' + Date.now(), name, script, contactIds, done: [] }
  set(s => ({ lists: merge(s.lists, [l]) })); return l.id
}
export const finishItem = (listId: string, contactId: string) => {
  set(s => ({ lists: s.lists.map(l => l.id === listId ? { ...l, done: [...l.done, contactId] } : l) }))
  if (mode.live) api(`/lists/${listId}/done`, { contactId }).catch(fail)
}

const onCallSince = (s: State, id: string) => { const u = s.users.find(x => x.id === id); return u?.presence === 'on-call' ? u.since : undefined }
/** Live text, hints and alarms pushed by the server. A line may come twice (after reconnecting or starting to listen), so the same line is kept once. */
export function onLive(event: string, data: unknown) {
  const d = data as { callId: string }, keep = (s: State) => { const now = [s.call?.id, s.monitor?.callId, d.callId]; return Object.fromEntries(Object.entries(s.live).filter(([id]) => now.includes(id))) }
  if (event === 'live-alarm') { const a = data as Omit<Alarm, 'key' | 'at'>; return set(s => s.alarms.some(x => x.callId === a.callId && x.cardName === a.cardName) ? {} : { alarms: [...s.alarms.slice(-4), { ...a, key: a.callId + a.cardName, at: Date.now(), onCallSince: onCallSince(s, a.agentId) }] }) }
  set(s => {
    const live = keep(s), t: LiveText = live[d.callId] ?? { lines: [], hints: [] }
    if (event === 'live') { const l = data as LiveLine; if (!t.lines.some(x => x.at === l.at && x.who === l.who && x.text === l.text)) live[d.callId] = { ...t, lines: [...t.lines, l].sort((a, b) => a.at - b.at).slice(-200) } }
    else if (event === 'live-paused') live[d.callId] = { ...t, paused: (data as { reason: PauseReason }).reason }
    else if (event === 'live-resumed') live[d.callId] = { ...t, paused: undefined }
    else if (event === 'live-hint') { const h = data as { cardId?: string; id?: string; text: string; kind?: 'suggestion' }, key = h.cardId ?? h.id ?? String(Math.random()); if (!t.hints.some(x => x.key === key)) live[d.callId] = { ...t, hints: [...t.hints, { key, text: h.text, kind: h.kind ?? ('hint' as const) }].slice(-10) } }
    return { live }
  })
}
/** A room with nobody left in it is over; one this person left and does not run is no longer theirs to see. */
export const onRoom = (r: RoomView) => set(s => { const rooms = { ...s.rooms }; if (r.members.length && (r.you || r.control)) rooms[r.roomId] = r; else delete rooms[r.roomId]; return { rooms } })
export const dismissAlarm = (key: string) => set(s => ({ alarms: s.alarms.filter(a => a.key !== key) }))
/** An alarm goes after 5 minutes, or once its call is over: the agent's presence has changed since the alarm came, when they were on that call. */
export const expireAlarms = () => {
  const now = Date.now(), over = (a: Alarm) => { const u = state.users.find(x => x.id === a.agentId); return !!u && a.onCallSince !== undefined && (u.presence !== 'on-call' || u.since !== a.onCallSince) }
  const alarms = state.alarms.filter(a => now - a.at < 5 * 60_000 && !over(a)); if (alarms.length !== state.alarms.length) set({ alarms })
}

/** Same area code first, then the Sales line. The number always leaves through the carrier that owns it. */
export const pickLine = (to: string) => state.numbers.find(n => n.state === 'Active' && n.assigned === 'Local presence pool' && n.number.slice(2, 5) === to.slice(2, 5))?.number ?? state.depts[0].number
const place = async (number: string, c?: Contact, line?: string, overrideReason?: string) => {
  phone.clear()
  try { await phone.dial({ number, name: c?.name ?? 'Unknown caller', contactId: c?.id, line: line ?? (mode.live ? '' : pickLine(number)), deptId: mode.live ? undefined : 'd1', overrideReason }) }
  catch (e) { if (e instanceof ApiError && e.code === 'hours') set({ pendingDial: { contact: c ?? { ...blank(number, number, ''), phone: number }, why: e.message, hard: false } }); else fail(e) }
}
export function dialNumber(number: string, line?: string) {
  if (/^\D*911\D*$/.test(number)) return toast(mode.live ? 'This system cannot reach 911 yet. Use a mobile phone now.' : 'This demo cannot reach 911. In an emergency use a mobile phone.')
  const c = byPhone(number)
  if (c) return dialContact(c, line)
  if (phone.busy) return toast('Finish the current call first.')
  void place(number, undefined, line)
}
export function dialContact(c: Contact, line?: string, reason?: string) {
  if (phone.busy) return toast('Finish the current call first.')
  if (!toE164(c.phone)) return toast('This customer hides their number, so it cannot be called back.')
  const b = callBlock(c)
  if (b && (b.hard || !reason)) return set({ pendingDial: { contact: c, ...b } })
  set({ pendingDial: null }); void place(c.phone, c, line, reason)
}
export const callColleague = (id: string) => { if (phone.busy) return toast('Finish the current call first.'); void phone.callColleague!(id).catch(fail) }
export const pickUpParked = (id: string) => { if (state.call) return toast(state.call.state === 'ended' ? 'Save the outcome of the last call first.' : 'Finish the current call first.'); void phone.pickUp!(id).catch(fail) }
export function sendSms(contactId: string, text: string) {
  const id = addActivity({ contactId, kind: 'sms', dir: 'out', at: Date.now(), agentId: ME, deptId: 'd1', line: state.depts[0].number, text, delivery: 'sending' })
  setTimeout(() => set(s => ({ activities: s.activities.map(a => a.id === id ? { ...a, delivery: 'delivered' } : a) })), 900)
}
export const bindPhone = (p: PhoneClient) => p.subscribe(raw => {
  const c = raw && byPhone(raw.number), call = raw && c ? { ...raw, name: c.name, contactId: c.id } : raw, prev = state.call; set({ call })
  if (mode.live) return // the server keeps statuses, history and callbacks
  if (call?.dir === 'out' && prev?.id !== call.id) setPresence(ME, 'on-call')
  if (call?.state === 'active' && prev?.state === 'ringing-in') setPresence(ME, 'on-call')
  if (call?.state !== 'ended' || !prev || prev.state === 'ended') return
  if (call.dir === 'in' && !call.connectedAt) {
    const contactId = call.contactId, deptId = call.deptId ?? 'd1'
    if (contactId) {
      addActivity({ contactId, kind: 'call', dir: 'in', at: call.startedAt, deptId, line: call.line, secs: 0, status: 'missed' })
      set(s => ({ callbacks: [{ id: 'cb' + Date.now(), contactId, at: Date.now(), deptId, reason: 'missed', attempts: 0, done: false, textedBack: false }, ...s.callbacks] }))
    }
    toast('Missed call added to Callbacks.'); phone.clear()
  } else setPresence(ME, 'wrap-up')
})
export async function finishWrapUp(disposition: string, note: string) {
  const c = state.call; if (!c || c.state !== 'ended') return
  if (mode.live) { await api(`/calls/${c.id}/outcome`, { outcome: disposition, note }); return phone.clear() }
  if (c.contactId) {
    const contactId = c.contactId, vm = c.endedBy === 'voicemail', ok = !!c.connectedAt && !vm && !['No answer', 'Left voicemail'].includes(disposition)
    addActivity({ contactId, kind: 'call', dir: c.dir, at: c.startedAt, agentId: ME, deptId: c.deptId ?? 'd1', line: c.line, secs: c.connectedAt ? ((c.endedAt ?? Date.now()) - c.connectedAt) / 1000 : 0, status: ok ? 'answered' : vm || disposition === 'Left voicemail' ? 'voicemail' : 'no-answer', recorded: ok, disposition })
    if (note.trim()) addActivity({ contactId, kind: 'note', dir: 'out', at: Date.now(), agentId: ME, deptId: 'd1', line: '', text: note.trim() })
    if (disposition === 'Do not call') updateContact(contactId, { dnc: true })
    if (disposition === 'Booked') updateContact(contactId, { stage: 'Booked' })
    set(s => ({ callbacks: s.callbacks.map(b => b.contactId === contactId && !b.done ? { ...b, attempts: b.attempts + (c.dir === 'out' ? 1 : 0), done: ok, ownerId: b.ownerId ?? ME } : b), lists: s.lists.map(l => l.contactIds.includes(contactId) && !l.done.includes(contactId) ? { ...l, done: [...l.done, contactId] } : l) }))
  }
  phone.clear(); setPresence(ME, 'available')
}
