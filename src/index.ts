/**
 * bunbase - a Docker-free Supabase backend for Bun that speaks the same wire
 * protocols as hosted Supabase, so the official supabase-js SDK works unchanged.
 *
 * The core is a fetch handler (Request → Response): serve it over HTTP, or call
 * it in-process by passing it as supabase-js's `global.fetch`.
 */
import { AdminApi } from './admin/api.js'
import { mailDelivery, smsDelivery } from './auth/delivery.js'
import { AuthHandler } from './auth/handler.js'
import { InboxMailer } from './auth/inbox.js'
import { loadAuthSettings, resolveAuthDefaults, withProjectDefaults } from './auth/settings.js'
import { LogBuffer } from './log-buffer.js'
import { createGateway } from './gateway.js'
import { FunctionsHandler, type EdgeFunction } from './functions/handler.js'
import { Database } from './db/database.js'
import { deriveApiKeys, deriveOpaqueKeys, useSigningKeys, verifyJwt } from './jwt.js'
import { RealtimeEngine } from './realtime/engine.js'
import { RestHandler } from './rest/handler.js'
import { Cdn } from './storage/cdn.js'
import { MemoryStorageDriver } from './storage/driver.js'
import { StorageHandler } from './storage/handler.js'
import { VectorBuckets } from './storage/vectors.js'
import { S3Handler } from './storage/s3/handler.js'
import { deriveS3Credentials, SUPABASE_LOCAL_S3_SECRET_ACCESS_KEY, type S3Credentials } from './storage/s3/credentials.js'
import { WebhooksService, type WebhookDelivery } from './webhooks/service.js'
import { CronService } from './cron/service.js'
import { NetService, type NetDelivery } from './net/service.js'
import { RetentionService } from './retention/service.js'
import { publicKeys, signingKeys } from './auth/signing.js'
import { projectSigningKeys } from './auth/project-keys.js'
import {
  DEFAULT_JWT_SECRET,
  type BackendConfig,
  type MigrationFile,
} from './types.js'
import { assertSecretsSafe, isNetworkExposed } from './security.js'

export * from './types.js'
export { Database } from './db/database.js'
export { createPgmemEngine } from './db/pgmem-engine.js'
export { createPgliteEngine } from './db/pglite-engine.js'
export { MemoryStorageDriver } from './storage/driver.js'
export {
  deriveS3Credentials,
  SUPABASE_LOCAL_S3_ACCESS_KEY_ID,
  SUPABASE_LOCAL_S3_SECRET_ACCESS_KEY,
  DEFAULT_S3_REGION,
  type S3Credentials,
} from './storage/s3/credentials.js'
export { InboxMailer, type InboxEntry } from './auth/inbox.js'
export { ResendMailer, type ResendMailerOptions } from './auth/resend.js'
export { TwilioSmsSender, normalizePhone, normalizeTestOtp, parseTestOtpEnv, renderSmsTemplate, DEFAULT_SMS_TEMPLATE, DEFAULT_TWILIO_API_URL, type TwilioConfig } from './auth/sms.js'
export { type SendEmailHookConfig, type SendEmailHookPayload, type EmailData, type EmailActionType } from './auth/send-email-hook.js'
export { htmlToText, type EmailTemplate, type EmailTemplates, type EmailTemplateName } from './auth/templates.js'
export { LogBuffer, type LogEntry, type LogLevel } from './log-buffer.js'
export { RealtimeEngine, type RealtimeSocketLike } from './realtime/engine.js'
export { signJwt, verifyJwt, decodeJwt, deriveApiKeys, deriveOpaqueKeys } from './jwt.js'
export { generateSigningKey } from './auth/signing.js'
export { FunctionsHandler, type EdgeFunction, type FunctionContext } from './functions/handler.js'
export { generateTypes } from './gen-types.js'
export { WebhooksService, type WebhookConfig, type WebhookDelivery } from './webhooks/service.js'
export { CronService, cronMatches } from './cron/service.js'
export { NetService, type NetDelivery } from './net/service.js'
export { RetentionService, type RetentionConfig } from './retention/service.js'
export { snapshotSchema, diffSchemas, type SchemaSnapshot } from './db/schema-diff.js'
export { inspectDb, type TableInfo } from './db/inspect.js'

