/** `bunbase db …` and `bunbase inspect`. */
import { stateDir } from '../node/places.js'
import { mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { checkPristine } from '../db/pristine.js'
import { createBackend, inspectDb } from '../index.js'
import { computeDbDiff, pullSchema, shadowNativeDataDir } from '../node/db-diff.js'
import { FsStorageDriver } from '../node/fs-driver.js'
import { loadProjectConfig } from '../node/load-config.js'
import { exportProject, importProject } from '../node/native/dump.js'
import { createNativeEngine } from '../node/native/engine.js'
import { loadSupabaseProject } from '../node/project.js'
import { linkedDiff, linkedPull, readLink } from './link.js'
import { resolveDataDir, storagePlaces, usesS3, type CliOptions } from './options.js'
import { openNativeForReading, refuseIfServerRunning, resetRunningServer, refuseIfUnshareableServer, runViaServer } from './running-server.js'
import { jwtSigningKeys } from './settings.js'

/** The project's database, and where to build the one its migrations make. */
async function compared(opts: CliOptions) {
  const dataDir = resolveDataDir(opts)
  if (opts.engine !== 'native') return { liveDataDir: dataDir }
  return {
    liveEngine: await openNativeForReading(dataDir!, (m) => console.error(`  ${m}`)),
    makeShadowEngine: () => createNativeEngine({ dataDir: shadowNativeDataDir() }),
  }
}

async function localDiff(opts: CliOptions): Promise<string[]> {
  refuseIfUnshareableServer(opts, 'db diff')
  const project = await loadSupabaseProject(opts.dir)
  return computeDbDiff({
    ...(await compared(opts)),
    autoExposeNewTables: loadProjectConfig(opts.dir).api.autoExposeNewTables,
    migrations: project.migrations,
  })
}

/** DDL for schema changes that are not in the migrations yet. */
export async function dbDiff(opts: CliOptions): Promise<void> {
  // `bunbase db diff [-f name]` - DDL for schema changes not yet in migrations
  const ddl = opts.linked ? await linkedDiff(opts) : await localDiff(opts)
  if (ddl.length === 0) {
    console.error('No schema changes found.')
    return
  }
  const body = ddl.join('\n\n') + '\n'
  if (opts.diffFile) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    const path = join(opts.dir, 'supabase', 'migrations', `${stamp}_${opts.diffFile}.sql`)
    await mkdir(join(opts.dir, 'supabase', 'migrations'), { recursive: true })
    await Bun.write(path, body)
    console.error(`Wrote ${path}`)
  } else {
    process.stdout.write(body)
  }
}

/** Writes those changes as a migration. */
export async function dbPull(opts: CliOptions): Promise<void> {
  if (opts.linked ?? readLink(opts.dir) !== undefined) return linkedPull(opts)
  refuseIfUnshareableServer(opts, 'db pull')
  // `bunbase db pull [name]` - write the current schema delta as a migration
  // and record it as already applied (so `start` won't re-run it)
  const project = await loadSupabaseProject(opts.dir)
  const res = await pullSchema({
    ...(await compared(opts)),
    autoExposeNewTables: loadProjectConfig(opts.dir).api.autoExposeNewTables,
    migrations: project.migrations,
    migrationsDir: join(opts.dir, 'supabase', 'migrations'),
    name: opts.positionals[1] || 'remote_schema',
  })
  if (!res.path) {
    console.error('No schema changes to pull.')
    return
  }
  console.error(`Wrote ${res.path} and recorded it as applied (version ${res.version}).`)
}

/** The whole project as one file, or back from it. */
export async function dbArchive(opts: CliOptions): Promise<void> {
  const sub = opts.positionals[0]
  if (opts.engine !== 'native') {
    console.error(`db ${sub} needs the native engine (--engine native)`)
    process.exit(1)
  }
  const dataDir = resolveDataDir(opts)!
  const log = (m: string) => console.error(`  ${m}`)
  if (usesS3(storagePlaces(opts, loadProjectConfig(opts.dir).storage.buckets))) {
    log(`note: files in S3 storage are not part of the archive`)
  }
  const fail = (e: unknown): never => {
    console.error(`db ${sub} failed: ${(e as Error)?.message ?? e}`)
    process.exit(1)
  }
  if (sub === 'export') {
    // `bunbase db export -o <file>` - works against a running server; pg_dump
    // reads one consistent snapshot, so nothing stops
    const outFile = opts.outFile ?? resolve('bunbase-export.tar.gz')
    const { bytes, manifest } = await exportProject({ dataDir, storageDir: opts.storageDir, outFile, log }).catch(fail)
    console.error(`Wrote ${outFile} (${bytes} bytes, ${manifest.pristine.pristine ? 'pristine' : manifest.pristine.state})`)
    return
  }
  // `bunbase db import <file> [--force]` - into an empty or stopped data directory
  const file = opts.positionals[1]
  if (!file) {
    console.error('usage: bunbase db import <file> [--force]')
    process.exit(1)
  }
  refuseIfServerRunning(dataDir, 'db import')
  refuseIfUnshareableServer(opts, 'db import')
  const manifest = await importProject({
    dataDir,
    storageDir: opts.storageDir,
    file: resolve(file),
    force: opts.force,
    log,
  }).catch(fail)
  console.error(`Imported ${file} (dumped ${manifest.createdAt} from Postgres ${manifest.postgres})`)
}

