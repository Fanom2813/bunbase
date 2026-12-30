/**
 * Public configuration and shared types for the bunbase package. {@link BackendConfig}
 * is the primary input to {@link import('./index.js').createBackend}; the rest are
 * the small structural types that config and handlers exchange.
 */
import type { JwtClaims } from './jwt.js'

/** A single SQL migration, in Supabase CLI form (one file under supabase/migrations). */
export interface MigrationFile {
  /** e.g. "20240101120000_create_posts" (no extension) */
  name: string
  /** Raw SQL applied in one statement batch. */
  sql: string
}

/**
 * A migration that failed while the server started, and so was not applied.
 * Its transaction rolled back and it is not in the ledger, so a corrected file
 * applies on the next start (or `bunbase migrate`).
 */
export interface MigrationFailure {
  /** The migration's file name, e.g. "20240101120000_create_posts". */
  name: string
  /** The Postgres error, first line only. */
  error: string
  /** The SQLSTATE, when the engine reports one (e.g. "23514" for a violated check). */
  code?: string
  /** Migrations after this one that were not attempted, to keep version order. */
  skipped: string[]
  /** ISO timestamp of the failed attempt. */
  at: string
}

/**
 * Configuration for {@link import('./index.js').createBackend}. Every field is
 * optional; an empty config boots an in-memory PGlite backend on the Supabase
 * local-dev defaults. The CLI derives this object from supabase/config.toml plus
 * the project's migrations/functions/seed.
 */
