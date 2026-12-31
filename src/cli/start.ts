/** `bunbase start`, and `migrate`, `status` and `storage sync`, which open the project the same way. */
import { stateDir } from '../node/places.js'
import { existsSync, readFileSync, watch } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createBackend, createPgmemEngine, type BunbaseBackend } from '../index.js'
import { ConfigError } from '../node/config-toml.js'
import { isOwnVariable } from '../node/config-file.js'
import { checkDeployToken, deployReceiver } from '../node/deploy-functions.js'
import { remoteAccess } from '../node/remote.js'
import { FsStorageDriver } from '../node/fs-driver.js'
import { describeConfig, settingsNow } from '../node/config-file.js'
import { beginWithPushedConfig, hasPushedConfig, keepPushedConfig, restoreDatabase, takeConfig, templatesOf } from '../node/config-sync.js'
import { loadProjectConfig } from '../node/load-config.js'
import { loadFunctionEnv, loadFunctions } from '../node/load-functions.js'
import { dumpSql, importProject, restoreFileOf } from '../node/native/dump.js'
import { createNativeEngine } from '../node/native/engine.js'
import { loadSupabaseProject } from '../node/project.js'
import { findAvailablePort, serve } from '../node/server.js'
import { readServerLock, removeServerLock, writeServerLock } from '../node/server-lock.js'
import { isNetworkExposed } from '../security.js'
import { S3StorageDriver, s3StorageFromEnv } from '../storage/s3-driver.js'
import { SplitStorageDriver } from '../storage/storage-places.js'
import { PROJECT, StudioApi, type StudioApiOptions } from '../studio/api.js'
import { openStudio as openPack } from '../studio/release.js'
import { isLoopback, startStudio, type RunningStudio } from '../studio/server.js'
import { BUNBASE_VERSION, type BucketSeed } from '../types.js'
import { startAgain } from './again.js'
import { saveStoredSecrets, withStored } from '../functions/secret-store.js'
import { projectVaultKey } from './vault-key.js'
import { CONFIG_CHANGED_TEXT, configChanged, pendingMigrations, pendingMigrationsText, rememberConfig, watchForgotten } from './pending.js'
import { accessToken, databasePassword, makeAccessToken } from './access.js'
import { resolveDataDir, storagePlaces, usesS3, type CliOptions } from './options.js'
import { createOwnSecret } from './own-secret.js'
import { openNativeForReading, refuseIfUnshareableServer, runViaServer } from './running-server.js'
import { cdnFromEnv, emailTemplateFiles, jwtSigningKeys, httpSmsSender, loadWebhooks, mailSettings, parseQuotaEnv, s3SettingsFromEnv, smsSettings } from './settings.js'
import { printUpdateNotice } from './update-notice.js'

/** Where uploaded files are kept: this machine's disk, S3 storage, or some buckets in each. */
async function openStorage(opts: CliOptions, buckets: BucketSeed[] | undefined) {
  const places = storagePlaces(opts, buckets)
  await mkdir(opts.storageDir, { recursive: true })
  const localFiles = new FsStorageDriver(opts.storageDir)
  let s3Files: S3StorageDriver | undefined
  let storageName = opts.storageDir
  // `storage sync` may be what brings files back from S3 after the settings stopped using it
  if (usesS3(places) || opts.command === 'storage') {
    const s3 = s3StorageFromEnv()
    const name = `S3 bucket ${s3.bucket}${s3.prefix ? `/${s3.prefix}` : ''} at ${s3.endpoint ?? `AWS ${s3.region ?? 'us-east-1'}`}`
    s3Files = new S3StorageDriver(s3)
    if (opts.command === 'start' || opts.command === 'storage') {
      await s3Files.check().catch((e) => {
        throw new ConfigError(`cannot use the ${name}: ${(e as Error).message}`)
      })
    }
    const inPlace = (p: string) => Object.keys(places.buckets).filter((b) => places.buckets[b] === p && p !== places.default)
    const others = places.default === 's3' ? inPlace('local') : inPlace('s3')
    storageName = places.default === 's3' ? name : opts.storageDir
    if (others.length) storageName += `\n                    ${others.join(', ')}: ${places.default === 's3' ? opts.storageDir : name}`
  }
  const storageDriver = new SplitStorageDriver({ local: localFiles, s3: s3Files ?? localFiles }, places)
  return { storageDriver, localFiles, storageName }
}

