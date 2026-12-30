/** A command and the server that may already be running for the same project: use it, or refuse. */
import { deriveApiKeys } from '../jwt.js'
import type { DbEngine } from '../db/engine.js'
import { attachNativeEngine, createNativeEngine, readRunningPostmaster } from '../node/native/engine.js'
import { loadSupabaseProject } from '../node/project.js'
import { CONFIG_CHANGED_TEXT, configChanged, pendingMigrations, pendingMigrationsText } from './pending.js'
import { readServerLock, type ServerLock } from '../node/server-lock.js'
import type { CliOptions } from './options.js'

/**
 * The engine to read `dataDir` through, reusing a server that is already running
 * for it rather than trying to start a second postmaster on the same directory.
 *
 * Two postmasters cannot share a data directory, so migrate/status/inspect/db
 * diff/db pull all failed with `lock file "postmaster.pid" already exists` while
 * a server was up - exactly when you would reach for them. Attaching also keeps
 * the reader consistent with what the running server is serving.
 */
export async function openNativeForReading(dataDir: string, log?: (m: string) => void): Promise<DbEngine> {
  const attached = await attachNativeEngine(dataDir)
  if (attached) {
    log?.('using the server already running on this data directory')
    return attached
  }
  return createNativeEngine({ dataDir, log })
}

/**
 * Refuse to run when a server holds `dataDir`, for commands that would delete it.
 *
 * `db reset` used to go ahead: the wipe removed postmaster.pid along with
 * everything else, which is the very lock that should have stopped it, so a second
 * postmaster then initialised a fresh cluster on the same path. The running
 * server was left serving `connection closed` on every request with its database
 * deleted from under it - and reset reported success.
 */
export function refuseIfServerRunning(dataDir: string | undefined, command: string): void {
  if (!dataDir) return
  const running = readRunningPostmaster(dataDir)
  if (!running) return
  console.error(
    `\n  \u2716 ${command} needs a data directory that a running server is using.\n` +
      `    A server is live on ${dataDir} (pid ${running.pid}).\n` +
      `    Stop it first, then run ${command} again.\n`
  )
  process.exit(1)
}

/**
 * Refuse to run when a server is up on an engine this process cannot share.
 *
 * Only the native engine can be joined: it runs a real postmaster reachable over a
 * socket. PGlite is an in-process embedded build, so a second process opening the
 * same directory is two writers on one set of files - that produced a ledger row
 * for a migration whose table was missing, unrepairable by re-running `migrate`
 * because the ledger already said applied. pgmem holds everything in memory, so a
 * second process shares nothing and its migration is a no-op that claims success.
 * Both are worse than stopping, so stop is what we ask for.
 */
export function refuseIfUnshareableServer(opts: CliOptions, command: string): void {
  if (opts.engine === 'native' || opts.databaseUrl) return
  const running = readServerLock(opts.dir)
  if (!running) return
  // migrate/status/inspect go through the running server instead (see
  // runViaServer); only what cannot be delegated gets here.

  const why =
    opts.engine === 'pgmem'
      ? 'the pgmem engine keeps the database in memory, so this process shares nothing with it'
      : 'the wasm engine (PGlite) runs in-process, and two processes writing one data directory corrupt it'
  console.error(
    `\n  \u2716 Cannot run ${command} while a server is running on the ${opts.engine} engine.\n` +
      `    ${why}.\n` +
      `    A server is live for this project (pid ${running.pid}${running.port ? `, port ${running.port}` : ''}).\n` +
      `    Stop it and run ${command} again${opts.engine === 'pgmem' ? '; restarting applies migrations on boot' : ''}.\n`
  )
  process.exit(1)
}

/**
 * Call the admin API of the server already serving this project.
 *
 * This is how migrate/status/inspect work on the wasm and pgmem engines, which no
 * second process can open: PGlite runs in-process and pgmem holds the database in
 * memory, so the only route to the live database is through the process that owns
 * it. The native engine does not come here - it attaches to its postmaster
 * directly, which needs no key and works with any secret.
 *
 * Exits with an explanation rather than returning, because every caller wants to
 * stop: reaching the server is the only way for them to do the right thing.
 */
async function callRunningServer<T>(opts: CliOptions, lock: ServerLock, path: string, init?: RequestInit): Promise<T> {
  // Same derivation the server used, so no key needs to be passed around. In
  // production the server signs unique keys per start, which cannot be re-derived, unless the project has its own secret.
  if (process.env.NODE_ENV === 'production' && opts.secretFrom !== 'own') {
    console.error(
      `\n  \u2716 Cannot reach the running server under NODE_ENV=production.\n` +
        `    Keys are unique per start there, so this command cannot authenticate.\n` +
        `    Stop the server and run it again.\n`
    )
    process.exit(1)
  }
  const { serviceRoleKey } = await deriveApiKeys(opts.jwtSecret, 'deterministic')
  const url = `http://${lock.host}:${lock.port}${path}`
  let res: Response
  try {
    res = await fetch(url, {
      ...init,
      headers: {
        apikey: serviceRoleKey,
        authorization: `Bearer ${serviceRoleKey}`,
        'content-type': 'application/json',
        ...(init?.headers as Record<string, string> | undefined),
      },
    })
  } catch (e) {
    console.error(
      `\n  \u2716 A server is recorded for this project (pid ${lock.pid}) but ${url} did not answer.\n` +
        `    ${(e as Error)?.message ?? e}\n` +
        `    If it has since stopped, delete .bunbase/server.json and try again.\n`
    )
    process.exit(1)
  }
  if (res.status === 401 || res.status === 403) {
    console.error(
      `\n  \u2716 The running server rejected this command's key.\n` +
        `    It was most likely started with a different --jwt-secret (or BUNBASE_JWT_SECRET).\n` +
        `    Pass the same secret, or stop the server and run this again.\n`
    )
    process.exit(1)
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    console.error(`\n  \u2716 The running server returned ${res.status}: ${body?.error ?? 'unknown error'}\n`)
    process.exit(1)
  }
  return (await res.json()) as T
}