export interface BackendConfig {
  /**
   * PGlite data directory. Omit for in-memory. Ignored when `engine` is set.
   */
  dataDir?: string
  /**
   * Custom database engine (e.g. the native embedded Postgres engine from
   * "bunbase/node"). Default: PGlite on `dataDir`.
   */
  engine?: import('./db/engine.js').DbEngine
  /**
   * Connect to an external Postgres you already run, e.g.
   * "postgres://user:pass@host:5432/db", instead of the embedded engine. Node
   * only; ignored when `engine` is set. The target is treated as shared: the
   * bootstrap runs idempotently and never assumes exclusive ownership.
   */
  databaseUrl?: string
  /** Secret used to sign/verify every JWT. Defaults to the Supabase local-dev secret. */
  jwtSecret?: string
  /**
   * Schemas exposed through the Data API (/rest/v1) for anon/authenticated -
   * PostgREST's db-schemas. Requests profiling into any other schema get a 406
   * unless made with the service_role key. Default: ['public'].
   */
  dbSchemas?: string[]
  /**
   * Auth setting defaults (the committed baseline, e.g. read from
   * supabase/config.toml's [auth] section). Live studio edits, persisted in the
   * auth.config table, are layered on top. Any omitted key falls back to the
   * built-in default.
   */
  authSettings?: Partial<import('./auth/settings.js').AuthSettings>
  /**
   * Key used to encrypt Vault secrets at rest (pgcrypto). Held only in a session
   * GUC, never stored in the database. Defaults to a value derived from
   * jwtSecret. Required when binding to a network-exposed host (see `host`);
   * always set a dedicated key in production.
   */
  vaultKey?: string
  /** keep the anon and service_role keys the same at every start under NODE_ENV=production, too */
  stableApiKeys?: boolean
  /** Where the application lives: the default redirect for emailed links. */
  siteUrl?: string
  /**
   * Where this backend answers - emailed links are built on it and it is the
   * JWT issuer. Defaults to `siteUrl`, which is what a deployment serving both
   * from one address is already using.
   */
  apiExternalUrl?: string
  /**
   * Host the server is bound to. Used only to decide whether the backend is
   * network-exposed: a non-loopback host turns the default JWT secret and the
   * derived vault key from warnings into hard startup errors. Default: treated
   * as loopback (local dev) when omitted.
   */
  host?: string
  /** Access token lifetime in seconds (default 3600). */
  jwtExpiry?: number
  /**
   * Redirect targets allowed beyond the site URL's own origin (GoTrue's
   * URI_ALLOW_LIST). Entries may use `*`/`**` globs. A `redirect_to` matching
   * neither the site origin nor an entry falls back to the site URL.
   */
  uriAllowList?: string[]
  /** Migrations to apply on boot (Supabase CLI convention: sorted by name). */
  migrations?: MigrationFile[]
  /** SQL from supabase/seed.sql, applied once after the first migration run. */
  seedSql?: string
  /** Where object storage bytes live. Default: in-memory. Node CLI passes a fs driver. */
  storageDriver?: StorageDriver
  /** Edge functions: name → fetch handler, served at /functions/v1/<name>. */
  functions?: Map<string, import('./functions/handler.js').EdgeFunction> | Record<string, import('./functions/handler.js').EdgeFunction>
  /** Answers `bunbase functions deploy`, at /bunbase/v1/functions. Without it that path does not exist. */
  deployFunctions?: (req: Request) => Promise<Response>
  /** Answers `bunbase link` and its commands at /bunbase/v1/, and coding assistants at /mcp. Checks its own token. */
  remoteAccess?: (req: Request, url: URL) => Promise<Response>
  /** Extra env/secrets exposed to functions in ctx.env, and in process.env of those with their own process (e.g. from supabase/functions/.env). */
  functionEnv?: Record<string, string>
  /** Keeps what `bunbase secrets set/unset` (the admin API) changed, so a restart or a save in Studio does not undo it. */
  persistFunctionSecrets?: (change: { set?: Record<string, string>; remove?: string[] }) => void | Promise<void>
  /** Mail transport for OTP/magic-link/recovery emails. Default: console logger. */
  mailer?: Mailer
  /**
   * SMS transport for phone OTP codes (`signInWithOtp({ phone })`, phone
   * signup confirmation, phone change). Default: the Twilio provider when
   * `authSettings.smsTwilio` carries credentials (config.toml
   * `[auth.sms.twilio]`, `BUNBASE_SMS_TWILIO_*`), otherwise sending fails like GoTrue's
   * with no SMS provider (500 `sms_send_failed`), unless `smsInbox` is on.
   */
  smsSender?: SmsSender
  /** `[auth.sms.<provider>]`: one of Supabase's other SMS services, with the settings of its config.toml block. */
  smsProvider?: { name: 'twilio_verify' | 'messagebird' | 'textlocal' | 'vonage'; settings: Record<string, string> }
  /** With no SMS provider, capture texts in the dev inbox (`/inbox`) instead of failing the send. Env `BUNBASE_SMS_INBOX=1`. */
  smsInbox?: boolean
  /**
   * Base URL of the Twilio-compatible API the built-in provider posts to
   * (config.toml `[auth.sms.twilio] api_url`, `BUNBASE_SMS_TWILIO_API_URL`).
   * Default https://api.twilio.com. A platform points it at its own gateway,
   * which holds the real Twilio credential and meters each tenant - the same
   * idea as `BUNBASE_RESEND_ENDPOINT`.
   */
  smsApiUrl?: string
  /** Injectable fetch for the built-in Twilio provider (tests capture the request). */
  smsFetch?: typeof fetch
  /**
   * The SMS body, GoTrue's `[auth.sms] template`: `{{ .Code }}` is the OTP.
   * Default "Your code is {{ .Code }}. Do not share this code.".
   */
  smsTemplate?: string
  /**
   * Per-type auth email bodies (config.toml `[auth.email.template.*]`), as
   * GoTrue templates. A project decides what its mail offers - link, code, or a
   * link straight to its own page - by which `{{ .Variable }}` it uses. Types
   * without an override keep the built-in default.
   */
  emailTemplates?: import('./auth/templates.js').EmailTemplates
  /**
   * `[auth.hook.send_email]`: an endpoint that receives the token data and
   * composes and sends the mail itself, replacing both rendering and transport.
   */
  sendEmailHook?: import('./auth/config.js').HookConfig
  /** `[auth.hook.send_sms]`: an endpoint that receives `{ user, sms: { otp, phone } }` and sends the text itself. */
  sendSmsHook?: import('./auth/config.js').HookConfig
  /**
   * Sign access tokens with an asymmetric key (ES256/RS256 private JWKs; the first that may sign signs, all verify) and
   * publish the public halves at `/auth/v1/.well-known/jwks.json`. Unset: HS256 with `jwtSecret`. API keys stay HS256.
   * Make one with `generateSigningKey()`, or say 'auto': a new project gets one of its own, kept in its database
   * (what `bunbase start` does); one that already has users and no key stays on HS256.
   */
  jwtSigningKeys?: import('jose').JWK[] | 'auto'
  /** Runs before each access token is signed and may change its claims: a function, an https URL, or `pg-functions://postgres/<schema>/<fn>`. */
  customAccessTokenHook?: import('./auth/config.js').CustomAccessTokenHook
  /** The other auth hooks of `[auth.hook.*]`: before_user_created, after_user_created, mfa_verification_attempt, password_verification_attempt. */
  authHooks?: import('./auth/config.js').AuthConfig['hooks']
  /** `[auth.captcha]`: sign-ins then need a `captcha_token` that hCaptcha or Turnstile accepts. */
  captcha?: import('./auth/config.js').AuthConfig['captcha']
  /** `[auth] password_requirements`: sets of characters, one of each of which a new password needs. */
  requiredPasswordCharacters?: string[]
  /** `[auth.email.notification.*]`: changes to an account its owner is told of by mail; none by default. */
  emailNotifications?: import('./auth/config.js').AuthConfig['notifications']
  /** Wallet sign-in (`signInWithWeb3`): which chains are on, off by default. */
  web3?: import('./auth/config.js').Web3Config
  /** Injectable fetch for the hook (tests capture the request). */
  hookFetch?: typeof fetch
  /** OAuth providers, e.g. { google: { clientId, clientSecret } }. Served at /auth/v1/authorize. */
  oauthProviders?: Record<string, import('./auth/config.js').OAuthProviderConfig>
  /** SAML single sign-on (GoTrue's `GOTRUE_SAML_*`): off unless `enabled`. */
  saml?: import('./auth/config.js').SamlConfig
  /** Native ID-token sign-in: per provider, the accepted client ids (`aud`), e.g. { apple: ['com.acme.app'] }. */
  idTokenClients?: Record<string, string[]>
  /** Providers whose ID tokens skip the nonce check ([auth.external.<p>] skip_nonce_check). */
  skipNonceCheck?: string[]
  /** Providers that may sign in without an email ([auth.external.<p>] email_optional). */
  emailOptional?: string[]
  /** GOTRUE_MAILER_ALLOW_UNVERIFIED_EMAIL_SIGN_INS: sign in before confirming an unverified provider email. */
  allowUnverifiedEmailSignIns?: boolean
  /** GoTrue's OAuth 2.1 / OIDC server, so other apps can sign in with this project's users ([auth.oauth_server]). Off unless `enabled`. */
  oauthServer?: import('./auth/config.js').OAuthServerConfig
  /** GOTRUE_EXTERNAL_IOS_BUNDLE_ID: also accepted as an Apple ID token audience. */
  iosBundleId?: string
  /** GOTRUE_EXTERNAL_ALLOWED_ID_TOKEN_ISSUERS (comma-separated in the env): extra issuers for the `issuer` + `client_id` ID-token form. */
  allowedIdTokenIssuers?: Record<string, string[]>
  /** custom OAuth2/OIDC providers (`/admin/custom-providers`): on by default; `allowInsecureUrls` skips the https/public-host checks (local development, tests) */
  customOAuth?: { enabled?: boolean; maxProviders?: number; allowInsecureUrls?: boolean }
  /** Injectable fetch for OAuth provider calls (tests point this at a mock provider). */
  oauthFetch?: typeof fetch
  /** Database webhooks: fire HTTP requests on table changes. */
  webhooks?: import('./webhooks/service.js').WebhookConfig[]
  /** Injectable fetch for webhook delivery (tests capture calls). */
  webhookFetch?: typeof fetch
  /** Injectable fetch for net.http_* (pg_net emulation) delivery (tests capture calls). */
  netFetch?: typeof fetch
  /** Print startup/debug logs. */
  log?: (msg: string) => void
  /**
   * Log the full body of auth emails (OTP codes, magic links) to the server log.
   * Off by default so secrets don't land in log files; the /inbox dev UI still
   * shows the full body regardless. Enable only for local debugging.
   */
  logMailBody?: boolean
  /** Data-retention windows for the background cleanup sweep. */
  retention?: import('./retention/service.js').RetentionConfig
  /** Who may join realtime channels, and how many (config.toml [realtime]). */
  realtime?: import('./realtime/engine.js').RealtimeLimits
  /** Max rows a single REST read returns (PostgREST db-max-rows; config.toml api.max_rows). 1000 if unset, but unlimited in databases made before that was so. */
  maxRows?: number
  /** config.toml api.auto_expose_new_tables; false: tables made from now on need a grant before the API shows them. */
  autoExposeNewTables?: boolean
  /**
   * Honour `Prefer: tx=rollback` (run the request, keep none of its changes). Off by default, like PostgREST's
   * `db-tx-end = commit`; turn it on for test suites and trusted development setups.
   */
  allowTxOverride?: boolean
  /** Default per-bucket file size limit in bytes (config.toml storage.file_size_limit). */
  storageFileSizeLimit?: number
  /**
   * Initial project-wide storage quota in bytes: the most all stored objects
   * together may take (config.toml storage.quota, BUNBASE_STORAGE_QUOTA_BYTES).
   * Writes that would exceed it get a 413 `storage_quota_exceeded`. A quota set
   * at runtime through `PUT /admin/v1/storage` is persisted and wins over this.
   * Unset means unlimited.
   */
  storageQuotaBytes?: number | null
  /**
   * A CDN in front of the server, which is told when files change. `bunbase start` reads it from the environment.
   * `false`: there is none any more, so stop noting changes for it; unset leaves that as it is.
   */
  cdn?: import('./storage/cdn.js').CdnConfig | false
  /** Buckets to create at boot if absent (config.toml storage.buckets.*). */
  buckets?: BucketSeed[]
  /**
   * The S3-compatible endpoint at /storage/v1/s3 (Supabase's S3 protocol).
   * On by default. Keys left unset are the Supabase CLI's local S3 keys with
   * the default JWT secret, and derived from the JWT secret otherwise (see
   * `deriveS3Credentials`). `false` turns the endpoint off.
   */
  s3?: S3Config | false
  /** Vector buckets at /storage/v1/vector (`supabase.storage.vectors`), kept with pgvector. On by default; `false` turns them off. */
  vectorBuckets?: import('./storage/vectors.js').VectorConfig | false
  /** WebAuthn relying party for WebAuthn MFA and passkeys. Default: the site URL's host and origin. */
  webauthn?: { rpId?: string; rpName?: string; rpOrigins?: string[] }
  /** Passkey sign-in endpoints (`/auth/v1/passkeys/*`). Off by default, as in GoTrue. */
  passkeys?: boolean | { maxPerUser?: number }
  /** Phone / WebAuthn MFA switches (config.toml auth.mfa.phone, auth.mfa.web_authn). Both on by default. */
  mfa?: { phone?: { enroll?: boolean; verify?: boolean; maxFrequencySeconds?: number }; webauthn?: { enroll?: boolean; verify?: boolean }; recoveryCodes?: import('./auth/config.js').RecoveryCodesConfig }
  /** Force sign-out after this many seconds regardless of activity (config.toml auth.sessions.timebox). */
  sessionTimeboxSeconds?: number
  /** Sign out after this many seconds of inactivity (config.toml auth.sessions.inactivity_timeout). */
  sessionInactivitySeconds?: number
  /** Seconds a used refresh token still gets the session's current one (config.toml auth.refresh_token_reuse_interval). Default 10. */
  refreshTokenReuseSeconds?: number
  /** End the session when a used refresh token turns up after that (config.toml auth.enable_refresh_token_rotation). Default true. */
  refreshTokenRotation?: boolean
  /** Per-endpoint auth rate-limit rules (config.toml auth.rate_limit.*). Defaults applied when unset. */
  authRateLimits?: Record<string, import('./auth/config.js').RateLimitRule>
  /** Mount the auth service. Default true; config.toml auth.enabled = false turns /auth/v1 off. */
  authEnabled?: boolean
}