/** Supabase's own (docker/volumes/db/privileges.sql): what migrations create from now on is not in the API until they grant it. */
export const HIDE_NEW_TABLES_SQL = `
  alter default privileges in schema public revoke select, insert, update, delete on tables from anon, authenticated, service_role;
  alter default privileges in schema public revoke usage, select, update on sequences from anon, authenticated, service_role;
  alter default privileges in schema public revoke execute on functions from anon, authenticated, service_role;`

/**
 * A running bunbase backend. The one field a consumer always needs is
 * {@link BunbaseBackend.fetch}; the rest expose the underlying services for
 * advanced/embedded use (in-process realtime, manual migrations, log access).
 * Returned by {@link createBackend}.
 */
export interface BunbaseBackend {
  /** The whole backend as a fetch handler. Pass to supabase-js as global.fetch for in-process use. */
  fetch: (req: Request, url?: URL) => Promise<Response>
  /** The database engine wrapper - run raw SQL, inspect schema, apply migrations. */
  db: Database
  /** The Data API: its exposed schemas can change while serving. */
  rest: RestHandler
  /** Realtime (Postgres CDC → WebSocket) engine backing supabase.channel(). */
  realtime: RealtimeEngine
  /** Edge-function registry/dispatcher backing supabase.functions.invoke(). */
  functions: FunctionsHandler
  /** Database-webhook service (HTTP requests fired on row changes). */
  webhooks: WebhooksService
  /** pg_cron emulation scheduler. */
  cron: CronService
  /** pg_net emulation sender (net.http_* queue drain). */
  net: NetService
  /** Background sweeper that purges expired tokens and aged-out audit rows. */
  retention: RetentionService
  /** JWT for the anon role - use as supabase-js's supabaseKey. */
  anonKey: string
  /** JWT for the service_role - bypasses RLS. */
  serviceRoleKey: string
  /** `sb_publishable_…`: stands for the anon key wherever an API key is asked for. */
  publishableKey: string
  /** `sb_secret_…`: stands for the service_role key. */
  secretKey: string
  /** Whether bytes in the storage driver's staging folder belong to an upload that can still go on. */
  keepsPiece: (key: string) => boolean
  /** Secret used to sign/verify every JWT (the resolved value, incl. the default). */
  jwtSecret: string
  /** Recent server logs (also surfaced in the Studio Logs pane). */
  logs: LogBuffer
  /**
   * The S3-compatible endpoint's credentials and region (served at
   * /storage/v1/s3), or null when it is turned off.
   */
  s3: S3Credentials | null
  /** Captured dev email inbox (mounted at /inbox), or null if a custom mailer was provided. */
  inbox: InboxMailer | null
  /** Apply additional migrations at runtime. */
  migrate: (migrations: MigrationFile[], seedSql?: string) => Promise<string[]>
  /** Tear down every background service and close the database. Idempotent-safe to await once. */
  close: () => Promise<void>
}

/**
 * Build a running bunbase backend from {@link BackendConfig}. Wires the
 * database, auth, storage, realtime, edge functions, and the background
 * services (webhooks/cron/net/retention), mints the anon/service_role keys, and
 * returns a {@link BunbaseBackend} whose `fetch` handles every Supabase wire
 * route.
 *
 * All config is optional: with an empty config it boots an in-memory PGlite
 * backend on the Supabase local-dev defaults. If any startup step throws (e.g. a
 * failing migration), every handle opened so far is torn down before the error
 * propagates, so a failed construction never leaks the engine or a timer.
 *
 * @throws Error from {@link assertSecretsSafe} when bound to a network-exposed
 *   host with a weak/default JWT secret or a derived vault key.
 */
