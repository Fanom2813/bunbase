/**
 * Native embedded Postgres engine - PocketBase-class footprint with real
 * Postgres semantics. Downloads platform binaries once (~12 MB from
 * theseus-rs/postgresql-binaries), runs initdb with memory-lean settings,
 * and manages the postgres child process. Trust auth over a private unix
 * socket directory (0700), never TCP.
 */
import { sha256Hex } from '../../crypto.js'
import { randomBytes } from '../../crypto.js'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { DbEngine } from '../../db/engine.js'
import { addPgvector } from './pgvector.js'
import { addEmulatedExtensions } from './emulated-extensions.js'
import { createPgPool, openSql, poolSize, type PgTarget } from '../../db/pg-pool.js'

const DEFAULT_PG_VERSION = '17.7.0'

/** Beyond the pool: the listener, lookups, pg_dump, and CLI commands that attach to a running server. */
const SPARE_CONNECTIONS = 20
/** A CLI command attached to someone else's server needs little. */
const ATTACHED_POOL_SIZE = 2

/** Positive integer from an env var, or the fallback. */
const envMs = (name: string, fallback: number): number => {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** How long to wait for the postmaster to start accepting connections. */
const startupTimeoutMs = (): number => envMs('BUNBASE_PG_STARTUP_TIMEOUT_MS', 20_000)

/**
 * How long to wait once postgres has answered "starting up". Generous on
 * purpose: after an unclean shutdown this is crash recovery, and giving up
 * mid-recovery leaves a database that would have opened fine unreachable.
 */
const recoveryTimeoutMs = (): number => envMs('BUNBASE_PG_RECOVERY_TIMEOUT_MS', 300_000)

/** Options for {@link createNativeEngine}. */
export interface NativeEngineOptions {
  /** Postgres data directory (created + initdb'd if missing). */
  dataDir: string
  /** Postgres version tag from theseus-rs/postgresql-binaries. */
  version?: string
  /** Where downloaded binaries are cached. Default ~/.cache/bunbase */
  cacheDir?: string
  /** sink for progress lines (download, install); no-op when omitted */
  log?: (msg: string) => void
  /** Also listen on this port of 127.0.0.1, for the user `postgres` with this password. */
  tcp?: { port: number; password: string }
}

function target(): string {
  const arch = process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : null
  if (!arch) throw new Error(`unsupported architecture for native engine: ${process.arch}`)
  if (process.platform === 'darwin') return `${arch}-apple-darwin`
  if (process.platform === 'linux') return `${arch}-unknown-linux-gnu`
  throw new Error(`unsupported platform for native engine: ${process.platform} (use the default PGlite engine)`)
}

/** A binary install is only usable if both the server and its catalog seed are present. */
function isCompleteInstall(dir: string): boolean {
  return existsSync(join(dir, 'bin', 'postgres')) && existsSync(join(dir, 'share', 'postgres.bki'))
}

/**
 * Pinned SHA-256 digests for the tarballs we download, keyed by
 * `postgresql-<version>-<target>`. A pinned entry is enforced offline (strongest
 * integrity). For versions/targets not listed here we fall back to the checksum
 * the release publishes alongside the tarball, which still defends against
 * truncated downloads and mismatched redirects.
 */
const PINNED_SHA256: Record<string, string> = {
  // theseus-rs/postgresql-binaries 17.7.0 (the DEFAULT_PG_VERSION). Refresh
  // these from the release *.sha256 files whenever DEFAULT_PG_VERSION changes.
  'postgresql-17.7.0-x86_64-unknown-linux-gnu': '66ad03281a43624f955c8e16ac975cb0ab751e7edf8ba35308e3b08dd7d065c3',
  'postgresql-17.7.0-aarch64-unknown-linux-gnu': '89cc2f089880cc8e5e6b7a29387829ec4e4779427855bc0b9fa187c8fce33c8b',
  'postgresql-17.7.0-x86_64-apple-darwin': '0dd8c25173524bad4ae8ef6b970da1ac40f4c1f231150c416ccb8cd06feff8f2',
  'postgresql-17.7.0-aarch64-apple-darwin': '727ac08d20a704014a0d51eb3300aa0c8e292c1cf0a1c99d4f4b1002e1420220',
}

/** Verify the downloaded archive against a pinned digest, else the release's published .sha256. */
async function verifyTarball(tarball: Uint8Array, key: string, url: string): Promise<void> {
  const actual = sha256Hex(tarball)
  const pinned = PINNED_SHA256[key]
  if (pinned) {
    if (actual !== pinned) {
      throw new Error(`postgres binary checksum mismatch for ${key}: expected ${pinned}, got ${actual}`)
    }
    return
  }
  // No local pin - verify against the checksum the release publishes.
  const res = await fetch(`${url}.sha256`)
  if (!res.ok) throw new Error(`could not fetch checksum for ${key}: HTTP ${res.status}`)
  const expected = (await res.text()).trim().split(/\s+/)[0].toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error(`malformed published checksum for ${key}`)
  if (actual !== expected) {
    throw new Error(`postgres binary checksum mismatch for ${key}: expected ${expected}, got ${actual}`)
  }
}

/** Download + unpack Postgres binaries if not already cached (concurrency-safe). Returns the install dir. */
export async function ensurePostgres(version = DEFAULT_PG_VERSION, cacheDir?: string, log?: (m: string) => void): Promise<string> {
  // Your own Postgres (Homebrew, apt, a build with PostGIS, pgvector, …) instead of the downloaded one
  const own = process.env.BUNBASE_PG_DIR
  if (own) {
    if (!existsSync(join(own, 'bin', 'postgres')) || !existsSync(join(own, 'bin', 'initdb'))) {
      throw new Error(`BUNBASE_PG_DIR=${own}: no bin/postgres and bin/initdb there`)
    }
    log?.(`using the Postgres in ${own}`)
    return own
  }
  const t = target()
  const root = cacheDir ?? join(homedir(), '.cache', 'bunbase')
  const dir = join(root, `postgresql-${version}-${t}`)
  await download(version, t, root, dir, log)
  // (built for 17; a folder we may not write to still has a working PostgreSQL)
  if (version.startsWith('17.')) await addPgvector(dir, t).catch((e: Error) => log?.(`pgvector was not added to ${dir}: ${e.message}`))
  addEmulatedExtensions(dir)
  return dir
}

async function download(version: string, t: string, root: string, dir: string, log?: (m: string) => void): Promise<void> {
  if (isCompleteInstall(dir)) return

  // Concurrency-safe: multiple test workers / processes may call this at once on
  // a cold cache. Each downloads + extracts to a unique temp path, then atomically
  // renames into place - so no worker ever sees a partially-extracted install dir.
  const url = `https://github.com/theseus-rs/postgresql-binaries/releases/download/${version}/postgresql-${version}-${t}.tar.gz`
  mkdirSync(root, { recursive: true })
  const uniq = `${process.pid}-${randomBytes(6).toHex()}`
  const tmpDir = join(root, `.tmp-${version}-${t}-${uniq}`)

  try {
    if (isCompleteInstall(dir)) return // another worker finished while we started
    log?.(`downloading postgres ${version} (${t})…`)
    const res = await fetch(url)
    if (!res.ok) throw new Error(`failed to download ${url}: HTTP ${res.status}`)
    const tarball = await res.bytes()
    // Integrity-check the tarball before executing anything it contains.
    await verifyTarball(tarball, `postgresql-${version}-${t}`, url)
    await new Bun.Archive(tarball).extract(tmpDir)
    const unpacked = join(tmpDir, `postgresql-${version}-${t}`) // the archive's one top-level directory
    if (!isCompleteInstall(unpacked)) throw new Error('postgres archive extracted incompletely')

    // publish atomically; if another worker already did (or a stale dir exists), reconcile
    try {
      renameSync(unpacked, dir)
    } catch {
      if (!isCompleteInstall(dir)) {
        rmSync(dir, { recursive: true, force: true })
        renameSync(unpacked, dir)
      }
    }
    log?.(`postgres installed to ${dir}`)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

const HBA_FILE = 'bunbase_hba.conf'
/** Room for programs that use the port, such as an ORM. */
const TCP_CONNECTIONS = 30

const TUNED_CONF = `
# bunbase: memory-lean settings for an embedded, single-app Postgres
listen_addresses = ''
shared_buffers = 16MB
effective_cache_size = 128MB
dynamic_shared_memory_type = posix
max_connections = 10
wal_level = minimal
max_wal_senders = 0
synchronous_commit = off
logging_collector = off
timezone = 'UTC'
`

/**
 * Count queries for Studio's Query Performance page, as Supabase does. Left out when
 * this Postgres build lacks it, or the project's own config says what to load.
 */
function statementStats(installDir: string, dataDir: string): string[] {
  const has = ['lib', 'lib/postgresql'].some((lib) =>
    ['so', 'dylib'].some((ext) => existsSync(join(installDir, lib, `pg_stat_statements.${ext}`)))
  )
  const own = /^\s*shared_preload_libraries\s*=/m.test(readFileSync(join(dataDir, 'postgresql.conf'), 'utf8'))
  return has && !own ? ['-c', 'shared_preload_libraries=pg_stat_statements', '-c', 'pg_stat_statements.max=1000'] : []
}

/**
 * Boot the embedded Postgres child (initdb on first run) and return a {@link DbEngine}
 * backed by a pool of connections, plus one for LISTEN/NOTIFY.
 */
export async function createNativeEngine(opts: NativeEngineOptions): Promise<DbEngine> {
  const installDir = await ensurePostgres(opts.version, opts.cacheDir, opts.log)
  const bin = (name: string) => join(installDir, 'bin', name)

  // initdb on first boot
  if (!existsSync(join(opts.dataDir, 'PG_VERSION'))) {
    mkdirSync(opts.dataDir, { recursive: true })
    const init = Bun.spawnSync([bin('initdb'), '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '-D', opts.dataDir], { stdout: 'pipe', stderr: 'pipe' })
    if (!init.success) throw new Error(`initdb failed:\n${init.stderr.toString() || `exit code ${init.exitCode}`}`)
    appendFileSync(join(opts.dataDir, 'postgresql.conf'), TUNED_CONF)
  }

  // A stale postmaster.pid (from a crashed run) makes postgres refuse to start.
  // Remove it if the process it names is no longer alive.
  removeStalePidFile(join(opts.dataDir, 'postmaster.pid'), opts.dataDir)

  // private socket dir - trust auth is safe because only this user can reach it.
  // Keep the path short: macOS caps unix socket paths at ~104 chars.
  const sockDir = mkdtempSync(join(tmpdir(), 'tb-'))
  chmodSync(sockDir, 0o700)

  // For other programs on this computer: a port, with a password. Bunbase itself keeps to the socket.
  const own = /^\s*listen_addresses\s*=\s*'[^']/m.test(readFileSync(join(opts.dataDir, 'postgresql.conf'), 'utf8'))
  const tcp = own ? undefined : opts.tcp
  const port = tcp?.port ?? 5432
  if (tcp) {
    // the file initdb made trusts everyone who reaches a port
    writeFileSync(join(opts.dataDir, HBA_FILE), 'local all all trust\nhost all all 127.0.0.1/32 scram-sha-256\n', { mode: 0o600 })
  }

  let childExited = false
  const child = Bun.spawn([bin('postgres'),
    '-D', opts.dataDir,
    '-k', sockDir,
    // on the command line, so data dirs whose config says 10 have room for the pool too
    '-c', `max_connections=${poolSize() + SPARE_CONNECTIONS + (tcp ? TCP_CONNECTIONS : 0)}`,
    ...(tcp ? ['-p', String(port), '-c', 'listen_addresses=127.0.0.1', '-c', `hba_file=${join(opts.dataDir, HBA_FILE)}`] : []),
    // quieter when idle: logical replication cannot run at wal_level minimal anyway, and the background writer
    // looked at the buffers 5 times a second (once a second here; the checkpointer does the real work)
    '-c', 'max_logical_replication_workers=0',
    '-c', 'bgwriter_delay=1000',
    ...statementStats(installDir, opts.dataDir),
  ], {
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'pipe',
    onExit: () => void (childExited = true),
  })
  let stderr = ''
  const logListeners: ((chunk: string) => void)[] = []
  void (async () => {
    const text = new TextDecoder()
    for await (const d of child.stderr) {
      const chunk = text.decode(d, { stream: true })
      stderr = (stderr + chunk).slice(-4000)
      for (const cb of logListeners) cb(chunk)
    }
  })()

  // Best-effort: if this Node process exits without a clean close() (crash,
  // uncaught signal), take the postgres child down with it so it doesn't
  // orphan and hold the data dir. Removed in close().
  const killChild = (): void => {
    if (!childExited) child.kill('SIGTERM')
  }
  process.once('exit', killChild)

  const socketPath = join(sockDir, `.s.PGSQL.${port}`)
  const target: PgTarget = { path: socketPath, username: 'postgres', database: 'postgres' }
  const waitUntilReady = async (): Promise<void> => {
    // Two different waits. A socket that refuses connections means the
    // postmaster has not opened it yet — quick, and bounded tightly. A 57P03
    // ("the database system is starting up") is a *reply*: postgres is alive
    // and running crash recovery, which after an unclean shutdown of a busy
    // database can legitimately take minutes on a loaded host. Holding both to
    // 20s meant recovery that would have finished at 25s surfaced as a fatal
    // startup error, and the database never came up again.
    const deadline = Date.now() + startupTimeoutMs()
    const recoveryDeadline = Date.now() + recoveryTimeoutMs()
    let announcedStart = false
    let announcedRecovery = false
    for (;;) {
      const probe = openSql(target, 1)
      try {
        await probe.unsafe('select 1')
        return
      } catch (e) {
        const starting = (e as { errno?: string })?.errno === '57P03'
        if (starting) {
          // Every start answers 57P03 for its first moments, clean shutdown or
          // not; only postgres's own log says it is recovering.
          if (!announcedStart) {
            announcedStart = true
            console.warn('  postgres is starting up; waiting…')
          }
          if (!announcedRecovery && /not properly shut down|automatic recovery in progress/.test(stderr)) {
            announcedRecovery = true
            console.warn('  postgres is recovering from an unclean shutdown; waiting…')
          }
          if (Date.now() > recoveryDeadline) throw e
          await Bun.sleep(250)
          continue
        }
        if (childExited) {
          const detail = stderr.trim()
          throw new Error(
            `embedded postgres failed to start${detail ? `:\n${detail}` : ' (no output)'}\n\n` +
              `data dir: ${opts.dataDir}\n` +
              `If a previous run is still holding it, stop it; or delete the data dir to start fresh.`
          )
        }
        if (Date.now() > deadline) throw e
        await Bun.sleep(150)
      } finally {
        await probe.close({ timeout: 0 })
      }
    }
  }

  await waitUntilReady()
  if (tcp) {
    const sql = openSql(target, 1)
    // (hexadecimal, made by us)
    await sql.unsafe(`set password_encryption = 'scram-sha-256'; alter role postgres password '${tcp.password.replace(/[^\w-]/g, '')}'`).finally(() => sql.close({ timeout: 0 }))
  }
  const engine = createPgPool({
    target,
    keepPlans: true,
    onClose: async () => {
      if (!childExited) {
        child.kill('SIGINT') // fast shutdown
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            child.kill('SIGKILL')
            resolve()
          }, 5000)
          void child.exited.then(() => {
            clearTimeout(t)
            resolve()
          })
        })
      }
      rmSync(sockDir, { recursive: true, force: true })
    },
  })
  // (postgres.js, pg and Bun.SQL each read a socket's folder from a URL in their own way, but all of them know PGHOST)
  engine.env = { SUPABASE_DB_URL: 'postgresql:///postgres', PGHOST: sockDir, PGPORT: String(port), PGUSER: 'postgres' }
  engine.onLog = (cb) => void logListeners.push(cb)
  return engine
}

