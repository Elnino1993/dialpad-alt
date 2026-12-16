export type Role = 'Agent' | 'Supervisor' | 'Admin'
export type Presence = 'available' | 'on-call' | 'wrap-up' | 'break' | 'offline'
/** Something to do for a customer. */
export interface Task { id: string; title: string; contactId: string | null; callId: string | null; ownerId: string | null; by: string | null; auto: boolean; due: number; at: number; done: boolean; /** Only in updates: no longer visible to this person. */ gone?: boolean }
export interface User { officeId?: string | null; extension?: string; id: string; name: string; email: string; number: string; role: Role; presence: Presence; deptIds: string[]; since: number }
export interface Dept { extension?: string; id: string; name: string; number: string; memberIds: string[]; ring: string; ringSecs: number; fallback: string; hours: string; recording: boolean; greeting: string; textBack: boolean }
export interface Contact { id: string; name: string; phone: string; email: string; city: string; state: string; tz: string; from: string; to: string; moveDate: number; size: string; stage: 'New' | 'Quoted' | 'Booked' | 'Lost'; source: string; ownerId: string; dnc: boolean; notes: string; crmUrl?: string | null; blocked?: boolean }
export type CallStatus = 'answered' | 'missed' | 'abandoned' | 'voicemail' | 'no-answer' | 'busy' | 'failed' | 'cancelled' | 'interrupted' | 'callback'
export interface Activity {
  id: string; contactId: string; kind: 'call' | 'sms' | 'note'; dir: 'in' | 'out'; at: number; agentId?: string; deptId: string; line: string
  secs?: number; waitSecs?: number; status?: CallStatus; recorded?: boolean; notRecorded?: boolean; disposition?: string; text?: string; summary?: string; transcript?: [string, string][]; score?: number | null; /** What the customer pressed after the call, 1 to 5. */ rating?: number | null; delivery?: 'sending' | 'delivered'; transferred?: boolean; textState?: 'waiting' | 'running' | 'done' | 'failed' | null; nextStep?: string | null; mood?: 'happy' | 'neutral' | 'unhappy' | null; reviewed?: boolean; /** What the server judged about the sound of a finished call; null or missing when nothing was measured. */ quality?: { grade: 'good' | 'noise' | 'poor' | 'short'; label: string; fault: 'agent' | 'customer' | 'both' | null; faultLabel: string | null } | null
}
export interface Callback { id: string; contactId: string; at: number; deptId: string; reason: CallStatus; ownerId?: string; attempts: number; done: boolean; textedBack: boolean }
export interface PhoneNumber { id: string; number: string; city: string; type: 'Local' | 'Toll-free'; carrier: 'BulkVS' | 'Telnyx'; assigned: string; sms: 'Registered' | 'Pending' | 'Not registered'; e911: boolean; state: 'Active' | 'Reserved'; ownerId?: string | null }
export interface LeadList { id: string; name: string; contactIds: string[]; done: string[]; script: string }
