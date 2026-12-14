import { hourIn, TZ, weekday } from '../lib'
import type { Activity, Callback, CallStatus, Contact, Dept, LeadList, PhoneNumber, User } from './types'
/* Fictional people and 555-01xx numbers only. Seeded, so every reload looks the same. */
let seed = 4711
const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646
const pick = <T,>(a: readonly T[]) => a[Math.floor(rnd() * a.length)]
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1))
const MIN = 60_000, DAY = 1440 * MIN
export const NOW = Date.now()

const people: [string, User['role'], User['presence'], string[]][] = [
  ['Maya Ortega', 'Admin', 'available', ['d1', 'd2', 'd3']], ['Theo Lindqvist', 'Supervisor', 'available', ['d1', 'd2']], ['Priya Nair', 'Agent', 'on-call', ['d1', 'd2']],
  ['Caleb Whitfield', 'Agent', 'on-call', ['d1', 'd3']], ['Rosa Delgado', 'Agent', 'available', ['d1', 'd2']], ['Jonah Pike', 'Agent', 'wrap-up', ['d1', 'd3']],
  ['Amara Osei', 'Agent', 'on-call', ['d4']], ['Dev Kapoor', 'Agent', 'break', ['d2', 'd3']], ['Lena Fischer', 'Agent', 'available', ['d4', 'd5']],
  ['Marcus Bell', 'Agent', 'on-call', ['d1', 'd5']], ['Hana Sato', 'Agent', 'available', ['d3']], ['Owen Gallagher', 'Agent', 'offline', ['d2']], ['Nina Petrov', 'Agent', 'offline', ['d5']],
]
export const users: User[] = people.map(([name, role, presence, deptIds], i) => ({
  id: 'u' + (i + 1), name, role, presence, deptIds, email: name.toLowerCase().split(' ')[0] + '@harborpine.example', number: '+195455501' + String(10 + i), since: NOW - int(1, 22) * MIN,
}))
const dept = (id: string, name: string, number: string, ring: string, fallback: string): Dept => ({ id, name, number, memberIds: users.filter(u => u.deptIds.includes(id)).map(u => u.id), ring, ringSecs: 25, fallback, hours: 'Mon–Fri 8–20, Sat 9–17 ET', recording: true, textBack: true, greeting: 'Thanks for calling Harbor & Pine. This call may be recorded and transcribed.' })
export const depts: Dept[] = [
  dept('d1', 'Sales', '+18885550140', 'Everyone at once', 'Voicemail + callback'), dept('d2', 'Google leads', '+19545550141', 'Everyone at once', 'Overflow to Sales'),
  dept('d3', 'Website leads', '+19545550142', 'Longest idle first', 'Overflow to Sales'), dept('d4', 'Customer care', '+18885550143', 'Longest idle first', 'Voicemail + callback'), dept('d5', 'Dispatch', '+19545550144', 'In order', 'Forward to mobile'),
]
const cities = [['Miami', 'FL', 'America/New_York', '305'], ['Austin', 'TX', 'America/Chicago', '512'], ['Denver', 'CO', 'America/Denver', '303'], ['Los Angeles', 'CA', 'America/Los_Angeles', '213'], ['Atlanta', 'GA', 'America/New_York', '404'], ['Phoenix', 'AZ', 'America/Phoenix', '602'], ['Chicago', 'IL', 'America/Chicago', '312'], ['Seattle', 'WA', 'America/Los_Angeles', '206'], ['Newark', 'NJ', 'America/New_York', '201'], ['Boise', 'ID', 'America/Boise', '208']] as const
const names = ['Grace Holloway', 'Andre Mercer', 'Sofia Reyes', 'Walt Jensen', 'Imani Brooks', 'Peter Vance', 'Chloe Tran', 'Hector Salas', 'Ruth Abrams', 'Dylan Frost', 'Noor Haddad', 'Emily Stroud', 'Victor Lam', 'Tessa Quinn', 'Gabriel Moss', 'Joan Whitaker', 'Ravi Menon', 'Bridget Doyle', 'Samuel Ekwueme', 'Laurel Nash', 'Tomas Novak', 'Keisha Grant', 'Arthur Bloom', 'Mei Zhou', 'Felipe Araujo', 'Donna Kessler', 'Isaac Reed', 'Paula Stein']
export const contacts: Contact[] = names.map((name, i) => {
  const a = cities[i % cities.length], b = cities[(i * 3 + 4) % cities.length]
  return { id: 'c' + (i + 1), name, phone: `+1${a[3]}55501${10 + i * 3}`, email: name.toLowerCase().replace(' ', '.') + '@mail.example', city: a[0], state: a[1], tz: a[2], from: `${a[0]}, ${a[1]}`, to: a === b ? 'Tampa, FL' : `${b[0]}, ${b[1]}`, moveDate: NOW + int(4, 70) * DAY, size: pick(['Studio', '1 bedroom', '2 bedroom', '3 bedroom', '4 bedroom', 'Office']), stage: i % 9 === 8 ? 'Lost' : pick(['New', 'New', 'Quoted', 'Quoted', 'Booked'] as const), source: pick(['Google', 'Website', 'Angi', 'Referral', 'MoveAdvisor']), ownerId: 'u' + int(2, 10), dnc: i === 12 || i === 21, notes: pick(['Has a piano on the second floor.', 'Elevator booking needed, mornings only.', 'Comparing two other quotes.', 'Flexible on dates, price matters most.', 'Needs storage for three weeks.']) }
})
export const dispositions = ['Quote sent', 'Booked', 'Follow up', 'Left voicemail', 'No answer', 'Not interested', 'Wrong number', 'Do not call']
const talk: [string, string][] = [['Agent', 'Thanks for calling Harbor & Pine, this call is recorded. How can I help?'], ['Customer', 'Hi, I filled in a form about a move next month and wanted an actual price.'], ['Agent', 'Happy to. Do you have stairs or an elevator?'], ['Customer', 'Third floor, elevator. There is one heavy oak table.'], ['Agent', 'Then I would plan three movers. I can hold the date for 48 hours while you compare.'], ['Customer', 'That works. Please text me the quote.']]
const sms = ['Hi, can you send the quote again? I lost the first one.', 'We can move on the 18th instead, is that open?', 'Does the price include packing the kitchen?', 'Great, please hold the date for me.', 'Elevator is booked 9 to 12.', 'Can someone call me after 5?']
const replies = ['Just sent it over. The date is held for 48 hours.', 'The 18th is open, I moved your hold.', 'Kitchen packing is included, boxes too.', 'Done. You will get a confirmation shortly.']