/**
 * A live postmaster already serving `dataDir`, read from its own pid file.
 *
 * Postgres records everything needed to reach it - pid, port and the socket
 * directory - so no separate state file is needed, and the file is maintained by
 * postgres rather than by us. Returns null when there is no server, when the pid
 * it names is dead (a crashed run leaves the file behind), or when it has not
 * reported "ready".
 */
export interface RunningPostmaster {
  pid: number
  port: number
  socketDir: string
}

export function readRunningPostmaster(dataDir: string): RunningPostmaster | null {
  const pidPath = join(dataDir, 'postmaster.pid')
  if (!existsSync(pidPath)) return null
  try {
    // Format is positional and stable across supported versions:
    // 1 pid, 2 data dir, 3 start time, 4 port, 5 socket dir, ... 8 status.
    const lines = readFileSync(pidPath, 'utf8').split('\n')
    const pid = parseInt(lines[0]?.trim() ?? '', 10)
    const port = parseInt(lines[3]?.trim() ?? '', 10)
    const socketDir = lines[4]?.trim()
    if (!pid || !port || !socketDir) return null
    try {
      process.kill(pid, 0) // throws when the process is gone
    } catch {
      return null // stale file from a crashed run
    }
    // Line 8 is "ready" once it is accepting connections; anything else (e.g.
    // "starting") means connecting would race the boot.
    if ((lines[7]?.trim() ?? '') !== 'ready') return null
    return { pid, port, socketDir }
  } catch {
    return null
  }
}