/** A rendered outbound email (OTP code, magic link, recovery, etc.). */
export interface MailMessage {
  to: string
  subject: string
  /** Plain-text body. Carries OTP codes / magic links, so it is not logged by default. */
  text: string
  /**
   * HTML body, sent alongside `text` as a multipart alternative.
   *
   * Not decoration: a bare URL in a text-only mail is linkified by the client's
   * own guesswork, and a long auth link (query string, percent-encoded
   * `redirect_to`) gets truncated by that guesswork - Gmail on Android opened
   * only the scheme and host of a 210-character recovery link, landing the user
   * on the API root instead of the reset page. An `<a href>` states the target
   * exactly, so there is nothing to guess.
   */
  html?: string
}

/** Pluggable mail transport. Default implementation logs to the console. */
export interface Mailer {
  send(msg: MailMessage): Promise<void>
}

/** An outbound text message: a phone OTP for sign-in, signup confirmation or phone change. */
export interface SmsMessage {
  /** E.164 with the leading `+`, e.g. `+15005550006`. */
  to: string
  /** The rendered body. Carries the OTP, so it is not logged by default. */
  body: string
  /** How the user asked to get it; `whatsapp` only where the provider is Twilio. Default `sms`. */
  channel?: 'sms' | 'whatsapp'
  /** The OTP by itself, for a provider that has its own text for it. */
  code?: string
}

