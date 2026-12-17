/** Local demo of the stand without FreeSWITCH: real service and database, pretend calls, no audio. Run: node test/dev.ts */
import { createServer } from 'node:http'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { WebSocketServer } from 'ws'
import { SipLogins } from '../src/auth.ts'
import { Calls } from '../src/calls.ts'
import { build } from '../src/server.ts'
import type { LiveLine } from '../src/live/hear.ts'
import { mailer } from '../src/mail.ts'
import { withSounds } from '../src/sounds.ts'
import { Vault } from '../src/totp.ts'
import { hashPin } from '../src/rooms.ts'
import { FakeEsl, FakePayments, testDb, until, wait } from './helpers.ts'

const t = await testDb(), dir = await mkdtemp(path.join(tmpdir(), 'switchyard-')), esl = new FakeEsl(), co = await t.company('Demo', '+19545550140', ['ann', 'bob'])
// Second of silence, so that playback can be tried.
const wav = Buffer.alloc(44 + 16000); wav.write('RIFF'); wav.writeUInt32LE(36 + 16000, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(16000, 40)
const speak = withSounds(t.db, dir.replaceAll('\\', '/'), async () => { const f = path.join(dir, 'voice.wav'); await writeFile(f, wav); return f })
await t.admin("update users set role = 'admin', owner = true where email = 'ann@example.com'"); await t.admin('update tenants set ai_enabled = true, live_text = true'); await t.company('Second Moving Co', '+12125550140', ['eve'])
// Finished calls with a text and a summary, as the two background programs would leave them.
await t.admin("insert into scorecards (tenant_id, name, items) values ($1,'Sales call',$2)", [co.id, JSON.stringify(['Asked about stairs and large items', 'Gave a price', 'Agreed the next step'])])
await t.admin("insert into hint_cards (tenant_id, kind, name, phrases, text, department_id) values ($1,'hint','Stairs',$2,'Ask which floor, and whether there is an elevator.',null), ($1,'alarm','Legal threat',$3,'',$4)", [co.id, ['stairs', 'third floor'], ['lawyer', 'complaint', 'cancel my order'], co.dept])
for (const [i, u] of co.users.entries()) {
  const phone = '+1305555018' + i; await t.admin('insert into contacts (tenant_id, name, phone) values ($1,$2,$3)', [co.id, ['Dana Whitlock', 'Luis Ortega'][i], phone])
  const id = (await t.admin("insert into calls (tenant_id, direction, customer, line, carrier, status, user_id, department_id, answered_at, started_at, ended_at) values ($1,'in',$2,'+19545550140','bulkvs','answered',$3,$4, now() - interval '9 minutes', now() - interval '10 minutes', now() - interval '5 minutes') returning id", [co.id, phone, u, co.dept]))[0].id, lines = [{ who: 'agent', at: .4, text: 'Thank you for calling. How can I help?' }, { who: 'customer', at: 3.1, text: 'I need to move a piano and forty boxes to Atlanta in March.' }, { who: 'agent', at: 9.8, text: 'Are there stairs at either address?' }, { who: 'customer', at: 13.2, text: 'Second floor, no elevator.' }]
  await mkdir(path.join(dir, co.id), { recursive: true }); await t.admin("insert into recordings (call_id, tenant_id, kind, path) values ($1,$2,'call',$3)", [id, co.id, `${co.id}/${id}.wav`])
  await t.admin("update transcripts set status = 'done', done_at = now(), lines = $2, body = $3 where call_id = $1", [id, JSON.stringify(lines), lines.map(l => l.text).join('\n').repeat(2)])
  await t.admin("update insights set status = 'done', done_at = now(), claimed_at = now(), summary = 'Wants to move a piano and about 40 boxes to Atlanta in March. The pickup is on the second floor without an elevator.', next_step = 'Send a written quote by Friday.', mood = $2, card_name = 'Sales call', checks = $3, score = 67, cost = 0.012 where call_id = $1", [id, i ? 'unhappy' : 'neutral', JSON.stringify([{ item: 'Asked about stairs and large items', result: 'yes', at: 9.8 }, { item: 'Gave a price', result: 'no' }, { item: 'Agreed the next step', result: 'yes' }])])
} await t.admin('update tenants set can_add_numbers = true')
// A conference room ann owns; it records, so the page also shows its recordings once a meeting has ended.
await t.admin("insert into conference_rooms (tenant_id, name, owner_id, code, guest_pin_hash, record) values ($1,'Weekly planning',$2,'418207',$3,true)", [co.id, co.users[0], await hashPin('2468')])
const calls = new Calls(t.db, esl, { sipDomain: 'localhost', soundsDir: '/s', recordingsDir: dir, maxCallSeconds: 7200, speak }), logins = new SipLogins('localhost')
// Billing on a pretend Stripe: two plans for sale, the demo company on one of them with a card, mail printed to the console.
const [plan] = await t.admin("insert into plans (name, public, seat_cents, minutes_per_seat, overage_cents_per_min, number_cents, numbers_included, trial_days, stripe_product, stripe_seat_price, stripe_number_price) values ('Team', true, 2500, 1000, 2, 500, 1, 14, 'prod_t', 'price_ts', 'price_tn') returning id")
await t.admin("insert into plans (name, public, seat_cents, minutes_per_seat, overage_cents_per_min, number_cents, numbers_included, ai_cents_per_min, trial_days, stripe_product, stripe_seat_price, stripe_number_price) values ('Team with AI', true, 3500, 1500, 1.5, 500, 2, 0.4, 14, 'prod_a', 'price_as', 'price_an')")
await t.admin("update tenants set plan_id = $1, stripe_customer = 'cus_demo', stripe_subscription = 'sub_demo', billing_state = 'active', had_subscription = true, period_start = date_trunc('month', now()), period_end = date_trunc('month', now()) + interval '1 month', sub_seat_price = 'price_ts', sub_number_price = 'price_tn' where id = $2", [plan.id, co.id])
// Connection quality on the two newest answered calls: one clean, one where the customer's side broke up.
for (const [i, c] of (await t.admin("select id, tenant_id, user_id from calls where status = 'answered' order by started_at desc limit 2")).entries())
  await t.admin("insert into call_quality (tenant_id, call_id, side, user_id, mos, codec, packets) values ($1,$2,'customer',null,$3,'opus',9000), ($1,$2,'agent',$4,4.4,'opus',9000)", [c.tenant_id, c.id, i ? 3.1 : 4.3, c.user_id])
// Live text without audio or a speech engine: lines come from the control server below, suggestions from a pretend Claude.
const heard = new Map<string, LiveLine[]>()
const app = build(t.db, calls, logins, { liveRecent: id => heard.get(id) ?? [], suggest: async () => { await wait(800); return { text: 'I can check the elevator hours with the building and call you back today.', model: 'demo', cost: 0.002 } }, origin: 'http://localhost:5178', sipDomain: 'localhost', turnHost: 'localhost', turnSecret: 'x', recordingsDir: dir, speak, vault: new Vault('dev'), pay: new FakePayments(), mail: mailer('log', 'Switchyard <no-reply@localhost>') })
const start = esl.bgapi.bind(esl)
esl.bgapi = cmd => { const r = start(cmd), id = /origination_uuid=([^,}]+)/.exec(cmd)![1]; if (cmd.includes('Answer=auto') || cmd.includes('gateway')) void wait(cmd.includes('gateway') ? 2500 : 300).then(() => { const p = esl.pending.get(id); if (p) { esl.pending.delete(id); if (cmd.includes('3055550199')) p.ok('-ERR USER_BUSY'); else { esl.up.add(id); p.ok('+OK ' + id) } } }); return r }
const api = esl.api.bind(esl); esl.api = async c => { const [n, , , f] = c.split(' '); if (n === 'uuid_record' && f?.startsWith(dir)) { await mkdir(path.dirname(f), { recursive: true }); await writeFile(f, wav) } return api(c) }
new WebSocketServer({ port: 5066, host: '127.0.0.1', handleProtocols: () => 'sip' }).on('connection', s => s.on('message', m => {
  const x = String(m), h = (n: string) => new RegExp(`^${n}:.*$`, 'mi').exec(x)?.[0] ?? ''
  if (x.startsWith('REGISTER')) s.send(['SIP/2.0 200 OK', h('Via'), h('From'), h('To') + ';tag=x', h('Call-ID'), h('CSeq'), h('Contact') + ';expires=120', 'Content-Length: 0', '', ''].join('\r\n'))
}))
createServer((q, r) => {
  // /say?who=customer&text=...: a line on ann's call, as if the speech engine heard it. /hint, /pause?reason=busy, /alarm: the other live events.
  const at = new URL(q.url ?? '/', 'http://x'), x = at.searchParams, c = calls.current(co.users[0]), live = (ev: string, d: object) => c && calls.emit('live', c.id, ev, { callId: c.id, ...d })
  if (at.pathname === '/say' && c) { const l: LiveLine = { callId: c.id, who: x.get('who') === 'agent' ? 'agent' : 'customer', at: Math.round((Date.now() - c.startedAt) / 100) / 10, text: x.get('text') ?? 'Hello.' }; heard.set(c.id, [...heard.get(c.id) ?? [], l]); live('live', l); return r.end('ok') }
  if (at.pathname === '/hint' && c) { calls.emit('live-to', co.id, [co.users[0]], 'live-hint', { callId: c.id, cardId: randomUUID(), text: x.get('text') ?? 'Ask which floor, and whether there is an elevator.' }); return r.end('ok') }
  if (at.pathname === '/pause') { live(x.get('reason') ? 'live-paused' : 'live-resumed', x.get('reason') ? { reason: x.get('reason') } : {}); return r.end('ok') }
  if (at.pathname === '/alarm') { calls.emit('live-to', co.id, [co.users[0]], 'live-alarm', { callId: randomUUID(), agentId: co.users[1], agentName: 'bob', phrase: 'lawyer', cardName: 'Legal threat' }); return r.end('ok') }
  const u = randomUUID(); if (q.url === '/ring') { esl.up.add(u); void calls.incoming({ uuid: u, to: '19545550140', from: '+13055550123' }) } else if (q.url === '/accept') void until(() => esl.leg('browser')).then(() => esl.answer('browser')).catch(() => console.log('accept: nobody is ringing; press /ring first')); /* ann, already signed in, also runs the service */ else if (q.url === '/operator') void t.admin("update users set operator_role = 'owner' where email = 'ann@example.com'").then(() => t.admin("insert into user_totp (user_id, secret, confirmed) select id, 'x', true from users where email = 'ann@example.com' on conflict do nothing")); r.end('ok') }).listen(8089, '127.0.0.1')
await app.listen({ host: '127.0.0.1', port: 8080 }); console.log('ready', co.id)