/**
 * Attach to a postmaster that another process already started for `dataDir`,
 * as a client, without starting one of our own.
 *
 * Two postmasters cannot share a data directory, so every command that opened
 * the engine directly - migrate, status, inspect, db diff, db pull - failed with
 * `lock file "postmaster.pid" already exists` whenever a server was running,
 * which is precisely when you would want to run them. The socket is 0700 and
 * same-uid, so reaching it grants nothing that access to the data directory did
 * not already grant.
 *
 * Returns null when nothing is running, leaving the caller to start its own.
 */
export async function attachNativeEngine(dataDir: string): Promise<DbEngine | null> {
  const running = readRunningPostmaster(dataDir)
  if (!running) return null
  const socketPath = join(running.socketDir, `.s.PGSQL.${running.port}`)
  if (!existsSync(socketPath)) return null
  // We did not start it, so there is nothing to stop on close.
  return createPgPool({
    target: { path: socketPath, username: 'postgres', database: 'postgres' },
    max: ATTACHED_POOL_SIZE,
  })
}

/**
 * Postgres refuses to boot if a postmaster.pid names a live process. When the
 * previous run crashed the pid is stale; postgres usually clears it, but if the
 * data dir moved or the boot ID differs it may not - remove it when the named
 * pid is dead so a fresh start succeeds.
 */