/** Whether the database holds only what migrations and seed put there. */
export async function dbPristine(opts: CliOptions): Promise<void> {
  // `bunbase db pristine` - JSON on stdout; exit 0 pristine, 3 not
  if (opts.engine !== 'native') {
    console.error('db pristine needs the native engine (--engine native)')
    process.exit(1)
  }
  const engine = await openNativeForReading(resolveDataDir(opts)!, (m) => console.error(`  ${m}`))
  try {
    const state = await checkPristine(engine)
    process.stdout.write(JSON.stringify(state) + '\n')
    process.exitCode = state.pristine ? 0 : 3
  } finally {
    await engine.close()
  }
}

/** Wipes the project's data, then runs migrations and seed. */
export async function dbReset(opts: CliOptions): Promise<void> {
  // `bunbase db reset` - wipe data + storage and re-run migrations + seed fresh
  const dataDir = resolveDataDir(opts)
  // Checked before anything is deleted: the wipe would take postmaster.pid with
  // it, which is the lock that should have prevented a second cluster here.
  if (await resetRunningServer(opts)) return
  if (opts.engine === 'pgmem') {
    console.log('db reset has nothing to wipe on the pgmem engine: its database lives in memory and starts empty every time. Restart the server to begin again.')
    return
  }
  refuseIfServerRunning(dataDir, 'db reset')
  refuseIfUnshareableServer(opts, 'db reset')
  const storageDir = opts.storageDir || join(stateDir(opts.dir), 'storage')
  if (dataDir) await rm(dataDir, { recursive: true, force: true })
  await rm(storageDir, { recursive: true, force: true })
  console.log('  wiped database and storage')
  if (usesS3(storagePlaces(opts, loadProjectConfig(opts.dir).storage.buckets))) {
    console.log('  note: files in S3 storage were left alone; delete them there')
  }

  const project = await loadSupabaseProject(opts.dir)
  const engine = opts.engine === 'native' ? await createNativeEngine({ dataDir: dataDir!, log: (m) => console.log(`  ${m}`) }) : undefined
  if (opts.engine === 'wasm' && dataDir) await mkdir(dataDir, { recursive: true })
  await mkdir(storageDir, { recursive: true })
  const backend = await createBackend({
    engine,
    dataDir: opts.engine === 'native' ? undefined : dataDir,
    jwtSecret: opts.jwtSecret,
    migrations: project.migrations,
    seedSql: project.seedSql,
    autoExposeNewTables: loadProjectConfig(opts.dir).api.autoExposeNewTables,
    authSettings: loadProjectConfig(opts.dir).auth.settings,
    jwtSigningKeys: await jwtSigningKeys(opts.dir, loadProjectConfig(opts.dir).auth.signingKeysPath),
    storageDriver: new FsStorageDriver(storageDir),
    log: (m) => console.log(`  ${m}`),
  })
  const applied = await backend.db.listAppliedMigrations()
  console.log(`  reset complete - ${applied.length} migration(s) applied${project.seedSql ? ' + seed' : ''}`)
  await backend.close()
}

/** Row counts and sizes, table by table. */
export async function inspect(opts: CliOptions): Promise<void> {
  if (await runViaServer(opts)) return
  refuseIfUnshareableServer(opts, 'inspect')
  // `bunbase inspect` - per-table row counts and on-disk size
  const project = await loadSupabaseProject(opts.dir)
  const inspectDataDir = resolveDataDir(opts)
  const engine = opts.engine === 'native' ? await openNativeForReading(inspectDataDir!, (m) => console.log(`  ${m}`)) : undefined
  const backend = await createBackend({
    engine,
    dataDir: opts.engine === 'native' ? undefined : inspectDataDir,
    autoExposeNewTables: loadProjectConfig(opts.dir).api.autoExposeNewTables,
    migrations: project.migrations,
  })
  const rows = await inspectDb(backend.db, 'public')
  if (rows.length === 0) {
    console.log('No tables in schema "public".')
  } else {
    const pad = Math.max(5, ...rows.map((r) => r.table.length))
    console.log(`${'table'.padEnd(pad)}  ${'rows'.padStart(10)}  size`)
    for (const r of rows) {
      console.log(`${r.table.padEnd(pad)}  ${String(r.rows).padStart(10)}  ${r.size}`)
    }
  }
  await backend.close()
}
