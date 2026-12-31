/**
 * The real-Postgres engine: a pool of `Bun.SQL` connections behind {@link DbEngine}.
 * Shared by the embedded server (unix socket) and `--database-url` (TCP).
 *
 * Requests run side by side, so nothing may stay behind on a connection when it
 * goes back to the pool. Role and claims are transaction-local (`withContext`).
 * Raw scripts, and callers that pass `reset`, can run a bare `SET` or leave a
 * transaction open, so their connection is wiped before anyone else gets it.
 * Settings every request needs are sent when a connection opens: they are the
 * session's defaults, so the wipe restores them instead of losing them.
 */
import { SQL, type ReservedSQL } from 'bun'
import { availableParallelism, totalmem } from 'node:os'
import type { DbEngine, EngineResults, EngineTextResult, EngineTx, RawRows, RunOptions } from './engine.js'
import { isSqlState } from './errors.js'
import { normalizeParams, withLiterals } from './literals.js'
import { decodeValue, PgWireError } from '../node/native/wire.js'

/** Where and how to connect; a subset of `Bun.SQL`'s options. */
export interface PgTarget {
  /** unix socket file; wins over host/port */
  path?: string
  host?: string
  port?: number
  username: string
  password?: string
  database: string
  /** libpq `sslmode`; unset means no TLS */
  sslmode?: string
}

export interface PgPoolOptions {
  target: PgTarget
  /** connections to open, besides one that listens for notifications and one for background checks; Bun opens them all on first use */
  max?: number
  /** keep the plans of {@link DbEngine.lookup}: only for a server of our own, as a connection pooler in between loses them */
  keepPlans?: boolean
  /** teardown after the connections are closed */
  onClose?: () => Promise<void> | void
}

/**
 * Without a setting: as many connections as there are CPU cores, but 2 to 6, and 3 at most under 2 GB of RAM. Fast queries
 * are limited by the one JavaScript thread, so more connections only help slow ones, and each takes about 5 MB in Postgres.
 */
export function defaultPoolSize(cores = availableParallelism(), memory = totalmem()): number {
  const size = Math.min(6, Math.max(2, cores))
  return memory < 2 * 1024 ** 3 ? Math.min(size, 3) : size
}
/** Seconds before an unused connection is closed, so an idle server stays small. Opening them again takes about 10 ms. */
const IDLE_SECONDS = 5
/** The same for the connection of background checks, which come together and then not for half a minute. */
const BACKGROUND_IDLE_SECONDS = 1
/** Seconds that close() lets running queries finish. */
const CLOSE_SECONDS = 5