export const activities: Activity[] = []
const midnight = NOW - (hourIn(TZ, NOW) * 60 + new Date(NOW).getMinutes()) * MIN
for (let d = 0; d < 14; d++) {
  const weekend = [0, 6].includes(weekday(NOW - d * DAY))
  const count = weekend ? 12 : int(38, 54)
  for (let k = 0; k < count; k++) {
    const at = midnight - d * DAY + int(480, 1190) * MIN, c = pick(contacts), dir = rnd() < .74 ? 'out' : 'in', dp = pick(depts)
    if (at > NOW - 2 * MIN) continue
    const r = rnd(); let status: CallStatus
    if (dir === 'in') status = r < .56 ? 'answered' : r < .76 ? 'missed' : r < .93 ? 'abandoned' : 'voicemail'
    else status = r < .58 ? 'answered' : r < .82 ? 'no-answer' : 'voicemail'
    const ok = status === 'answered', secs = ok ? int(22, rnd() < .25 ? 900 : 260) : status === 'voicemail' ? int(12, 48) : 0
    activities.push({ id: `a${d}-${k}`, contactId: c.id, kind: 'call', dir, at, agentId: ok || dir === 'out' ? pick(dp.memberIds) : undefined, deptId: dp.id, line: dp.number, secs, waitSecs: dir === 'in' ? int(4, 48) : 0, status, recorded: ok, disposition: ok ? pick(dispositions.slice(0, 3)) : dir === 'out' ? (status === 'voicemail' ? 'Left voicemail' : 'No answer') : undefined,
      summary: ok && secs > 90 ? `${c.size} move from ${c.from} to ${c.to}. Customer asked for a firm price and wants it by text. Next step: send the quote and hold the date for 48 hours.` : undefined, transcript: ok && secs > 60 ? talk : undefined, score: ok && secs > 120 ? int(62, 98) : undefined, text: status === 'voicemail' && dir === 'in' ? 'Hi, I was calling about my moving quote. Please call me back when you can, thank you.' : undefined })
  }
}
contacts.forEach((c, i) => {
  if (i % 3 === 2) return
  const t = NOW - int(6, 2400) * MIN
  activities.push({ id: 's' + i, contactId: c.id, kind: 'sms', dir: 'in', at: t, deptId: 'd1', line: depts[0].number, text: sms[i % sms.length] })
  if (i % 2) activities.push({ id: 'r' + i, contactId: c.id, kind: 'sms', dir: 'out', at: t + 4 * MIN, agentId: 'u2', deptId: 'd1', line: depts[0].number, text: replies[i % replies.length], delivery: 'delivered' })
})
activities.sort((a, b) => b.at - a.at)

