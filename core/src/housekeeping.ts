import { stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { Db } from './db.ts'

const inside = (root: string, p: string) => { const f = path.resolve(root, p); return f.startsWith(path.resolve(root) + path.sep) ? f : null }
const BATCH = 500

/** Deletes recordings older than the company keeps them and SIP captures older than 14 days, and finds recordings of calls that were cut off by a restart. */
export async function housekeeping(db: Db, recordingsDir: string): Promise<{ removed: number; recovered: number }> {
  let removed = 0, recovered = 0
  for (const t of (await db.system('select * from tenant_ids() id')).map(r => r.id as string)) {
    for (;;) {
      const old = await db.tenant(t, q => q(`select call_id, path from recordings where created_at < now() - make_interval(days => (select keep_recordings_days from tenants)) order by created_at limit ${BATCH}`)); if (!old.length) break
      const gone: string[] = []
      for (const r of old) {
        const f = inside(recordingsDir, r.path); if (!f) { console.error('recording outside its folder:', r.call_id); continue }
        // The database row goes only after the file is really gone, so nothing is forgotten on disk.
        try { await unlink(f); gone.push(r.call_id) } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') gone.push(r.call_id); else console.error('recording not deleted:', r.call_id, (e as Error).message) }
      }
      if (gone.length) await db.tenant(t, async q => { await q('delete from recordings where call_id = any($1)', [gone]); await q("insert into audit_log (tenant_id, action, detail) values ($1,'recordings_expired',$2)", [t, JSON.stringify({ count: gone.length })]) })
      removed += gone.length; if (gone.length < old.length) break
    }
    // Room meetings: the same retention, the same order of file first, row after.
    for (;;) {
      const old = await db.tenant(t, q => q(`select id, path from room_recordings where created_at < now() - make_interval(days => (select keep_recordings_days from tenants)) order by created_at limit ${BATCH}`)); if (!old.length) break
      const gone: string[] = []
      for (const r of old) { const f = inside(recordingsDir, r.path); if (!f) { console.error('room recording outside its folder:', r.id); continue } try { await unlink(f); gone.push(r.id) } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') gone.push(r.id); else console.error('room recording not deleted:', r.id, (e as Error).message) } }
      if (gone.length) await db.tenant(t, async q => { await q('delete from room_recordings where id = any($1)', [gone]); await q("insert into audit_log (tenant_id, action, detail) values ($1,'recordings_expired',$2)", [t, JSON.stringify({ count: gone.length, rooms: true })]) })
      removed += gone.length; if (gone.length < old.length) break
    }
    for (const c of await db.tenant(t, q => q("select c.id from calls c left join recordings r on r.call_id = c.id where c.status = 'interrupted' and r.call_id is null and c.started_at > now() - interval '2 days' and c.started_at < now() - interval '3 hours'"))) {
      const rel = `${t}/${c.id}.wav`, f = inside(recordingsDir, rel), s = f && await stat(f).catch(() => null)
      if (s && s.size > 16_000) { await db.tenant(t, q => q("insert into recordings (call_id, tenant_id, kind, path, created_at) select id, tenant_id, 'call', $2, started_at from calls where id = $1 on conflict do nothing", [c.id, rel])); recovered++ }
    }
  }
  // Captured SIP messages go after 14 days; with their call, they go at once.
  await db.system('select sip_expire()')
  return { removed, recovered }
}
