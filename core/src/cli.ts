/** Runs as the database owner: node src/cli.ts migrate | add-company | add-user | add-number | limits | own-numbers | reset-second-step | ai-limit | operator | billing-clock | send-reports | purge-closed */
import { readdir, readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline/promises'
import pg from 'pg'
import { hashPassword } from './auth.ts'
import { sendReports } from './reports.ts'
import { billingClock } from './billing/clock.ts'
import { paymentsFromEnv } from './billing/payments.ts'
import { connect } from './db.ts'
import { purgeClosed } from './leaving.ts'
import { carrierFromEnv } from './carrier.ts'
import { mailer } from './mail.ts'
import { normalize } from './rules.ts'

const [cmd, ...args] = process.argv.slice(2), c = new pg.Client({ connectionString: process.env.ADMIN_DATABASE_URL })
const die = (m: string): never => { throw new Error(m) }
const company = async (name: string): Promise<string> => (await c.query('select id from tenants where name = $1', [name])).rows[0]?.id ?? die(`No company "${name}"`)

async function migrate() {
  await c.query('create table if not exists migrations (name text primary key, at timestamptz default now())')
  const dir = new URL('../db/', import.meta.url)
  for (const f of (await readdir(dir)).filter(x => x.endsWith('.sql')).sort()) {
    if ((await c.query('select 1 from migrations where name = $1', [f])).rowCount) continue
    await c.query('begin')
    try { await c.query(await readFile(new URL(f, dir), 'utf8')); await c.query('insert into migrations (name) values ($1)', [f]); await c.query('commit') }
    catch (e) { await c.query('rollback'); throw e }
    console.log('applied', f)
  }
}
async function addCompany([name]: string[]) {
  if (!name) die('add-company "Name"')
  const t = (await c.query('insert into tenants (name) values ($1) returning id', [name])).rows[0].id
  await c.query("insert into departments (tenant_id, name) values ($1,'Sales')", [t])
  console.log('Company and Sales department created')
}
async function addUser([co, email, name, role = 'agent']: string[]) {
  if (!name) die('add-user "Company" email "Full name" [agent|supervisor|admin]')
  const t = await company(co), rl = createInterface({ input: process.stdin, output: process.stdout }), p = (await rl.question('Password, 12+ characters: ')).trim()
  rl.close()
  if (p.length < 12) die('The password is too short')
  // The first admin of a company owns it.
  const u = (await c.query('insert into users (tenant_id, email, name, role, password_hash, owner) values ($1,$2,$3,$4,$5, $4 = \'admin\' and not exists (select from users where tenant_id = $1 and owner)) returning id', [t, email, name, role, await hashPassword(p)])).rows[0].id
  await c.query('insert into department_members select tenant_id, id, $2 from departments where tenant_id = $1', [t, u])
  console.log('User added to all departments')
}
async function addNumber([co, raw, carrier = 'bulkvs', kind = 'main']: string[]) {
  const n = normalize(raw ?? '') ?? die('add-number "Company" 9545550123 [bulkvs|telnyx] [main|pool]')
  await c.query('insert into numbers (e164, tenant_id, carrier, department_id, local_pool) values ($1,$2,$3,(select id from departments where tenant_id = $2 order by name limit 1),$4)', [n, await company(co), carrier, kind === 'pool'])
  console.log(n, 'added')
}
async function limits([co, calls, spend]: string[]) {
  if (!spend) die('limits "Company" simultaneousCalls dollarsPerDay')
  await c.query('update tenants set max_calls = $2, calls_ceiling = $2, max_spend_per_day = $3, spend_ceiling = $3 where id = $1', [await company(co), calls, spend])
  console.log('Limits saved. The company admin can lower them, but not go above.')
}
async function aiLimit([co, dollars]: string[]) {
  if (!dollars || !(Number(dollars) >= 0)) die('ai-limit "Company" dollarsPerDay')
  await c.query('update tenants set ai_max_per_day = least(ai_max_per_day, $2), ai_ceiling = $2 where id = $1', [await company(co), dollars]); console.log('Saved. This is the most the company can spend on call summaries per day.')
}
/** For your own company only: its admin may then add numbers in the interface. */
async function ownNumbers([co, on = 'on']: string[]) {
  await c.query('update tenants set can_add_numbers = $2 where id = $1', [await company(co ?? ''), on === 'on'])
  console.log(on === 'on' ? 'The company admin can add numbers' : 'Only the operator can add numbers')
}
/** For an admin who lost the phone and the recovery codes. Check who is asking first. */
async function resetSecondStep([email]: string[]) {
  const r = await c.query('delete from user_totp t using users u where u.id = t.user_id and lower(u.email) = lower($1) returning u.id, u.tenant_id', [email ?? '']); if (!r.rowCount) die('This person has no second step')
  await c.query('delete from sessions where user_id = $1', [r.rows[0].id]); await c.query("insert into audit_log (tenant_id, action, detail) values ($1,'second_step_reset',$2)", [r.rows[0].tenant_id, JSON.stringify({ id: r.rows[0].id, by: 'operator' })])
  console.log('Second step removed. The password stays the same.')
}
/** Opens the page "Companies" with the part of it a role allows: owner everything, support companies and SIP capture, billing plans and money. Give it to as few people as possible.
 * Here, not on the page, the first owner is made; "off" takes the desk away. */
async function operator([email, given = 'owner']: string[]) {
  const role = given === 'on' ? 'owner' : given // 'on' is how it was written before roles
  if (!email || !['owner', 'support', 'billing', 'off'].includes(role)) die('operator email [owner|support|billing|off]')
  const r = await c.query('update users set operator_role = $2 where lower(email) = lower($1) and active returning id, operator_role', [email, role === 'off' ? null : role]); if (!r.rowCount) die('No such person')
  await c.query('delete from sessions where user_id = $1', [r.rows[0].id])
  await c.query("insert into audit_log (tenant_id, action, detail) values (null, $1, $2)", [role === 'off' ? 'staff_removed' : 'staff_added', JSON.stringify({ email, role: r.rows[0].operator_role, by: 'service operator', operator: 'cli' })])
  console.log(role === 'off' ? 'Done. This person no longer sees other companies.' : `Done, as ${role}. They sign in again and must set up the second step first.`)
  if (!(await c.query("select 1 from users where operator_role = 'owner' and active")).rowCount) console.log('Nobody is an owner now. Make someone one: operator email owner')
}
/** One run of the hourly billing clock, with the Stripe and mail settings of the service (STRIPE_*, MAIL_URL). */
async function clock() {
  const db = connect(process.env.ADMIN_DATABASE_URL ?? die('ADMIN_DATABASE_URL is not set')), mail = mailer(process.env.MAIL_URL || 'log', process.env.MAIL_FROM || `Switchyard <no-reply@${process.env.DOMAIN || 'localhost'}>`)
  try { console.log(JSON.stringify(await billingClock(db, paymentsFromEnv(), mail))) } finally { await db.close() }
}
/** Sends the mail reports that are due this hour, once each. Run it from cron on the stand; the service does the same every hour. */
async function reports() {
  const db = connect(process.env.ADMIN_DATABASE_URL ?? die('ADMIN_DATABASE_URL is not set')), domain = process.env.DOMAIN || 'localhost', mail = mailer(process.env.MAIL_URL || 'log', process.env.MAIL_FROM || `Switchyard <no-reply@${domain}>`)
  try { console.log(JSON.stringify({ sent: await sendReports(db, mail, 'https://' + domain) })) } finally { await db.close() }
}
/** The daily deletion job, once, with the service's settings (/etc/switchyard/env: RECORDINGS_DIR, VOICES_DIR, STRIPE_*): companies closed more than 60 days ago go, rows and files, and data archives older than 7 days. Running it twice deletes nothing more. */
async function purge() {
  const need = (k: string) => process.env[k] || die(`${k} is not set`), recordingsDir = need('RECORDINGS_DIR'), voicesDir = need('VOICES_DIR'), db = connect(need('ADMIN_DATABASE_URL'))
  try { console.log(JSON.stringify(await purgeClosed(db, { recordingsDir, voicesDir, pay: paymentsFromEnv(), carrier: carrierFromEnv() }))) } finally { await db.close() }
}
const commands: Record<string, (a: string[]) => Promise<void>> = { migrate, 'add-company': addCompany, 'add-user': addUser, 'add-number': addNumber, limits, 'own-numbers': ownNumbers, 'reset-second-step': resetSecondStep, 'ai-limit': aiLimit, operator, 'billing-clock': clock, 'send-reports': reports, 'purge-closed': purge }
try { const run = commands[cmd] ?? die('Commands: ' + Object.keys(commands).join(', ')); await c.connect(); await run(args) }
catch (e) { console.error((e as Error).message); process.exitCode = 1 }
finally { await c.end().catch(() => {}) }