/**
 * Run `command` through the server already serving this project, when the engine
 * leaves no other way in.
 *
 * PGlite is in-process and pgmem is in-memory, so the process that owns the
 * database is the only one that can touch it. Rather than refusing, the commands
 * that have an admin equivalent are delegated to it: migrations still go through
 * `Database.runMigrations` on the server, so ordering, transactions, ledger
 * bookkeeping, seed hashing and the pgmem skip behaviour are the same code that
 * `start` runs - not a reimplementation behind an endpoint.
 *
 * Returns false when there is nothing to delegate to, leaving the caller to open
 * the database itself. The native engine never gets here: attaching to its
 * postmaster is better, needing no key and working with any secret.
 */
export async function runViaServer(opts: CliOptions): Promise<boolean> {
  if (opts.engine === 'native' || opts.databaseUrl) return false
  const lock = readServerLock(opts.dir)
  if (!lock) return false

  const note = `  using the server already running on port ${lock.port} (${lock.engine} engine)`

  if (opts.command === 'migrate') {
    const project = await loadSupabaseProject(opts.dir)
    console.log(note)
    const body = { migrations: project.migrations, seedSql: project.seedSql }
    const { applied } = await callRunningServer<{ applied: string[] }>(opts, lock, '/admin/v1/migrate', {
      method: 'POST',
      body: JSON.stringify(body),
    })
    if (applied.length > 0) console.log(`  applied migrations: ${applied.join(', ')}`)
    const { migrations } = await callRunningServer<{ migrations: unknown[] }>(opts, lock, '/admin/v1/migrations')
    console.log(`${migrations.length} migration(s) applied.`)
    return true
  }

  if (opts.command === 'status') {
    console.log(note)
    console.log(`server: running on http://${lock.host === '0.0.0.0' ? '127.0.0.1' : lock.host}:${lock.port} (pid ${lock.pid})`)
    const { migrations, failed } = await callRunningServer<{
      migrations: { version: string; name: string | null }[]
      failed?: { name: string; error: string } | null
    }>(opts, lock, '/admin/v1/migrations')
    if (migrations.length === 0) console.log('no migrations applied')
    for (const m of migrations) console.log(`${m.version}  ${m.name ?? ''}`)
    if (failed) console.log(`FAILED  ${failed.name}: ${failed.error}`)
    const waiting = await pendingMigrations(opts.dir, migrations)
    if (waiting.length > 0) console.log(`  ⚠ ${pendingMigrationsText(waiting)}`)
    if (configChanged(opts.dir)) console.log(`  ⚠ ${CONFIG_CHANGED_TEXT}`)
    return true
  }

  if (opts.command === 'inspect') {
    console.log(note)
    const { tables } = await callRunningServer<{ tables: { name: string; rowCount: number }[] }>(
      opts,
      lock,
      '/admin/v1/tables?schema=public'
    )
    if (tables.length === 0) {
      console.log('No tables in schema "public".')
      return true
    }
    const pad = Math.max(5, ...tables.map((t) => t.name.length))
    console.log(`${'table'.padEnd(pad)}  ${'rows'.padStart(10)}`)
    for (const t of tables) console.log(`${t.name.padEnd(pad)}  ${String(t.rowCount).padStart(10)}`)
    return true
  }

  return false
}

/**
 * `db reset` on a project that is being served: the server wipes itself and starts again in place (SIGUSR2),
 * which is what `supabase db reset` does with the stack running. Returns false when this server cannot, e.g. one
 * of an older version, and the caller then refuses as before.
 */
export async function resetRunningServer(opts: CliOptions): Promise<boolean> {
  if (opts.databaseUrl) return false
  const lock = readServerLock(opts.dir)
  if (!lock?.canReset) return false
  console.log(`  the server on port ${lock.port} (pid ${lock.pid}) wipes its data and starts again`)
  process.kill(lock.pid, 'SIGUSR2')
  const until = Date.now() + 180_000
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 300))
    const now = readServerLock(opts.dir)
    if (now && now.startedAt !== lock.startedAt) {
      console.log(`  reset complete - the server is up again on port ${now.port}; the migrations and seed of this folder are applied`)
      return true
    }
  }
  console.error(`\n  \u2716 The server did not come back within 3 minutes; see its own log.\n`)
  process.exit(1)
}