export async function createBackend(config: BackendConfig = {}): Promise<BunbaseBackend> {
  const jwtSecret = config.jwtSecret ?? DEFAULT_JWT_SECRET
  const siteUrl = config.siteUrl ?? 'http://localhost:54321'
  // Where this backend answers, as opposed to where the app lives. Same value
  // unless a deployment separates them.
  const apiExternalUrl = config.apiExternalUrl ?? siteUrl
  const jwtExpiry = config.jwtExpiry ?? 3600

  // capture server logs for the Studio "Logs" pane, still forwarding to the
  // configured logger (or console)
  const logs = new LogBuffer()
  const baseLog = config.log ?? ((m: string) => console.log(m))
  const log = (m: string) => {
    logs.push(m)
    baseLog(m)
  }

  // Vault encryption key: use the configured value, else derive one from the
  // JWT secret so vault secrets are encrypted at rest out of the box (better
  // than the old plaintext store). Set a dedicated vaultKey in production.
  const vaultKeyDerived = config.vaultKey === undefined
  const vaultKey = config.vaultKey ?? `bunbase-vault:${jwtSecret}`

  // Weak/default secrets are fine on loopback; refuse to start with them when
  // the server is bound to a network-exposed host.
  assertSecretsSafe({ host: config.host, jwtSecret, vaultKeyDerived, warn: log })

  let engine = config.engine
  if (!engine && config.databaseUrl) {
    const { createDatabaseUrlEngine } = await import('./node/native/database-url.js')
    engine = await createDatabaseUrlEngine({ databaseUrl: config.databaseUrl, log })
  }

  const db = await Database.create(engine ?? config.dataDir, { vaultKey })

  // Anything created after the engine (a running native Postgres child, the
  // realtime LISTEN, background timers) must be torn down if a later step throws
  // - e.g. a failing migration - so a construction error never leaks a handle.
  const cleanup: Array<() => void | Promise<void>> = []
  const failStartup = async (e: unknown): Promise<never> => {
    for (const fn of cleanup.reverse()) await Promise.resolve(fn()).catch(() => {})
    await db.close().catch(() => {})
    throw e
  }

  let ownKeys: import('jose').JWK[] | undefined
  try {
    ownKeys = config.jwtSigningKeys === 'auto' ? await projectSigningKeys(db, jwtSecret) : config.jwtSigningKeys
    if (config.autoExposeNewTables === false) await db.engine.exec(HIDE_NEW_TABLES_SQL)
    if (config.migrations?.length || config.seedSql) {
      // stopOnFailure: a migration that fails on live data is reported and
      // skipped instead of aborting startup (see Database.runMigrations).
      const applied = await db.runMigrations(config.migrations ?? [], config.seedSql, { stopOnFailure: true })
      if (applied.length > 0) log(`applied migrations: ${applied.join(', ')}`)
      const failed = db.migrationFailure
      if (failed) {
        log(
          `migration failed: ${failed.name}: ${failed.error}${failed.code ? ` (SQLSTATE ${failed.code})` : ''}\n` +
            `  rolled back and not recorded; serving the migrations before it` +
            (failed.skipped.length ? `, ${failed.skipped.length} later migration(s) wait: ${failed.skipped.join(', ')}` : '')
        )
      }
    }
  } catch (e) {
    await failStartup(e)
  }

  // Dev keys are deterministic (Supabase-demo claims, fixed expiry): the same
  // secret always yields the same keys, so with the default secret they are
  // byte-identical to Supabase's well-known local demo keys and a .env.local
  // can be committed and shared. Under NODE_ENV=production every start signs
  // fresh, unique keys instead.
  const isProduction =
    process.env.NODE_ENV === 'production' && !config.stableApiKeys
  await useSigningKeys(jwtSecret, ownKeys)
  const { anonKey, serviceRoleKey } = await deriveApiKeys(jwtSecret, isProduction ? 'unique' : 'deterministic')
  const { publishableKey, secretKey } = deriveOpaqueKeys(jwtSecret)
  const opaqueKeys = new Map([[publishableKey, anonKey], [secretKey, serviceRoleKey]])

  const rest = new RestHandler(db, { exposedSchemas: config.dbSchemas, maxRows: config.maxRows, allowTxOverride: config.allowTxOverride })
  const { inbox, mailer } = mailDelivery(config, log)
  // one shared runtime-settings object: config.toml [auth] provides the
  // committed defaults, the persisted auth.config row layers live studio edits
  // on top, and the auth handler reads the merged object per request
  const authDefaults = await withProjectDefaults(db, config.authSettings)
  const authSettings = await loadAuthSettings(db, authDefaults)
  const authSettingsBaseline = resolveAuthDefaults(authDefaults)

  const { smsSender, smsProviderName } = smsDelivery(config, authSettings, inbox, log)
  const storageDriver = config.storageDriver ?? new MemoryStorageDriver()
  const storage = new StorageHandler(db, storageDriver, {
    jwtSecret,
    defaultFileSizeLimit: config.storageFileSizeLimit,
    quotaBytes: config.storageQuotaBytes ?? null,
    log,
  })
  if (config.buckets?.length) await storage.ensureBuckets(config.buckets)
  await storage.loadQuota()
  if (config.cdn) {
    storage.cdn = new Cdn(config.cdn, db, () => storage.rows.settled(), log)
    await storage.cdn.start().catch(failStartup)
  } else if (config.cdn === false) await Cdn.remove(db).catch(() => {}) // (a database that is not ours to change has nothing of ours either)
  storage.startLifecycle()

  // S3-compatible endpoint on the same buckets and objects. Its keys act with
  // service_role rights, so a deployed server must never use the public ones.
  const s3Settings = config.s3 === false ? { enabled: false } : (config.s3 ?? {})
  const s3Enabled = s3Settings.enabled !== false
  const s3Credentials = await deriveS3Credentials(jwtSecret, s3Settings)
  if (s3Enabled && isNetworkExposed(config.host) && s3Credentials.secretAccessKey === SUPABASE_LOCAL_S3_SECRET_ACCESS_KEY) {
    await failStartup(
      new Error(
        `Refusing to start: the S3 secret access key is the public Supabase local-dev default while bound to a ` +
          `network-exposed host (${config.host}). Anyone reaching this port could read and write every bucket. ` +
          `Set BUNBASE_S3_SECRET_ACCESS_KEY (or leave it unset to derive one from the JWT secret).`
      )
    )
  }
  const s3 = new S3Handler(db, storageDriver, storage, {
    credentials: s3Credentials,
    enabled: s3Enabled,
    jwtSecret,
    anonKey,
    log,
  })
  const vectors =
    config.vectorBuckets === false
      ? null
      : new VectorBuckets(db, { ...config.vectorBuckets, jwtSecret, anonKey, s3: s3Enabled ? s3Credentials : null, log })
  if (!db.engine.minimalBootstrap) await vectors?.ensureBuckets()
  await storage.loadUploads()
  await s3.loadUploads()
  const auth = new AuthHandler(db, {
    jwtSecret,
    siteUrl,
    apiExternalUrl,
    jwtExpiry,
    webauthn: config.webauthn,
    passkeys: config.passkeys,
    mfa: config.mfa,
    sessionTimeboxSeconds: config.sessionTimeboxSeconds,
    sessionInactivitySeconds: config.sessionInactivitySeconds,
    refreshTokenReuseSeconds: config.refreshTokenReuseSeconds,
    refreshTokenRotation: config.refreshTokenRotation,
    mailer,
    smsSender,
    smsTemplate: config.smsTemplate,
    smsProviderName,
    emailTemplates: config.emailTemplates,
    sendEmailHook: config.sendEmailHook,
    sendSmsHook: config.sendSmsHook,
    vaultKey: config.vaultKey,
    customAccessTokenHook: config.customAccessTokenHook,
    web3: config.web3,
    hookFetch: config.hookFetch,
    hooks: config.authHooks,
    oauthProviders: config.oauthProviders,
    saml: config.saml,
    idTokenClients: config.idTokenClients,
    skipNonceCheck: config.skipNonceCheck,
    emailOptional: config.emailOptional,
    allowUnverifiedEmailSignIns: config.allowUnverifiedEmailSignIns,
    oauthServer: config.oauthServer,
    iosBundleId: config.iosBundleId,
    allowedIdTokenIssuers: config.allowedIdTokenIssuers,
    customOAuth: config.customOAuth,
    oauthFetch: config.oauthFetch,
    uriAllowList: config.uriAllowList,
    enforceRedirectAllowList: isNetworkExposed(config.host),
    settings: authSettings,
    rateLimits: config.authRateLimits,
    signingKeys: signingKeys(jwtSecret),
    captcha: config.captcha,
    requiredPasswordCharacters: config.requiredPasswordCharacters,
    notifications: config.emailNotifications,
  })

  const realtime = new RealtimeEngine(db, jwtSecret, config.realtime, opaqueKeys)
  const webhooks = new WebhooksService(
    db,
    config.webhookFetch,
    (d: WebhookDelivery) =>
      log(`[webhook] ${d.event.type} ${d.event.schema}.${d.event.table} -> ${d.webhook.url} ${d.ok ? d.status : 'FAILED ' + (d.error ?? '')}`),
    isNetworkExposed(config.host)
  )
  const cron = new CronService(db)
  const retention = new RetentionService(db, config.retention)
  const net = new NetService(db, config.netFetch, undefined, (d: NetDelivery) =>
    log(`[net] ${d.method} ${d.url} -> ${d.timedOut ? 'TIMEOUT' : d.error ? 'FAILED ' + d.error : d.status}`)
  )

  try {
    await realtime.start()
    cleanup.push(() => realtime.stop())
    if (config.webhooks?.length) await webhooks.start(config.webhooks)
    cleanup.push(() => webhooks.stopService())
    cron.start()
    cleanup.push(() => cron.stop())
    retention.start()
    cleanup.push(() => retention.stop())
    net.start()
    cleanup.push(() => net.stop())
  } catch (e) {
    await failStartup(e)
  }

  const fnMap =
    config.functions instanceof Map
      ? config.functions
      : new Map(Object.entries(config.functions ?? {}))
  // SUPABASE_URL is the API's own URL, as on Supabase, never the app's site URL: functions call
  // createClient(process.env.SUPABASE_URL, …) to reach the database. On orchd the site URL is the
  // app's web host, so every such call hit the app instead (Jejak Bolaku, 2026-11-11: sign-up got
  // "Not found: /rest/v1/app_users"). apiExternalUrl falls back to siteUrl when they aren't separated.
  const fnEnv = {
    SUPABASE_URL: apiExternalUrl,
    SUPABASE_ANON_KEY: anonKey,
    SUPABASE_SERVICE_ROLE_KEY: serviceRoleKey,
    SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ default: publishableKey }),
    SUPABASE_SECRET_KEYS: JSON.stringify({ default: secretKey }),
    SUPABASE_PUBLIC_URL: apiExternalUrl,
    SUPABASE_JWKS: JSON.stringify({ keys: publicKeys(jwtSecret) }),
    ...(config.databaseUrl ? { SUPABASE_DB_URL: config.databaseUrl } : db.engine.env),
    ...(config.functionEnv ?? {}),
  }

  const admin = new AdminApi(
    db,
    {
      edgeFunctions: [...fnMap.keys()],
      oauthProviders: Object.keys(config.oauthProviders ?? {}),
      inbox: inbox !== null,
      sms: { custom: !!config.smsSender, apiUrl: config.smsApiUrl },
      authSettings,
      authSettingsBaseline,
      functionEnv: fnEnv,
      persistSecrets: config.persistFunctionSecrets,
      storage,
    }
  )

  const functions = new FunctionsHandler(fnMap as Map<string, EdgeFunction>, fnEnv, logs, (token) => verifyJwt(token, jwtSecret))

  const fetch = createGateway({
    config, db, jwtSecret, opaqueKeys, log, logs, inbox, rest, auth, storage, s3, vectors, functions, admin, realtime,
  })

  return {
    fetch,
    db,
    rest,
    realtime,
    functions,
    webhooks,
    cron,
    net,
    retention,
    anonKey,
    serviceRoleKey,
    publishableKey,
    secretKey,
    keepsPiece: (key) => storage.keepsPiece(key) || s3.keepsPiece(key),
    jwtSecret,
    logs,
    inbox,
    s3: s3Enabled ? s3Credentials : null,
    migrate: (migrations, seedSql) => db.runMigrations(migrations, seedSql),
    close: async () => {
      await storage.stopLifecycle()
      await storage.cdn?.stop()
      await cron.stop()
      await net.stop()
      await retention.stop()
      webhooks.stopService()
      functions.close()
      realtime.stop()
      await db.close()
    },
  }
}