/** Pool size from BUNBASE_DB_POOL_SIZE, or `fallback`. */
export function poolSize(fallback = defaultPoolSize()): number {
  const n = Number(process.env.BUNBASE_DB_POOL_SIZE)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

/** A bare `Bun.SQL` client for `target`. Connects on first use. */
export function openSql(target: PgTarget, max: number, connection: Record<string, string> = {}, idleTimeout = IDLE_SECONDS, prepare = false): SQL {
  const { sslmode, path, host, port, ...login } = target
  return new SQL({
    adapter: 'postgres',
    ...login,
    ...(path ? { path } : { host, port }),
    // always explicit: Bun would otherwise take the mode from DATABASE_URL or PGSSLMODE
    tls: sslmode ?? 'disable',
    max,
    idleTimeout,
    // Named statements outlive schema changes, and make Bun JSON-encode text that is already JSON.
    prepare,
    connection,
  } as unknown as SQL.Options)
}

export function createPgPool(opts: PgPoolOptions): DbEngine {
  const max = opts.max ?? poolSize()
  const defaults: Record<string, string> = { search_path: '"$user", public, extensions' }
  let sql = openSql(opts.target, max, defaults)
  // Its own client, so replacing the pool never drops a subscription.
  let listener: SQL | null = null
  let background: SQL | null = null
  let lookups: SQL | null = null

  /** Hand a connection back, wiped if it may carry someone's session state. */
  const giveBack = async (conn: ReservedSQL, wipe: boolean): Promise<void> => {
    if (wipe) {
      try {
        await conn.unsafe('rollback').simple() // only a warning when nothing is open
        await conn.unsafe('discard all').simple()
      } catch {
        await conn.close().catch(() => {}) // unknown state: never reuse it
        return
      }
    }
    conn.release()
  }

  const wiped = async <T>(fn: (conn: ReservedSQL) => Promise<T>): Promise<T> => {
    const conn = await reserve(sql)
    try {
      return await fn(conn)
    } finally {
      await giveBack(conn, true)
    }
  }

  return {
    pooled: true,
    query<T>(text: string, params?: unknown[], o?: RunOptions): Promise<EngineResults<T>> {
      if (o?.reset) return wiped((c) => runQuery<T>(c, text, params))
      if (o?.background) background ??= openSql(opts.target, 1, {}, BACKGROUND_IDLE_SECONDS)
      return runQuery<T>(o?.background ? background! : sql, text, params)
    },
    async queryRaw(text: string, params: unknown[]): Promise<(Uint8Array | null)[]> {
      try {
        return ((await sql.unsafe(text, normalizeParams(params)).raw()) as unknown as RawResult)[0]
      } catch (e) {
        throw asPgError(e)
      }
    },
    ...(opts.keepPlans && {
      async lookup(text: string, params: string[]): Promise<string | null | undefined> {
        // one connection does: each lookup takes a few microseconds, and they are sent without waiting for each other
        const own = (lookups ??= openSql(opts.target, 1, {}, IDLE_SECONDS, true))
        try {
          const value = ((await own.unsafe(text, params).raw()) as unknown as RawResult)[0]?.[0]
          return value ? utf8.decode(value) : null
        } catch (e) {
          // A value Postgres can't take (class 22) is the caller's doing, who must not cost others the connection. After
          // anything else, such as a plan that no longer fits the schema, start over with a new one.
          const { errno } = e as { errno?: unknown }
          if (lookups === own && !(isSqlState(errno) && errno.startsWith('22'))) {
            lookups = null
            void own.close({ timeout: CLOSE_SECONDS }).catch(() => {})
          }
          return undefined
        }
      },
    }),
    queryAfter<T>(setup: string, text: string, params: unknown[]): Promise<EngineResults<T>> | undefined {
      const statement = withLiterals(text, params)
      if (statement === null) return undefined
      // statements sent in one message are one transaction: all of it holds, or none
      return runScript(sql, `${setup}; ${statement}`).then((r) => r[r.length - 1] as EngineResults<T>)
    },
    script(text: string): Promise<RawRows[]> {
      return sendScript(sql, text)
    },
    async exec(text: string): Promise<void> {
      await wiped((c) => runScript(c, text))
    },
    execMany(text: string): Promise<EngineResults[]> {
      return wiped((c) => runScript(c, text))
    },
    execText(text: string): Promise<EngineTextResult[]> {
      return wiped((c) => sendScript(c, text)).then((all) =>
        all.map((res) => ({
          fields: res.columns,
          rows: res.map((raw) => raw.map((v) => (v === null ? null : utf8.decode(v)))),
        }))
      )
    },
    async transaction<T>(fn: (tx: EngineTx) => Promise<T>, o?: RunOptions): Promise<T> {
      const conn = await reserve(sql)
      let wipe = o?.reset ?? false
      let open = true
      // A query sent after the end would run on someone else's turn, as superuser.
      const check = (): void => {
        if (!open) throw new Error('this transaction has already ended')
      }
      const tx: EngineTx = {
        async query<R>(text: string, params?: unknown[]): Promise<EngineResults<R>> {
          check()
          return runQuery<R>(conn, text, params)
        },
        async exec(text: string): Promise<void> {
          check()
          wipe = true
          await runScript(conn, text)
        },
        script(text: string): Promise<RawRows[]> {
          check()
          return sendScript(conn, text)
        },
      }
      try {
        await runScript(conn, o?.begin ? `begin; ${o.begin}` : 'begin')
        const result = await fn(tx)
        open = false
        await runScript(conn, 'commit')
        return result
      } catch (e) {
        open = false
        await runScript(conn, 'rollback').catch(() => (wipe = true))
        throw e
      } finally {
        await giveBack(conn, wipe)
      }
    },
    async listen(channel: string, cb: (payload: string) => void): Promise<() => void> {
      listener ??= openSql(opts.target, 1)
      const sub = await listener.listen(channel, cb)
      return () => void sub.unlisten().catch(() => {})
    },
    async setSessionDefaults(settings: Record<string, string>): Promise<void> {
      Object.assign(defaults, settings)
      const old = sql
      sql = openSql(opts.target, max, defaults)
      await old.close({ timeout: CLOSE_SECONDS })
    },
    async close(): Promise<void> {
      await Promise.all([
        sql.close({ timeout: CLOSE_SECONDS }),
        background?.close({ timeout: CLOSE_SECONDS }),
        lookups?.close({ timeout: CLOSE_SECONDS }),
        listener?.close({ timeout: 0 }),
      ]).catch(() => {})
      await opts.onClose?.()
    },
  }
}

type RawRow = (Uint8Array | null)[]
type RawResult = RawRow[] & {
  /** null when there was no statement, only blanks or comments */
  command: string | null
  count: number | null
  columns: { name: string; type: number }[]
}

async function reserve(sql: SQL): Promise<ReservedSQL> {
  try {
    return await sql.reserve()
  } catch (e) {
    throw asPgError(e)
  }
}

async function runQuery<T>(sql: SQL, text: string, params?: unknown[]): Promise<EngineResults<T>> {
  try {
    // Without values, `unsafe` would run every statement in `text`. The template
    // form lets Postgres refuse more than one, which stops stacked SQL injection.
    const query = params?.length ? sql.unsafe(text, normalizeParams(params)) : sql(asTemplate(text))
    return decode<T>((await query.raw()) as unknown as RawResult)
  } catch (e) {
    throw asPgError(e)
  }
}

function asTemplate(text: string): TemplateStringsArray {
  return Object.defineProperty([text], 'raw', { value: [text] }) as unknown as TemplateStringsArray
}

async function runScript(sql: SQL, text: string): Promise<EngineResults[]> {
  return (await sendScript(sql, text)).map((r) => decode(r))
}

/** Run a script and return one undecoded result per statement. */
async function sendScript(sql: SQL, text: string): Promise<RawResult[]> {
  try {
    const res = (await sql.unsafe(text).simple().raw()) as unknown as RawResult | RawResult[]
    // several statements give a plain array of results, without a command of its own
    return 'command' in res ? [res] : res
  } catch (e) {
    throw asPgError(e)
  }
}

const utf8 = new TextDecoder()
const COUNTED = /^(select|insert|update|delete|merge|fetch|move|copy)/i

/** Raw text rows to objects, with the same JS types PGlite gives. */
function decode<T>(res: RawResult): EngineResults<T> {
  const { columns } = res
  const rows = res.map((raw) => {
    const row: Record<string, unknown> = {}
    for (let i = 0; i < columns.length; i++) {
      const v = raw[i]
      row[columns[i].name] = v === null ? null : decodeValue(utf8.decode(v), columns[i].type)
    }
    return row as T
  })
  return { rows, affectedRows: COUNTED.test(res.command ?? '') ? (res.count ?? undefined) : undefined }
}

/** Bun puts the SQLSTATE in `errno`; everything here reads it from `code`. */
function asPgError(e: unknown): unknown {
  const pg = e as { errno?: unknown; message?: string } & Record<'detail' | 'hint' | 'severity' | 'position' | 'where', string | undefined>
  const errno = pg?.errno
  if (!isSqlState(errno)) return e
  return new PgWireError(pg.message ?? 'postgres error', {
    code: errno,
    detail: pg.detail,
    hint: pg.hint,
    severity: pg.severity,
    position: pg.position,
    where: pg.where,
  })
}