/**
 * Pluggable SMS transport, the phone counterpart of {@link Mailer}. The
 * built-in implementation speaks Twilio's Messages API; the dev fallback
 * captures messages in the local inbox.
 */
export interface SmsSender {
  /** Deliver one message. May return the provider's message id. */
  send(msg: SmsMessage): Promise<string | void>
  /** For a provider that makes and checks the codes itself: rejects when `code` is not the one it sent to `to`. */
  verify?(to: string, code: string): Promise<void>
}

/**
 * The public Supabase local-dev JWT secret. Used when no `jwtSecret` is set so
 * default keys match a stock `supabase start`.
 *
 * SECURITY: forgeable by anyone (it is public). Startup refuses to bind to a
 * network-exposed host while still using it - see {@link import('./security.js').assertSecretsSafe}.
 */
export const DEFAULT_JWT_SECRET = 'super-secret-jwt-token-with-at-least-32-characters-long'

/**
 * bunbase package version, surfaced in `/rest/v1/` and `/auth/v1/health`, and used
 * for the update check on start.
 *
 * Hardcoded rather than read from package.json at runtime, because the
 * single-binary build has no package.json to read and would report a fallback.
 * test/version.test.ts fails when the two differ.
 */
export const BUNBASE_VERSION = '0.2.0'
/** The version to show: with the commits since that release, in a binary built between two (scripts/build-number.sh). */
export const BUNBASE_BUILD = BUNBASE_VERSION + (process.env.BUNBASE_BUILD ?? '')
/** When this program began to serve: another one after each start. */
export const STARTED = String(performance.timeOrigin)