/**
 * A host restores a project by leaving an export archive at .bunbase/restore.tar.gz
 * and starting the server: it is loaded before anything opens the database. A
 * failed load stops startup instead of serving a fresh database in its place,
 * and the archive stays for the next attempt.
 */
async function restoreArchive(opts: CliOptions, dataDir: string): Promise<void> {
  const restoreFile = restoreFileOf(opts.dir)
  if (!existsSync(restoreFile)) return
  console.log(`  restoring from ${restoreFile}`)
  try {
    const m = await importProject({
      dataDir,
      storageDir: opts.storageDir,
      file: restoreFile,
      force: true,
      log: (msg) => console.log(`  ${msg}`),
    })
    await rm(restoreFile, { force: true })
    console.log(`  restored (dumped ${m.createdAt} from Postgres ${m.postgres})`)
  } catch (e) {
    console.error(`\n  ✖ restore failed: ${(e as Error)?.message ?? e}\n    ${restoreFile} was kept.\n`)
    process.exit(1)
  }
}

/**
 * For `start`, pick a free port up front (skipping one already in use, e.g. a
 * bunbase already running) so the URL, keys, and siteUrl all reflect it -
 * instead of crashing later with EADDRINUSE.
 */
async function freePort(opts: CliOptions): Promise<number> {
  const free = await findAvailablePort(opts.port, opts.host)
  if (free === null) {
    console.error(
      `\n  ✖ No free port found near ${opts.port} (tried ${opts.port}–${opts.port + 19}).\n` +
        `    Stop whatever is using it, or pass --port <n>.\n`
    )
    process.exit(1)
  }
  if (free !== opts.port) {
    console.log(`  ⚠ Port ${opts.port} is in use - starting on ${free} instead (use --port to choose).`)
  }
  return free
}

/** The port other programs reach the database at, one after the API's as in Supabase. Without one all else works. */
async function freeDatabasePort(port: number): Promise<number | undefined> {
  if ((await findAvailablePort(port, '127.0.0.1', 1)) !== null) return port
  console.warn(`  ⚠ The database has no port of its own: ${port} is in use. Bunbase itself does not need it; an ORM would.`)
}

/** Set by the manager (src/manager) for the projects it runs. */
const managed = process.env.BUNBASE_PROJECT_REF ? { ref: process.env.BUNBASE_PROJECT_REF, name: process.env.BUNBASE_PROJECT_NAME ?? process.env.BUNBASE_PROJECT_REF } : undefined
/** Its code is in a folder of the user's: on this computer its Studio is as open as with `supabase start`. */
const ofFolder = process.env.BUNBASE_PROJECT_FOLDER === '1'

/** Studio beside the API; null when it could not start, which must not take the API down. */
/**
 * [api] schemas and max_rows of supabase/config.toml, applied while serving: a migration that makes a schema and
 * the line that exposes it are then enough, with no restart (on Supabase these are settings that PostgREST reloads).
 */
function watchApiSettings(dir: string, now: { schemas?: string[]; maxRows?: number }, apply: (api: { schemas?: string[]; maxRows?: number }) => void): () => void {
  const folder = join(dir, 'supabase')
  let known = JSON.stringify([now.schemas, now.maxRows])
  /** Reads config.toml and applies what changed. Throws when it cannot, leaving the settings as they were. */
  const refresh = () => {
    // a file that is gone or empty changes nothing: only a config that reads is applied
    if (!readFileSync(join(folder, 'config.toml'), 'utf8').trim()) throw new Error('the file is empty')
    const api = loadProjectConfig(dir).api
    const text = JSON.stringify([api.schemas, api.maxRows])
    if (text === known) return
    apply(api)
    known = text
    console.log(`  config.toml: the API now exposes ${(api.schemas ?? ['public']).join(', ') || 'no schema'}`)
  }
  if (!existsSync(folder)) return refresh
  let soon: ReturnType<typeof setTimeout> | undefined
  const watcher = watch(folder, (_event, file) => {
    if (file && file !== 'config.toml') return
    clearTimeout(soon)
    soon = setTimeout(() => {
      try {
        refresh()
      } catch (e) {
        console.warn(`  warning: config.toml was not read, so the API settings stay as they are: ${(e as Error).message}`)
      }
    }, 150)
  })
  watcher.unref()
  watcher.on('error', () => {})
  return refresh
}

