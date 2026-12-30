/** PGlite (WASM) engine - imported dynamically so native mode never loads the WASM bundle. */
import type { PGlite as PGliteType, QueryOptions, Results } from '@electric-sql/pglite'
import { importInstalled, IS_BINARY } from '../node/engine-packages.js'
import type { DbEngine, EngineResults, EngineTextResult, EngineTx, RawRows } from './engine.js'

/** The packages are not in the single binary, which installs them when this engine is first used. */
const load = (module: string): Promise<any> => (IS_BINARY ? importInstalled('wasm', module) : import(module))

/** A parser for every type OID that leaves the value as it came. */
const AS_TEXT = new Proxy({} as Record<number, (v: string) => string>, { get: () => (v: string) => v })

/**
 * Build a {@link DbEngine} backed by PGlite (WASM Postgres) at `dataDir`, or an
 * in-memory database when `dataDir` is omitted. Loads the contrib extensions
 * Supabase enables by default.
 */
export async function createPgliteEngine(dataDir?: string): Promise<DbEngine> {
  const { PGlite } = await load('@electric-sql/pglite')
  // Supabase enables these by default; load the contrib modules so migrations
  // that call uuid_generate_v4(), crypt(), citext, etc. work out of the box.
  const contrib = ['uuid_ossp', 'pgcrypto', 'citext', 'pg_trgm', 'ltree', 'hstore', 'fuzzystrmatch', 'pg_stat_statements']
  const extensions: Record<string, any> = Object.fromEntries(
    await Promise.all(contrib.map(async (name) => [name, (await load(`@electric-sql/pglite/contrib/${name}`))[name]]))
  )
  extensions.vector = (await load('@electric-sql/pglite-pgvector')).vector
  if (!IS_BINARY) {
    // PostGIS is a separate package (bun add @electric-sql/pglite-postgis, same pglite version): use it when it is there
    const postgis = '@electric-sql/pglite-postgis'
    await import(postgis).then(
      (m) => void (extensions.postgis = m.postgis ?? m.default),
      () => {} // not installed
    )
  }
  const pg: PGliteType = new PGlite({ dataDir, extensions })
  await pg.waitReady

  // A script may leave a transaction open: it failed after its own `begin`, or never
  // committed. There is one connection, so every later query would fail or be lost with
  // it. What arrives while a script runs waits until that is undone.
  let script: Promise<unknown> | null = null
  const idle = async (): Promise<void> => {
    while (script) await script
  }
  const runScript = async (sql: string, options?: QueryOptions): Promise<Results[]> => {
    await idle()
    const run = pg.exec(sql, options)
    const mine = (script = run
      .catch(() => {})
      .then(() => pg.exec('rollback'))
      .catch(() => {})
      .finally(() => (script = null)))
    await mine
    return run
  }

  return {
    async query<T>(sql: string, params?: unknown[]): Promise<EngineResults<T>> {
      await idle()
      const res = await pg.query<T>(sql, params)
      return { rows: res.rows, affectedRows: res.affectedRows }
    },
    async exec(sql: string): Promise<void> {
      await idle()
      await pg.exec(sql)
    },
    async execMany(sql: string): Promise<EngineResults[]> {
      const results = await runScript(sql)
      return results.map((r) => ({ rows: r.rows, affectedRows: r.affectedRows }))
    },
    async execText(sql: string): Promise<EngineTextResult[]> {
      const results = await runScript(sql, { rowMode: 'array', parsers: AS_TEXT })
      return results.map((r) => ({
        fields: r.fields.map((f) => ({ name: f.name, type: f.dataTypeID })),
        rows: r.rows as unknown as (string | null)[][],
      }))
    },
    async script(sql: string): Promise<RawRows[]> {
      return (await runScript(sql, { rowMode: 'array', parsers: AS_TEXT })).map((r) => r.rows as unknown as RawRows)
    },
    async transaction<T>(fn: (tx: EngineTx) => Promise<T>): Promise<T> {
      await idle()
      return pg.transaction(async (tx) => {
        return fn({
          async query<R>(sql: string, params?: unknown[]): Promise<EngineResults<R>> {
            const res = await tx.query<R>(sql, params)
            return { rows: res.rows, affectedRows: res.affectedRows }
          },
          async exec(sql: string): Promise<void> {
            await tx.exec(sql)
          },
          async script(sql: string): Promise<RawRows[]> {
            return (await tx.exec(sql, { rowMode: 'array', parsers: AS_TEXT })).map((r) => r.rows as unknown as RawRows)
          },
        })
      }) as Promise<T>
    },
    async listen(channel: string, cb: (payload: string) => void): Promise<() => void> {
      return pg.listen(channel, cb)
    },
    close: () => pg.close(),
  }
}