/** Per-request execution context derived from apikey/Authorization headers. */
export interface RequestContext {
  /** Postgres role to SET LOCAL: anon | authenticated | service_role */
  role: string
  /** Verified JWT claims (published to request.jwt.claims for RLS). */
  claims: JwtClaims | null
}

/** A bucket to create at boot (from config.toml [storage.buckets.<id>]). */
export interface BucketSeed {
  id: string
  public: boolean
  /** Per-bucket byte limit, or null for none. */
  fileSizeLimit: number | null
  /** Allowed MIME types, or null for any. */
  allowedMimeTypes: string[] | null
  /** Where the command line keeps this bucket's files; unset means the server's default. */
  storage?: 'local' | 's3'
}

/** Pluggable object-storage backend for bucket bytes (in-memory, fs, etc.). */
export interface StorageDriver {
  /**
   * Optional: true when reading `key` is a trip over the network, so that callers
   * take what the database already knows (an object's size) from there.
   */
  isRemote?(key: string): boolean
  /** Optional: true when what is stored is still there after a restart, so that unfinished uploads can go on. */
  durable?: boolean
  put(key: string, data: Uint8Array): Promise<void>
  get(key: string): Promise<Uint8Array | null>
  delete(key: string): Promise<void>
  deleteMany(keys: string[]): Promise<void>
  /**
   * Optional: the object's size in bytes, or null if it does not exist. Lets a
   * HEAD or a byte-range request learn the length without reading the bytes.
   */
  size?(key: string): Promise<number | null>
  /**
   * Optional: bytes `start`..`end` (inclusive) of an object, or null if it does
   * not exist. Range requests use it to read only the slice they serve; a
   * driver without it falls back to `get()` and a slice.
   */
  getRange?(key: string, start: number, end: number): Promise<Uint8Array | null>
  /**
   * Optional: write an object from a stream of chunks without holding it all in
   * memory. The object must not become visible under `key` until the stream has
   * ended without error (write to a temporary name, then rename). A driver
   * without it is written through `put()` after the chunks are collected.
   */
  putStream?(key: string, body: AsyncIterable<Uint8Array>): Promise<void>
  /**
   * Optional: stream bytes `start`..`end` (inclusive; the whole object when
   * omitted), or null if it does not exist. Large downloads use it so they are
   * never read into memory at once.
   */
  getStream?(key: string, start?: number, end?: number): Promise<ReadableStream<Uint8Array> | null>
  /** Optional: rename an object, replacing any object at `to`. Fallback: get + put + delete. */
  move?(from: string, to: string): Promise<void>
  /** Optional: copy an object, replacing any object at `to`. Fallback: get + put. */
  copy?(from: string, to: string): Promise<void>
}

/** Settings for the S3-compatible endpoint ({@link BackendConfig.s3}). */
export interface S3Config {
  /** Access key id (BUNBASE_S3_ACCESS_KEY_ID). Set it together with secretAccessKey. */
  accessKeyId?: string
  /** Secret access key (BUNBASE_S3_SECRET_ACCESS_KEY). */
  secretAccessKey?: string
  /** Region reported to clients (BUNBASE_S3_REGION). Default "local", like the Supabase CLI. Clients may sign with any region. */
  region?: string
  /** false turns the endpoint off ([storage.s3_protocol] enabled = false). Default true. */
  enabled?: boolean
}

/** Error carrying an HTTP status + JSON body, thrown by handlers and rendered as-is to the client. */
export class ApiError extends Error {
  constructor(
    public status: number,
    public body: Record<string, unknown>
  ) {
    super(typeof body.message === 'string' ? body.message : JSON.stringify(body))
  }
}