const seen = new Set<string>()
export const callbacks: Callback[] = activities.filter(a => a.kind === 'call' && a.dir === 'in' && a.status !== 'answered' && NOW - a.at < 2 * DAY && !seen.has(a.contactId) && seen.add(a.contactId))
  .map((a, i) => ({ id: 'cb' + i, contactId: a.contactId, at: a.at, deptId: a.deptId, reason: a.status!, ownerId: i % 3 === 0 ? undefined : pick(users).id, attempts: i % 3 === 0 ? 0 : int(0, 2), done: i > 10, textedBack: i % 4 !== 0 }))
export const numbers: PhoneNumber[] = [
  ...depts.map((d, i): PhoneNumber => ({ id: 'n' + i, number: d.number, city: d.number.startsWith('+1888') ? 'Toll-free' : 'Fort Lauderdale, FL', type: d.number.startsWith('+1888') ? 'Toll-free' : 'Local', carrier: 'BulkVS', assigned: d.name, sms: 'Registered', e911: true, state: 'Active' })),
  ...users.map((u, i): PhoneNumber => ({ id: 'nu' + i, number: u.number, city: 'Fort Lauderdale, FL', type: 'Local', carrier: 'BulkVS', assigned: u.name, sms: i < 10 ? 'Registered' : 'Pending', e911: i < 11, state: 'Active' })),
  ...cities.map((c, i): PhoneNumber => ({ id: 'nl' + i, number: `+1${c[3]}5550199`, city: `${c[0]}, ${c[1]}`, type: 'Local', carrier: i > 7 ? 'Telnyx' : 'BulkVS', assigned: 'Local presence pool', sms: 'Not registered', e911: false, state: 'Active' })),
  ...[0, 1, 2].map((i): PhoneNumber => ({ id: 'nr' + i, number: '+174755501' + (60 + i), city: 'Los Angeles, CA', type: 'Local', carrier: 'BulkVS', assigned: '', sms: 'Not registered', e911: false, state: 'Reserved' })),
]
const ids = (a: number, b: number) => contacts.slice(a, b).map(c => c.id)
export const lists: LeadList[] = [
  { id: 'l1', name: 'New web leads, today', contactIds: ids(0, 11), done: ['c1', 'c2'], script: 'Hi {first}, this is {agent} with Harbor & Pine. You asked about a move from {from} to {to}. Is now a good time for two quick questions so I can give you a firm price?' },
  { id: 'l2', name: 'Quoted, no reply in 3 days', contactIds: ids(11, 22), done: [], script: 'Hi {first}, {agent} from Harbor & Pine. I sent a quote for your move to {to} and wanted to check whether anything has changed.' },
  { id: 'l3', name: 'Moves in the next 10 days', contactIds: ids(20, 28), done: ['c21'], script: 'Hi {first}, confirming your move to {to}. Can we go over the elevator booking and the arrival window?' },
]
