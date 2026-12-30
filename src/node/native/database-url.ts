/**
 * External-Postgres engine: point bunbase's REST/Auth/Storage at a Postgres you
 * already run, via `--database-url` / `createBackend({ databaseUrl })`. Uses the
 * same connection pool as the embedded native engine; `?sslmode=` turns on TLS.
 *
 * The target is treated as shared/pre-existing: bootstrap runs idempotently and
 * never assumes exclusive ownership or an empty database.
 */
import type { DbEngine } from '../../db/engine.js'
import { createPgPool, poolSize } from '../../db/pg-pool.js'

/** Small, because others use that server too; raise it with BUNBASE_DB_POOL_SIZE. */
const EXTERNAL_POOL_SIZE = 5

export interface ParsedConnectionString {
  host: string
  port: number
  user: string
  password?: string
  database: string
  /** from `?sslmode=`: how to use TLS */
  sslmode?: string
}

/** Parse a `postgres://user:pass@host:port/dbname` connection string. */
export function parseConnectionString(raw: string): ParsedConnectionString {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`invalid database URL: ${raw}`)
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`unsupported database URL scheme "${url.protocol}" (expected postgres:// or postgresql://)`)
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''))
  if (!database) throw new Error(`database URL is missing a database name: ${raw}`)
  const sslmode = url.searchParams.get('sslmode') ?? undefined
  if (sslmode && !['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'].includes(sslmode)) {
    throw new Error(`unknown sslmode "${sslmode}" in the database URL`)
  }
  return {
    host: url.hostname || '127.0.0.1',
    port: url.port ? parseInt(url.port, 10) : 5432,
    user: url.username ? decodeURIComponent(url.username) : 'postgres',
    password: url.password ? decodeURIComponent(url.password) : undefined,
    database,
    sslmode,
  }
}

const isLoopback = (host: string): boolean =>
  host === 'localhost' || host === '[::1]' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host)

export interface DatabaseUrlEngineOptions {
  databaseUrl: string
  log?: (msg: string) => void
}

export async function createDatabaseUrlEngine(opts: DatabaseUrlEngineOptions): Promise<DbEngine> {
  const conn = parseConnectionString(opts.databaseUrl)
  if (!conn.sslmode && !isLoopback(conn.host)) {
    throw new Error(
      `the database URL for ${conn.host} does not say how to encrypt the connection. Add ?sslmode=verify-full, ` +
        `or ?sslmode=disable if the network in between is trusted (a Docker network, for example)`
    )
  }
  opts.log?.(`connecting to external postgres at ${conn.host}:${conn.port}/${conn.database} as ${conn.user}`)
  const { user, ...rest } = conn
  const engine = createPgPool({ target: { ...rest, username: user }, max: poolSize(EXTERNAL_POOL_SIZE) })
  try {
    await engine.query('select 1') // report a bad address or password now
  } catch (e) {
    await engine.close()
    throw e
  }
  return engine
}
