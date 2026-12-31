/**
 * Database engine abstraction. Two implementations:
 *  - PGlite (WASM Postgres): portable, runs in the browser; heavier RAM.
 *  - Native embedded Postgres (Node only): PocketBase-class footprint.
 * The rest of bunbase only talks to this interface.
 */

/** Result of a query: returned rows plus, for writes, the affected row count. */
export interface EngineResults<T = any> {
  /** result rows, typed as `T` */
  rows: T[]
  /** rows touched by an INSERT/UPDATE/DELETE; undefined for plain SELECTs */
  affectedRows?: number
}

/** One statement's result as Postgres sent it: column types, and every value as text. */
export interface EngineTextResult {
  fields: { name: string; type: number }[]
  rows: (string | null)[][]
}

/** How to treat the connection after a query or transaction. */
export interface RunOptions {
  /** the SQL is arbitrary (SQL editor, cron): wipe any session state it leaves behind */
  reset?: boolean
  /** a regular check that nobody waits for: pooled engines keep it off the pool, whose connections would all open for it */
  background?: boolean
  /** SQL to run right after `begin`, in the same trip (pooled engines) */
  begin?: string
}

/** Handle passed to a transaction callback; scoped to the open transaction. */
export interface EngineTx {
  /** run a parameterized query within the transaction */
  query<T = any>(sql: string, params?: unknown[]): Promise<EngineResults<T>>
  /** run one or more statements within the transaction (no params) */
  exec(sql: string): Promise<void>
  /** see {@link DbEngine.script} */
  script?(sql: string): Promise<RawRows[]>
}

/** One statement's rows as Postgres sent them, still text. */
export type RawRows = (Uint8Array | string | null)[][]

/**
 * The single database interface the rest of bunbase talks to, regardless of
 * whether it's backed by PGlite, native embedded Postgres, or the pg-mem subset.
 */
export interface DbEngine {
  /** true for subset engines (pg-mem) that can't run the full plpgsql/RLS bootstrap */
  minimalBootstrap?: boolean
  /**
   * true when queries run side by side on several connections. The engine then
   * cleans up after `exec`, `execMany` and `reset` itself. Otherwise there is one
   * shared session, and `Database.resetSession` does it.
   */
  pooled?: boolean
  /** the environment with which another program of this user finds the same database, if it can */
  env?: { SUPABASE_DB_URL: string } & Record<string, string>
  /** run a parameterized query */
  query<T = any>(sql: string, params?: unknown[], opts?: RunOptions): Promise<EngineResults<T>>
  /** the first row of a parameterized query, as the bytes Postgres sent; for results that are passed on unread */
  queryRaw?(sql: string, params: unknown[]): Promise<(Uint8Array | null)[]>
  /**
   * The first value of the first row (null without one) of a query of our own whose plan is kept for the next time, or
   * undefined when that didn't work and the ordinary way has to be taken. It has a connection of its own and runs with
   * our rights: never for SQL that policies or a project's functions have a say in, whose plans may remember a user. The
   * value must be text or json, which is all that comes in the same form as from {@link query}.
   */
  lookup?(sql: string, params: string[]): Promise<string | null | undefined>
  /**
   * Run `setup` (trusted) and then one parameterized statement, in one trip and one
   * transaction; undefined when this statement can't be sent that way, and nothing ran.
   */
  queryAfter?<T = any>(setup: string, sql: string, params: unknown[]): Promise<EngineResults<T>> | undefined
  /** run multiple SQL statements (no params) */
  exec(sql: string): Promise<void>
  /**
   * Run a multi-statement script and return one result per statement.
   *
   * Same wire path as {@link exec} - the underlying clients already hand back a
   * result set per command, `exec` just drops them. The SQL editor needs them,
   * because the extended (parameterized) protocol `query` uses accepts exactly
   * one command per message and rejects a script with 42601.
   */
  execMany?(sql: string): Promise<EngineResults[]>
  /** like {@link execMany}, but leaves the values as text for a caller with its own type rules (Studio) */
  execText?(sql: string): Promise<EngineTextResult[]>
  /**
   * Run statements in one trip and, unless they say otherwise, one transaction, and give each one's rows undecoded.
   * For SQL of our own that keeps to `set local`: the connection is not wiped after it.
   */
  script?(sql: string): Promise<RawRows[]>
  /** run `fn` in a transaction that nothing else can put a query into; pooled engines run several at once */
  transaction<T>(fn: (tx: EngineTx) => Promise<T>, opts?: RunOptions): Promise<T>
  /** settings every connection starts with (pooled engines); call before serving */
  setSessionDefaults?(settings: Record<string, string>): Promise<void>
  /** subscribe to pg_notify on a channel; returns an unsubscribe function */
  listen(channel: string, cb: (payload: string) => void): Promise<() => void>
  /** follow the server's own log, as it is written; only where this process runs the server */
  onLog?(cb: (chunk: string) => void): void
  /** close the underlying connection/instance */
  close(): Promise<void>
}

/** Simple async mutex for engines that serialize over one connection. */
export class Mutex {
  private tail: Promise<void> = Promise.resolve()

  /** Acquire the lock; await the returned release fn's turn, then call it to free it. */
  async lock(): Promise<() => void> {
    let release!: () => void
    const next = new Promise<void>((r) => (release = r))
    const prev = this.tail
    this.tail = this.tail.then(() => next)
    await prev
    return release
  }

  /** Run `fn` while holding the lock; releases even if `fn` throws. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.lock()
    try {
      return await fn()
    } finally {
      release()
    }
  }
}