/**
 * Decide whether a postmaster.pid describes a postmaster that is really still
 * running, given the file's contents and two probes (injected so this is
 * testable without spawning processes).
 *
 * "Is some process holding this PID?" is not the same question. PIDs are
 * recycled, and in a container they are recycled immediately: every start
 * numbers processes from 1, so a pid file left by a killed container names a
 * PID that the *new* container has almost certainly reissued — often to node
 * itself. Postgres then refuses to start ("lock file postmaster.pid already
 * exists"), and because the collision recurs on every boot, the database never
 * comes up again. So the PID must be confirmed to belong to a postgres process
 * for this data directory before the file is treated as live.
 *
 * Unknowable cases stay conservative: if the process is alive and we cannot
 * identify it, the file is left alone and postgres reports the conflict itself.
 */
export function pidFileIsStale(
  contents: string,
  dataDir: string,
  isAlive: (pid: number) => boolean,
  describe: (pid: number) => string | null
): boolean {
  const [pidLine, dirLine] = contents.split('\n')
  const pid = parseInt(pidLine?.trim() ?? '', 10)
  if (!pid || pid < 1) return true

  // Line 2 is the data directory the postmaster was started with. A different
  // one means this file was left by another cluster entirely.
  const recorded = dirLine?.trim()
  if (recorded && resolve(recorded) !== resolve(dataDir)) return true

  if (!isAlive(pid)) return true

  const cmd = describe(pid)
  if (cmd === null) return false // cannot identify: let postgres decide
  return !cmd.includes('postgres')
}

/** What is running as `pid`, or null if that cannot be determined. */
function describeProcess(pid: number): string | null {
  try {
    // Linux: the canonical source, and the only one available in the slim
    // container images bunbase ships in (no ps).
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim()
  } catch {
    /* not Linux, or the process vanished between the liveness check and here */
  }
  try {
    const ps = Bun.spawnSync(['ps', '-p', String(pid), '-o', 'command='], { stdout: 'pipe', stderr: 'pipe' })
    return ps.success ? ps.stdout.toString().trim() : null
  } catch {
    return null
  }
}

function removeStalePidFile(pidPath: string, dataDir: string): void {
  if (!existsSync(pidPath)) return
  try {
    const contents = readFileSync(pidPath, 'utf8')
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0) // throws if the process does not exist
        return true
      } catch {
        return false
      }
    }
    if (pidFileIsStale(contents, dataDir, isAlive, describeProcess)) {
      rmSync(pidPath, { force: true })
    }
  } catch {
    // unreadable pid file - let postgres decide
  }
}