function openStudio(backend: BunbaseBackend, opts: CliOptions, cfg: ReturnType<typeof loadProjectConfig>, at: { port: number; siteUrl: string; apiExternalUrl: string }, shared: StudioApiOptions): RunningStudio | null {
  // as in Supabase, two after the API's port
  const studioPort = (managed ? undefined : cfg.studio.port) ?? at.port + 2
  try {
    return startStudio(backend, {
      port: studioPort,
      host: opts.host,
      apiPort: at.port,
      apiUrl: at.apiExternalUrl === at.siteUrl ? undefined : at.apiExternalUrl,
      // a public address of the API or the app means there may be a proxy in front
      login:
        (managed && !ofFolder ? true : cfg.studio.login) ??
        (process.env.NODE_ENV === 'production' ||
          [at.apiExternalUrl, at.siteUrl].some((u) => {
            const host = URL.parse(u)?.hostname
            return !!host && host !== opts.host && !isLoopback(host)
          })),
      ...shared,
      log: (msg) => console.log(`  ${msg}`),
    })
  } catch (e) {
    // the manager sends the project's key to that port, so nobody else may have it: it starts the project again on others
    if (managed) throw e
    // the API must not go down with it
    if ((e as { code?: string }).code !== 'EADDRINUSE') {
      console.warn(`  ⚠ Studio is off: ${(e as Error).message}`)
      return null
    }
    console.warn(`  ⚠ Studio is off: port ${studioPort} is in use. Set another in supabase/config.toml: [studio] port = <n>`)
    return null
  }
}

/** What `--prod` asks of a project before anything is opened. */
function prepareProduction(opts: CliOptions): void {
  if (opts.memory || opts.engine === 'pgmem') throw new ConfigError('--prod needs a database that keeps its data: leave out --memory, and use the native engine (bunbase engine install native)')
  if (opts.secretFrom !== 'default') return
  // the database outlives this folder, so a secret kept only here could be lost without it
  if (opts.databaseUrl) throw new ConfigError('--prod with your own Postgres needs a secret of yours: set BUNBASE_JWT_SECRET (openssl rand -hex 32), and keep it')
  opts.jwtSecret = createOwnSecret(opts.dir, resolveDataDir(opts)!)
  opts.secretFrom = 'own'
}

