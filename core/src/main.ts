import { appendFile } from 'node:fs/promises'
import { SipLogins } from './auth.ts'
import { Calls } from './calls.ts'
import { connect } from './db.ts'
import { EslClient, inboundServer } from './esl.ts'
import { build, buildDirectory } from './server.ts'
import { deskDirectory, watchPhoneLogins } from './devices.ts'
import { housekeeping } from './housekeeping.ts'
import { mailer } from './mail.ts'
import { missedNotices } from './notices.ts'
import { paymentsFromEnv } from './billing/payments.ts'
import { carrierFromEnv } from './carrier.ts'
import { sendReports } from './reports.ts'
import { billingClock } from './billing/clock.ts'
import { Capture } from './capture.ts'
import { withSounds } from './sounds.ts'
import { lateTasks } from './tasks.ts'
import { purgeClosed } from './leaving.ts'
import { Vault } from './totp.ts'
import { DEFAULT_TEXT, speaker } from './voice.ts'
import { LiveAudio, liveConfig } from './live/audio.ts'
import { engineUp, Hearing, whisperServer, wireLive } from './live/hear.ts'
import Anthropic from '@anthropic-ai/sdk'
import { MODELS, suggester } from './insight.ts'
import { roomMaxOf } from './rooms.ts'

const env = (k: string): string => { const v = process.env[k]; if (!v) { console.error(`Missing ${k} in the environment`); process.exit(1) } return v }
const domain = env('DOMAIN'), recordingsDir = env('RECORDINGS_DIR'), directorySecret = env('DIRECTORY_SECRET')
const db = connect(env('DATABASE_URL')), esl = new EslClient('127.0.0.1', 8021, env('ESL_PASSWORD')), logins = new SipLogins(domain)
const speak = withSounds(db, env('VOICES_DIR'), speaker(env('VOICES_DIR')))
for (const text of Object.values(DEFAULT_TEXT)) await speak(text) // ready before the first call, and proof that speech works
const roomMax = (() => { try { return roomMaxOf(process.env.ROOMS_MAX_MEMBERS) } catch (e) { console.error((e as Error).message); process.exit(1) } })()
const calls = new Calls(db, esl, { sipDomain: domain, soundsDir: env('SOUNDS_DIR'), recordingsDir, maxCallSeconds: 7200, speak, roomMax, blfSecret: directorySecret })
// Live text: the audio comes in here, phrases go to whisper-server on this machine, lines to the agent and listening supervisors.
const liveCfg = (() => { try { return liveConfig() } catch (e) { console.error((e as Error).message); process.exit(1) } })(), engine = `http://127.0.0.1:${liveCfg.enginePort}`
const live = new LiveAudio(liveCfg), hearing = new Hearing(whisperServer(engine), { workers: liveCfg.workers, up: () => engineUp(engine) }); wireLive(db, calls, live, hearing); if (live.enabled) await live.listen(); calls.setLiveAudio(live)
const status = async () => { const s = await calls.status(); return live.enabled ? { ...s, live: { streams: live.count(), ...hearing.status(), engine: await engineUp(engine) } } : s }
const stale = (await db.system('select close_stale_calls() n'))[0].n
if (stale) console.log(`${stale} unfinished calls closed after a restart`)
const vault = new Vault(env('APP_SECRET'))
// Suggested answers during a call: the same key and model as the call summaries, and a short wait, because the agent is on the phone.
const suggest = process.env.ANTHROPIC_API_KEY ? (() => { try { return suggester(new Anthropic({ timeout: 30_000, maxRetries: 1 }), process.env.AI_MODEL || MODELS[0]) } catch (e) { console.error((e as Error).message); process.exit(1) } })() : undefined
// Billing runs only where Stripe is set up.
const pay = (() => { try { return paymentsFromEnv() } catch (e) { console.error((e as Error).message); process.exit(1) } })()
// With payments on, sign-up links and payment warnings must reach people.
if (!process.env.MAIL_URL && pay) { console.error('Missing MAIL_URL in the environment: with STRIPE_SECRET set, mail must really be sent'); process.exit(1) }
if (!process.env.MAIL_URL) console.warn('WARNING: MAIL_URL is empty, so no mail is sent. Invitation and password reset links are written only to this log, and anyone who can read the log can use them to sign in as that person.')
const mail = mailer(process.env.MAIL_URL || 'log', process.env.MAIL_FROM || `Switchyard <no-reply@${domain}>`)
const capture = new Capture(db, esl, { log: process.env.FS_LOG || undefined })
calls.on('leg closed', (leg, e) => void capture.closed(leg, e))
const carrier = carrierFromEnv()
const web = build(db, calls, logins, { capture, origin: 'https://' + domain, sipDomain: domain, turnHost: domain, turnSecret: env('TURN_SECRET'), recordingsDir, speak, vault, pay, carrier, mail, operatorMail: process.env.OPERATOR_MAIL || undefined, livePaused: id => hearing.pausedOf(id), liveRecent: id => hearing.recent(id), suggest })
calls.on('ended', missedNotices(db, mail, 'https://' + domain))
const dir = buildDirectory(logins, directorySecret, status, (tenantId, callId) => calls.emit('saved', tenantId, callId), (tenantId, contactId) => calls.emit('contact', tenantId, contactId), (user, asked, watching) => deskDirectory(db, vault, domain, user, asked, watching && { secret: directorySecret, ids: watching }))
const inbound = inboundServer(c => void calls.incoming(c).catch(e => console.error('incoming call:', e.message)))
await dir.listen({ host: '127.0.0.1', port: 8081 })
await web.listen({ host: '127.0.0.1', port: 8080 })
// Accept incoming calls only while we control FreeSWITCH. Otherwise its dialplan uses the fallback route.
esl.on('up', () => { if (!inbound.listening) inbound.listen(8084, '127.0.0.1') })
esl.on('down', () => inbound.close())
esl.start()
watchPhoneLogins(esl, ip => { console.log('blocking the phone port for', ip, 'after 30 wrong desk phone logins in 10 minutes'); void appendFile(process.env.BAN_FILE ?? '/var/lib/switchyard/ban/list', ip + '\n').catch(err => console.error('ban:', err.message)) })
capture.run()
console.log('Call service is running')
const tidy = () => housekeeping(db, recordingsDir).then(r => { if (r.removed || r.recovered) console.log(`recordings: ${r.removed} expired, ${r.recovered} recovered`) }).catch(e => console.error('housekeeping:', e.message))
setTimeout(tidy, 60_000).unref(); setInterval(tidy, 3600_000).unref()
const bill = () => billingClock(db, pay, mail).then(r => { if (r.held || r.suspended || r.graduated) console.log(`billing: ${r.held} held, ${r.suspended} paused, ${r.graduated} graduated`) }).catch(e => console.error('billing clock:', e.message))
setTimeout(bill, 90_000).unref(); setInterval(bill, 3600_000).unref()
const purge = () => purgeClosed(db, { recordingsDir, voicesDir: env('VOICES_DIR'), pay, carrier }).then(r => { if (r.deleted.length || r.expired) console.log(`leaving: ${r.deleted.length} closed companies deleted, ${r.expired} data archives expired`) }).catch(e => console.error('deletion job:', e.message))
setTimeout(purge, 300_000).unref(); setInterval(purge, 86400_000).unref()
const reports = () => sendReports(db, mail, 'https://' + domain).then(n => { if (n) console.log(`reports: ${n} mailed`) }).catch(e => console.error('reports:', e.message))
// At about a minute past each full hour, so a report set for 8 AM arrives at about 8:01.
setTimeout(() => { void reports(); setInterval(reports, 3600_000).unref() }, 3600_000 - Date.now() % 3600_000 + 60_000).unref()
// BulkVS: 911 records still waiting, the orders staff placed (10DLC approvals, number moves), numbers to give back. Nothing without its API key.
const follow = () => web.carrierTick().then(r => { if (r.e911 || r.released) console.log(`carrier: ${r.e911} 911 records sent, ${r.released} numbers given back`) }).catch(e => console.error('carrier work:', e.message))
if (carrier) { setTimeout(follow, 120_000).unref(); setInterval(follow, 3600_000).unref() }
const late = () => lateTasks(db, (t, ids) => calls.emit('tasks', t, ids)).catch(e => console.error('tasks:', e.message))
setInterval(late, 60_000).unref()
const stop = () => {
  inbound.close(); esl.stop()
  setTimeout(() => process.exit(0), 4000).unref()
  hearing.close(); void Promise.allSettled([web.close(), dir.close(), live.close(), db.close()]).then(() => process.exit(0))
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
