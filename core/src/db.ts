import pg from 'pg'
export type Row = Record<string, any>
export type Query = (sql: string, params?: unknown[]) => Promise<Row[]>
export interface Db {
  /** Runs in a transaction that can only see this tenant's rows. */
  tenant<T>(tenantId: string, fn: (q: Query) => Promise<T>): Promise<T>
  /** Only for the security-definer lookups in 001_init.sql. */
  system: Query
}
export function connect(url: string): Db & { close(): Promise<void> } {
  const pool = new pg.Pool({ connectionString: url, max: 10 })
  pool.on('error', e => console.error('database connection lost:', e.message))
  return {
    async tenant(tenantId, fn) {
      const c = await pool.connect(); let broken: Error | undefined
      try {
        await c.query('begin'); await c.query("select set_config('app.tenant_id', $1, true)", [tenantId])
        const r = await fn(async (s, p) => (await c.query(s, p)).rows); await c.query('commit'); return r
      } catch (e) { await c.query('rollback').catch(x => { broken = x }); throw e } finally { c.release(broken) }
    },
    system: async (s, p) => (await pool.query(s, p)).rows,
    close: () => pool.end(),
  }
}