/** Opens the project, does what the command asks, and for `start` serves until it is stopped. */
export async function runProject(opts: CliOptions): Promise<void> {
  if (opts.prod && opts.command === 'start') prepareProduction(opts)
  const before = opts.command === 'start' ? beginWithPushedConfig(opts.dir) : undefined
  if (before) for (let i = 0; i < 100 && existsSync(join(stateDir(opts.dir), 'pgdata', 'postmaster.pid')); i++) await Bun.sleep(100) // the last start's
  const cfg = loadProjectConfig(opts.dir)
  // the variable wins over --db-pool (already put there), which wins over config.toml
  if (cfg.dbPoolSize) process.env.BUNBASE_DB_POOL_SIZE ||= String(cfg.dbPoolSize)
  const project = await loadSupabaseProject(opts.dir, { enabled: cfg.seed.enabled, paths: cfg.seed.paths })
  const functions = await loadFunctions(opts.dir, cfg.functions)
  const deployToken = checkDeployToken(process.env.BUNBASE_DEPLOY_TOKEN)
  const readFunctionEnv = async () => withStored(opts.dir, { ...cfg.functionSecrets, ...(await loadFunctionEnv(opts.dir)) })
  let functionEnv = await readFunctionEnv()
  const webhooks = loadWebhooks(opts.dir)
  const dataDir = resolveDataDir(opts)
  // The native engine initializes its own cluster directory; only PGlite needs
  // the directory to exist up front.
  if (dataDir && opts.engine === 'wasm') await mkdir(dataDir, { recursive: true })
  const { storageDriver, localFiles, storageName } = await openStorage(opts, cfg.storage.buckets)

  // --database-url takes over engine selection: createBackend builds the
  // external-Postgres engine from the URL.
  // `start` has to own its postmaster; migrate/status only read, so they attach to
  // one already running rather than failing on the data-directory lock.
  const readOnlyCommand = opts.command === 'migrate' || opts.command === 'status'

  if (opts.command === 'start' && opts.engine === 'native' && !opts.databaseUrl) await restoreArchive(opts, dataDir!)
  // before the engine makes the data directory: only a project that has none yet gets a key of its own
  const vaultKey = projectVaultKey(opts.dir, dataDir, process.env, opts.command === 'start')

  if (readOnlyCommand) {
    if (await runViaServer(opts)) return
    refuseIfUnshareableServer(opts, opts.command)
  }
  const port = opts.command === 'start' ? await freePort(opts) : opts.port
  const databasePort = opts.command === 'start' && opts.engine === 'native' && !opts.databaseUrl ? await freeDatabasePort((managed ? undefined : cfg.dbPort) ?? port + 1) : undefined

  const engine = opts.databaseUrl
    ? undefined
    : opts.engine === 'native'
      ? readOnlyCommand
        ? await openNativeForReading(dataDir!, (msg) => console.log(`  ${msg}`))
        : await createNativeEngine({
            dataDir: dataDir!,
            log: (msg) => console.log(`  ${msg}`),
            tcp: databasePort ? { port: databasePort, password: databasePassword(opts.dir) } : undefined,
          })
      : opts.engine === 'pgmem'
        ? await createPgmemEngine()
        : undefined
  if (opts.databaseUrl) {
    console.log('  ⚠ using an external Postgres (--database-url): treated as shared — bootstrap runs idempotently.')
  }
  if (opts.engine === 'pgmem') {
    console.log('  ⚠ pg-mem engine: in-memory subset - no RLS, cron, or pgmq (realtime is unfiltered) - local dev / preview only')
  }

  const { mailer, sendEmailHook, mailDescription } = mailSettings(cfg)
  // bound to this computer, but with a public name on a proxy: no less in the open than a server that is bound to the network
  const reachedAs = process.env.BUNBASE_BEHIND_PROXY === '1' ? '0.0.0.0' : opts.host
  const { smsTwilio, smsApiUrl, smsTestOtp, smsDescription } = smsSettings(cfg, reachedAs)
  const emailTemplates = emailTemplateFiles(cfg, opts.dir)

  const siteUrl = process.env.BUNBASE_SITE_URL || cfg.auth.siteUrl || (managed && process.env.BUNBASE_API_EXTERNAL_URL) || `http://${opts.host}:${port}`

  // Where this server itself answers. Emailed links are built on it, so it has
  // to be reachable from a mail client - while siteUrl above is the app, which
  // is somewhere else entirely once a platform is hosting both. GOTRUE_ and
  // bare API_EXTERNAL_URL are accepted too, so a GoTrue .env works unchanged.
  // Defaults to siteUrl: a deployment that has not separated them keeps the
  // behaviour it has today.
  const apiExternalUrl =
    process.env.BUNBASE_API_EXTERNAL_URL ||
    process.env.GOTRUE_API_EXTERNAL_URL ||
    process.env.API_EXTERNAL_URL ||
    cfg.auth.apiExternalUrl ||
    siteUrl

  // Allowed redirect targets for emailed links, merged from two sources: the
  // project's own `additional_redirect_urls`, and BUNBASE_URI_ALLOW_LIST, which
  // a platform sets to the origins it already knows this project is served on.
  // Both are needed: the allowlist is enforced once bound to a network-exposed
  // host, and a project deployed behind a platform cannot be expected to list
  // hostnames the platform minted for it.
  const uriAllowList = [
    ...(process.env.BUNBASE_URI_ALLOW_LIST ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    ...(cfg.auth.uriAllowList ?? []),
  ]

  // Project-wide storage quota: BUNBASE_STORAGE_QUOTA_BYTES (a platform sets
  // it per project) wins over config.toml storage.quota. Either is only the
  // initial value: a quota set through PUT /admin/v1/storage is persisted and
  // wins over both.
  const storageQuotaBytes = parseQuotaEnv(process.env.BUNBASE_STORAGE_QUOTA_BYTES) ?? cfg.storage.quota

  const studioOptions: StudioApiOptions = {
    dir: opts.dir,
    dbSchemas: cfg.api.schemas,
    maxRows: cfg.api.maxRows,
    databaseUrl: opts.databaseUrl,
    databasePort,
    project: managed,
    secrets: {
      list: () => functionEnv,
      // saved for good, then read again with the files' (so a restart finds it), and the functions that run start over with it
      save: applySecretChange,
    },
    connect: () => ({ token: makeAccessToken(opts.dir), database: databasePort ? { port: databasePort, password: databasePassword(opts.dir) } : undefined }),
  }
  // these exist once the project serves
  let served: BunbaseBackend | undefined
  let studio: RunningStudio | null = null
  let ownApi: StudioApi | undefined
  let reload: (() => Promise<void>) | undefined
  /** reads config.toml and applies the exposed schemas and row cap now; there once the project serves */
  let applyApi: (() => void) | undefined
  const { ref } = managed ?? PROJECT
  const readSecrets = async () => {
    const old = functionEnv
    functionEnv = await readFunctionEnv()
    served?.functions.setSecrets(functionEnv, old)
  }
  /** Saves a change to the secrets for good, reads them all again, and starts the functions that run over with them. */
  async function applySecretChange(change: { set?: Record<string, string>; remove?: string[] }): Promise<void> {
    // the names Bunbase sets itself, and those that steer how functions run, are not for this (whichever path asks)
    for (const name of [...Object.keys(change.set ?? {}), ...(change.remove ?? [])]) if (!isOwnVariable(name)) throw new ConfigError(`${name} is not a name for a secret: Bunbase sets it itself, or it changes how functions run`)
    saveStoredSecrets(opts.dir, change)
    await readSecrets()
    // a name that was deleted is gone from what the functions see, whatever it was before
    served?.functions.forget((change.remove ?? []).filter((name) => !(name in functionEnv)))
    await functions.reload()
  }
  const api = () => studio?.api ?? (ownApi ??= new StudioApi(served!, studioOptions))
  const settings = (db: BunbaseBackend['db']) => ({ dir: opts.dir, ref, cfg, db, authDefaults: { ...cfg.auth.settings, smsTwilio, smsTestOtp } })

  const backend = await createBackend({
    engine,
    databaseUrl: opts.databaseUrl,
    dataDir: opts.engine === 'native' ? undefined : dataDir,
    jwtSecret: opts.jwtSecret,
    vaultKey,
    stableApiKeys: opts.secretFrom === 'own',
    mailer,
    emailTemplates,
    sendEmailHook,
    sendSmsHook: cfg.auth.sendSmsHook?.uri && cfg.auth.sendSmsHook.enabled !== false ? { uri: cfg.auth.sendSmsHook.uri, ...(cfg.auth.sendSmsHook.secret ? { secret: cfg.auth.sendSmsHook.secret } : {}) } : undefined,
    customAccessTokenHook:
      cfg.auth.customAccessTokenHook?.uri && cfg.auth.customAccessTokenHook.enabled !== false
        ? { uri: cfg.auth.customAccessTokenHook.uri, ...(cfg.auth.customAccessTokenHook.secret ? { secret: cfg.auth.customAccessTokenHook.secret } : {}) }
        : undefined,
    authHooks: cfg.auth.hooks,
    captcha: cfg.auth.captcha,
    requiredPasswordCharacters: cfg.auth.passwordRequirements,
    emailNotifications: cfg.auth.emailNotifications,
    saml: cfg.auth.saml,
    web3: cfg.auth.web3,
    mfa: cfg.auth.mfa,
    passkeys: cfg.auth.passkeys,
    webauthn: cfg.auth.webauthn,
    jwtSigningKeys: await jwtSigningKeys(opts.dir, cfg.auth.signingKeysPath),
    // The public URL emailed links and redirects are built on. BUNBASE_SITE_URL
    // wins (a platform injects the workload's public route - the bound address
    // inside a container is meaningless to a user's mail client), then
    // config.toml's site_url, then the bound address for plain local dev.
    siteUrl,
    apiExternalUrl,
    host: reachedAs,
    jwtExpiry: cfg.auth.jwtExpiry,
    uriAllowList,
    authEnabled: cfg.auth.enabled,
    authSettings: { ...cfg.auth.settings, smsTwilio, smsTestOtp },
    smsApiUrl,
    smsProvider: cfg.auth.smsProvider,
    smsSender: httpSmsSender(cfg),
    smsTemplate: cfg.auth.smsTemplate,
    authRateLimits: cfg.auth.rateLimits,
    sessionTimeboxSeconds: cfg.auth.sessionTimeboxSeconds,
    sessionInactivitySeconds: cfg.auth.sessionInactivitySeconds,
    refreshTokenReuseSeconds: cfg.auth.refreshTokenReuseSeconds,
    refreshTokenRotation: cfg.auth.refreshTokenRotation,
    oauthProviders: cfg.auth.oauthProviders,
    idTokenClients: cfg.auth.idTokenClients,
    skipNonceCheck: cfg.auth.skipNonceCheck,
    emailOptional: cfg.auth.emailOptional,
    allowUnverifiedEmailSignIns: cfg.auth.allowUnverifiedEmailSignIns,
    oauthServer: cfg.auth.oauthServer,
    iosBundleId: cfg.auth.iosBundleId,
    allowedIdTokenIssuers: cfg.auth.allowedIdTokenIssuers,
    customOAuth: { enabled: process.env.GOTRUE_CUSTOM_OAUTH_ENABLED !== 'false', maxProviders: Number(process.env.GOTRUE_CUSTOM_OAUTH_MAX_PROVIDERS) || 0 },
    dbSchemas: cfg.api.schemas,
    maxRows: cfg.api.maxRows,
    autoExposeNewTables: cfg.api.autoExposeNewTables,
    allowTxOverride: cfg.api.allowTxOverride,
    realtime: cfg.realtime,
    // 50 MiB unless the file says otherwise, as in the config.toml `supabase init` writes; "0" lifts it (ours)
    storageFileSizeLimit: cfg.storage.fileSizeLimit === undefined ? 50 * 1024 * 1024 : cfg.storage.fileSizeLimit || undefined,
    storageQuotaBytes,
    cdn: cdnFromEnv(),
    buckets: cfg.storage.buckets,
    vectorBuckets: cfg.storage.vector,
    // `status` only looks: what it finds not run is said, not run
    migrations: opts.command === 'status' ? [] : project.migrations,
    seedSql: opts.command === 'status' ? undefined : project.seedSql,
    functions,
    deployFunctions: deployReceiver(functions, deployToken, () => accessToken(opts.dir)),
    remoteAccess: remoteAccess({
      token: () => accessToken(opts.dir),
      project: managed ?? { ref: PROJECT.ref, name: PROJECT.name },
      backend: () => served,
      sql: (query) => api().sql(query),
      functions,
      secrets: () => functionEnv,
      readSecrets: async () => {
        await readSecrets()
        await functions.reload() // the processes that run have the old ones
      },
      applySecrets: applySecretChange,
      dump: opts.engine === 'native' && !opts.databaseUrl ? (what, schemas) => dumpSql(dataDir!, what, schemas) : undefined,
      config: (db) => describeConfig(settings(db)),
      templates: async (db) => templatesOf(opts.dir, await settingsNow(settings(db))),
      push: async (db, push) => {
        if (!reload) throw new ConfigError('The project is starting. Try again in a moment.')
        const again = reload
        if (push.apply) reload = undefined // one at a time
        let result
        try {
          result = await takeConfig(opts.dir, ref, await settingsNow(settings(db)), db, push)
        } finally {
          reload = again
        }
        if (push.apply && result.changes.length) {
          // the exposed schemas and the row cap are read again while serving (watchApiSettings), as Supabase applies them: no restart
          let live = result.changes.every((c) => c.name === 'api.schemas' || c.name === 'api.max_rows') && !!applyApi
          if (live) {
            try {
              applyApi!()
              keepPushedConfig(opts.dir)
            } catch {
              live = false // it could not be applied here: start again, which reads the file
            }
          }
          if (!live) {
            reload = undefined
            setTimeout(again, 200) // once this is answered
          }
        }
        return result
      },
      mcp: (req, url) => api().handle(req, new URL(`/api/mcp${url.search}`, url), apiExternalUrl),
    }),
    functionEnv,
    persistFunctionSecrets: applySecretChange,
    webhooks,
    storageDriver,
    s3: s3SettingsFromEnv(cfg.storage.s3ProtocolEnabled),
    log: (msg) => console.log(`  ${msg}`),
  })

  if (before) {
    // the settings from before are in the file again, and here in the database; nobody is served until both are read
    await restoreDatabase(backend.db, before)
    keepPushedConfig(opts.dir)
    await backend.close()
    startAgain({}, ['--port', String(port)])
  }

  if (opts.command === 'migrate') {
    const applied = await backend.db.listAppliedMigrations()
    console.log(`${applied.length} migration(s) applied.`)
    const failed = backend.db.migrationFailure
    if (failed) {
      // `start` keeps serving past a failed migration; an explicit migrate must
      // still fail loudly so scripts and CI see it.
      console.error(`migration failed: ${failed.name}: ${failed.error}`)
      await backend.close()
      process.exit(1)
    }
    await backend.close()
    return
  }

  if (opts.command === 'status') {
    const live = readServerLock(opts.dir)
    console.log(live ? `server: running on http://${live.host === '0.0.0.0' ? '127.0.0.1' : live.host}:${live.port} (pid ${live.pid})` : 'server: not running')
    const applied = await backend.db.listAppliedMigrations()
    if (applied.length === 0) console.log('no migrations applied')
    for (const m of applied) console.log(`${m.version}  ${m.name ?? ''}`)
    const failed = backend.db.migrationFailure
    if (failed) console.log(`FAILED  ${failed.name}: ${failed.error}`)
    const waiting = await pendingMigrations(opts.dir, applied)
    if (waiting.length > 0) console.log(`  ⚠ ${pendingMigrationsText(waiting)}`)
    if (live && configChanged(opts.dir)) console.log(`  ⚠ ${CONFIG_CHANGED_TEXT}`)
    await backend.close()
    return
  }

  if (opts.command === 'storage') {
    await storageDriver.sync(backend.db, (m) => console.log(`  ${m}`))
    console.log('  every bucket is where the settings say')
    await backend.close()
    return
  }

  await storageDriver.check(backend.db).catch(async (e) => {
    await backend.close()
    throw e
  })
  const server = await serve(backend, { port, host: opts.host })
  functions.watch(readSecrets)
  rememberConfig(opts.dir)
  watchForgotten(opts.dir, () => backend.db.listAppliedMigrations(), (text) => console.warn(`  ${text}`))
  applyApi = watchApiSettings(opts.dir, cfg.api, (api) => {
    backend.rest.setApi(api)
    studioOptions.dbSchemas = api.schemas
    studioOptions.maxRows = api.maxRows
  })
  if (backend.inbox && (cfg.studio.enabled || managed)) backend.inbox.look = () => openPack((m) => console.log(`  ${m}`))
  studio = cfg.studio.enabled || managed ? openStudio(backend, opts, cfg, { port, siteUrl, apiExternalUrl }, studioOptions) : null
  served = backend
  // the port and the database are ours, so no other server is receiving into this folder
  await localFiles.clearStaging((key) => backend.keepsPiece(key))
  console.log(`
  bunbase running

           API URL: ${server.url}
            Studio: ${studio ? `${studio.url}${isNetworkExposed(opts.host) ? '  (password: the service_role key)' : ''}` : 'off'}
             Email: ${sendEmailHook || mailer ? mailDescription : isNetworkExposed(reachedAs) ? 'NOT CONFIGURED - no auth email is sent, and /inbox is off on a network-exposed host' : `dev inbox at ${server.url}/inbox (not delivered)`}
          Database: ${databasePort ? `postgresql://postgres@127.0.0.1:${databasePort}/postgres  (password: in ${join(stateDir(opts.dir), 'db-password')})` : opts.databaseUrl ? 'your own' : 'no port of its own'}
    Mail templates: ${Object.keys(emailTemplates).length ? Object.keys(emailTemplates).join(', ') : 'built-in defaults'}
               SMS: ${smsDescription}
          Site URL: ${siteUrl}${apiExternalUrl === siteUrl ? '' : `\n      API external: ${apiExternalUrl}`}
    Redirects to: ${uriAllowList.length ? uriAllowList.join(', ') : 'the site URL origin only'}
            Engine: ${opts.engine === 'native' ? `native postgres (${dataDir})` : opts.engine === 'pgmem' ? 'pg-mem (in-memory, lite)' : `PGlite (${opts.memory ? 'in-memory' : dataDir})`}
           Storage: ${storageName}
        Migrations: ${project.migrations.length} file(s)
         Functions: ${functions.size > 0 ? [...functions.keys()].join(', ') : 'none'}
    OAuth providers: ${Object.keys(cfg.auth.oauthProviders).length ? Object.keys(cfg.auth.oauthProviders).join(', ') : 'none'}
          Webhooks: ${webhooks.length ? webhooks.map((w) => w.table).join(', ') : 'none'}

   publishable key: ${backend.publishableKey}
        secret key: ${backend.secretKey}
          anon key: ${backend.anonKey}
  service_role key: ${backend.serviceRoleKey}
${
    backend.s3
      ? `
       S3 endpoint: ${server.url}/storage/v1/s3  (path-style)
     S3 access key: ${backend.s3.accessKeyId}
     S3 secret key: ${backend.s3.secretAccessKey}
         S3 region: ${backend.s3.region}
`
      : `
       S3 endpoint: off ([storage.s3_protocol] enabled = false or BUNBASE_S3_ENABLED=false)
`
  }
  ${
    opts.secretFrom === 'own'
      ? 'Same keys every start. Keep the service_role key, which can do everything, on your own servers:'
      : process.env.NODE_ENV === 'production'
      ? 'Keys are unique per start (NODE_ENV=production). For your env:'
      : 'Same keys every start - safe to commit. Drop into .env.local:'
  }
    SUPABASE_URL=${server.url}
    SUPABASE_ANON_KEY=${backend.anonKey}
    SUPABASE_SERVICE_ROLE_KEY=${backend.serviceRoleKey}

  Use with supabase-js:
    const supabase = createClient('${server.url}', '<anon key>')
`)

  // Lets the other commands see that this project is being served, on engines that
  // advertise nothing themselves (wasm, pgmem). The native engine is discoverable
  // through postgres's own postmaster.pid, but writing it for every engine keeps
  // one answer to "is a server up?".
  writeServerLock(opts.dir, { engine: opts.engine, host: opts.host, port, canReset: !opts.databaseUrl })

  // Fired after the server is already serving and deliberately not awaited, so a
  // slow or unreachable registry delays nothing.
  void printUpdateNotice(BUNBASE_VERSION)

  let closing: Promise<void> | undefined
  const close = () =>
    (closing ??= (async () => {
      removeServerLock(opts.dir)
      await studio?.close().catch(() => {})
      await server.close().catch(() => {})
      await backend.close().catch(() => {})
    })())
  let stopped = false
  const shutdown = async () => {
    stopped = true
    console.log('\nshutting down…')
    await close()
    process.exit(0)
  }
  reload = async () => {
    console.log('\nstarting again with new settings…')
    await close()
    if (!stopped) startAgain({}, ['--port', String(port)])
  }
  // `bunbase db reset` while this serves: wipe what it keeps and start again in place, so nothing has to be stopped by hand
  process.on('SIGUSR2', async () => {
    if (opts.databaseUrl) return // somebody else's database is not ours to wipe
    console.log('\nreset asked for: wiping the database and storage…')
    stopped = true
    await close()
    if (dataDir && !opts.memory) await rm(dataDir, { recursive: true, force: true })
    await rm(opts.storageDir, { recursive: true, force: true })
    startAgain({}, ['--port', String(port)])
  })
  // it serves, so the settings that were pushed last are fine
  keepPushedConfig(opts.dir)
  // A hard exit (uncaught crash) would otherwise leave the marker behind; readers
  // check the pid so it is not fatal, but clearing it keeps things tidy.
  process.once('exit', () => removeServerLock(opts.dir))
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
