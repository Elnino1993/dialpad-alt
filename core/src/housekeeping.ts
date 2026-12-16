import { readdir, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { Db } from './db.ts'

const inside = (root: string, p: string) => { const f = path.resolve(root, p); return f.startsWith(path.resolve(root) + path.sep) ? f : null }
const BATCH = 500

/** Deletes one company's recordings of one table that are older than the company keeps them. The row goes only after the file is really gone, so nothing is forgotten on disk. */
async function expire(db: Db, recordingsDir: string, t: string, table: 'recordings' | 'room_recordings', key: 'call_id' | 'id', extra: { rooms?: true } = {}) {
  let removed = 0
  for (;;) {
    const old = await db.tenant(t, q => q(`select ${key} id, path from ${table} where created_at < now() - make_interval(days => (select keep_recordings_days from tenants)) order by created_at limit ${BATCH}`)); if (!old.length) break
    const gone: string[] = []
    for (const r of old) {
      const f = inside(recordingsDir, r.path); if (!f) { console.error('recording outside its folder:', r.id); continue }
      try { await unlink(f); gone.push(r.id) } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') gone.push(r.id); else console.error('recording not deleted:', r.id, (e as Error).message) }
    }
    if (gone.length) await db.tenant(t, async q => { await q(`delete from ${table} where ${key} = any($1)`, [gone]); await q("insert into audit_log (tenant_id, action, detail) values ($1,'recordings_expired',$2)", [t, JSON.stringify({ count: gone.length, ...extra })]) })
    removed += gone.length; if (gone.length < old.length) break
  }
  return removed
}

const ROOM_FILE = /^room-[0-9a-f-]{36}\.wav$/, LATE = 3 * 3600_000 // a meeting lasts two hours at most
/** Meeting recordings a restart cut off are closed at the file's last write; a room file older than any meeting with no row at all is removed. Returns the files removed. */
async function roomFiles(db: Db, recordingsDir: string, t: string) {
  for (const r of await db.tenant(t, q => q("select id, path, started_at from room_recordings where ended_at is null and started_at < now() - interval '3 hours'"))) {
    const f = inside(recordingsDir, r.path), s = f && await stat(f).catch(() => null)
    await db.tenant(t, q => q('update room_recordings set ended_at = greatest(started_at, $2) where id = $1 and ended_at is null', [r.id, s ? s.mtime : r.started_at]))
  }
  const dir = inside(recordingsDir, t); if (!dir) return 0
  const old: string[] = []
  for (const n of await readdir(dir).catch(() => [] as string[])) if (ROOM_FILE.test(n) && ((await stat(path.join(dir, n)).catch(() => null))?.mtimeMs ?? Infinity) < Date.now() - LATE) old.push(`${t}/${n}`)
  if (!old.length) return 0
  const known = new Set((await db.tenant(t, q => q('select path from room_recordings where path = any($1)', [old]))).map(r => r.path as string))
  let removed = 0; for (const rel of old) if (!known.has(rel)) { await unlink(path.join(recordingsDir, rel)).then(() => removed++, e => console.error('room file not deleted:', rel, e.message)) }
  return removed
}

/** Deletes recordings older than the company keeps them and SIP captures older than 14 days, and finds recordings of calls that were cut off by a restart. */
export async function housekeeping(db: Db, recordingsDir: string): Promise<{ removed: number; recovered: number }> {
  let removed = 0, recovered = 0
  for (const t of (await db.system('select * from tenant_ids() id')).map(r => r.id as string)) {
    removed += await expire(db, recordingsDir, t, 'recordings', 'call_id')
    removed += await expire(db, recordingsDir, t, 'room_recordings', 'id', { rooms: true }) // room meetings: the same retention
    removed += await roomFiles(db, recordingsDir, t)
    // Failed room tries count for an hour only.
    await db.tenant(t, async q => { await q("delete from room_caller_failures where at < now() - interval '1 hour'"); await q("delete from room_pin_failures where at < now() - interval '1 hour'") })
    for (const c of await db.tenant(t, q => q("select c.id from calls c left join recordings r on r.call_id = c.id where c.status = 'interrupted' and r.call_id is null and c.started_at > now() - interval '2 days' and c.started_at < now() - interval '3 hours'"))) {
      const rel = `${t}/${c.id}.wav`, f = inside(recordingsDir, rel), s = f && await stat(f).catch(() => null)
      if (s && s.size > 16_000) { await db.tenant(t, q => q("insert into recordings (call_id, tenant_id, kind, path, created_at) select id, tenant_id, 'call', $2, started_at from calls where id = $1 on conflict do nothing", [c.id, rel])); recovered++ }
    }
  }
  // Captured SIP messages go after 14 days; with their call, they go at once.
  await db.system('select sip_expire()')
  return { removed, recovered }
}
