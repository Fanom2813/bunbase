/**
 * Read everything bunbase can honor from an existing Supabase project's
 * supabase/config.toml, so pointing bunbase at that project needs no new config.
 *
 * config.toml is one document, so this is one loader: parse once, then project
 * the tree into a nested `ProjectConfig` that mirrors the file's sections. The
 * CLI spreads those sections into createBackend. Sections for services bunbase
 * doesn't run (SMS, analytics, pooler, studio/edge-runtime ports, experimental)
 * are intentionally ignored.
 */
import type { AuthSettings } from '../auth/settings.js'
import type { AuthConfig as AuthOptions, OAuthProviderConfig, RateLimitRule, SamlConfig } from '../auth/config.js'
import { isProvider } from '../auth/gotrue/providers.js'
import type { VectorConfig } from '../storage/vectors.js'
import type { BucketSeed } from '../types.js'
import type { RealtimeLimits } from '../realtime/engine.js'
import { normalizeTestOtp } from '../auth/sms.js'
import {
  loadConfigToml,
  tableAt,
  getBool,
  getInt,
  getString,
  getStringArray,
  getByteSize,
  getDurationSeconds,
  type ConfigTable,
  ConfigError,
} from './config-toml.js'

/** Services whose ID tokens an app can sign in with. */
const ID_TOKEN_PROVIDERS = ['apple', 'google', 'facebook', 'kakao', 'azure', 'keycloak', 'snapchat', 'vercel_marketplace', 'linkedin_oidc']

/** The project's config.toml, projected into the shapes bunbase consumes. */
export interface ProjectConfig {
  /** the [auth] slice: settings, redirects, sessions, rate limits, OAuth */
  auth: AuthConfig
  /** the [api] slice: exposed schemas and row cap */
  api: ApiConfig
  /** the [storage] slice: default size limit and buckets to seed */
  storage: StorageConfig
  /** the [studio] slice */
  studio: StudioConfig
  /** the [realtime] slice */
  realtime: RealtimeLimits
  /** the [db.seed] slice: whether/what to seed */
  seed: SeedConfig
  /** `[db] pool_size`: most database connections open at once; unset means the machine decides */
  dbPoolSize?: number
  /** `[db] port`: where other programs on this computer reach the database; one after the API's by default */
  dbPort?: number
  /** `[edge_runtime.secrets]`: environment of the functions, beside supabase/functions/.env */
  functionSecrets: Record<string, string>
  /** per-function options keyed by function name ([functions.<name>]) */
  functions: Record<string, FunctionOptions>
}

/** The `[auth]` slice of config.toml, projected into the shapes the backend consumes. */
export interface AuthConfig {
  /** whether to run the auth service ([auth].enabled) */
  enabled?: boolean
  /** runtime-toggleable settings, layered under the live auth.config table */
  settings: Partial<AuthSettings>
  /** [auth].site_url - where the app lives; the default redirect */
  siteUrl?: string
  /** [auth].api_external_url - where this server answers; emailed links are built on it */
  apiExternalUrl?: string
  /** [auth].jwt_expiry, seconds */
  jwtExpiry?: number
  /** [auth].additional_redirect_urls */
  uriAllowList?: string[]
  /** [auth.rate_limit].* mapped to the auth limiter's rules */
  rateLimits?: Record<string, RateLimitRule>
  /** [auth.sessions].timebox, seconds */
  sessionTimeboxSeconds?: number
  /** [auth.sessions].inactivity_timeout, seconds */
  sessionInactivitySeconds?: number
  /** [auth].refresh_token_reuse_interval, seconds */
  refreshTokenReuseSeconds?: number
  /** [auth].enable_refresh_token_rotation */
  refreshTokenRotation?: boolean
  /** OAuth providers from [auth.external.*] and env-var fallbacks */
  oauthProviders: Record<string, OAuthProviderConfig>
  /** Native ID-token sign-in client ids from [auth.external.*] client_id (comma-separated), secret not needed */
  idTokenClients: Record<string, string[]>
  /** [auth.external.<p>] skip_nonce_check = true / GOTRUE_EXTERNAL_<P>_SKIP_NONCE_CHECK */
  skipNonceCheck: string[]
  /** [auth.external.<p>] email_optional = true / GOTRUE_EXTERNAL_<P>_EMAIL_OPTIONAL */
  emailOptional: string[]
  /** GOTRUE_MAILER_ALLOW_UNVERIFIED_EMAIL_SIGN_INS */
  allowUnverifiedEmailSignIns: boolean
  oauthServer?: AuthOptions['oauthServer']
  /** GOTRUE_EXTERNAL_IOS_BUNDLE_ID: an extra accepted Apple ID-token audience */
  iosBundleId?: string
  /** issuer -> the client ids (`aud`) the operator accepts from it */
  allowedIdTokenIssuers?: Record<string, string[]>
  /**
   * [auth.email.template.*]: per-type `subject` and `content_path`. The path is
   * recorded, not read - loading files is the CLI's job, since config parsing
   * is shared with the browser build.
   */
  emailTemplates?: Record<string, { subject?: string; contentPath?: string }>
  /**
   * `[auth.email.smtp]`: the project's own mail server. Present means the
   * project sends its own email rather than relying on whatever the deployment
   * configured. `pass` arrives already resolved through the parser's `env(VAR)`
   * substitution, so the secret never has to sit in the committed file.
   */
  smtp?: { enabled?: boolean; host?: string; port?: number; user?: string; pass?: string; adminEmail?: string; senderName?: string; secure?: boolean }
  /**
   * `[auth.hook.send_email]`: hand the email to an endpoint instead of sending
   * it. Outranks every transport, because it replaces the rendering too.
   */
  sendEmailHook?: { enabled?: boolean; uri?: string; secret?: string }
  /** `[auth.hook.send_sms]` */
  sendSmsHook?: { enabled?: boolean; uri?: string; secret?: string }
  /** `[auth.hook.custom_access_token]`: `uri` is an https URL or `pg-functions://postgres/<schema>/<function>`; `secrets` as the CLI spells it. */
  customAccessTokenHook?: { enabled?: boolean; uri?: string; secret?: string }
  /** the other `[auth.hook.*]` */
  hooks?: AuthOptions['hooks']
  /** `[auth.captcha]` */
  captcha?: AuthOptions['captcha']
  /** `[auth] password_requirements`, as sets of characters */
  passwordRequirements?: string[]
  /** `[auth.email.notification.*]` */
  emailNotifications?: AuthOptions['notifications']
  /** GOTRUE_SAML_* */
  saml?: SamlConfig
  /** `[auth.web3.ethereum]` / `[auth.web3.solana]` `enabled` */
  web3?: { ethereum?: boolean; solana?: boolean }
  /** `[auth.mfa.phone]` / `[auth.mfa.web_authn]` switches */
  mfa?: { phone?: { enroll?: boolean; verify?: boolean; maxFrequencySeconds?: number }; webauthn?: { enroll?: boolean; verify?: boolean }; recoveryCodes?: { enroll?: boolean; verify?: boolean; count?: number; codeLength?: number; maxVerifyAttempts?: number; lockoutSeconds?: number } }
  /** `[auth.passkey] enabled` */
  passkeys?: boolean
  /** `[auth.webauthn]`: the relying party passkeys and WebAuthn factors are bound to */
  webauthn?: { rpId?: string; rpName?: string; rpOrigins?: string[] }
  /** `[auth] signing_keys_path`: a JSON file holding an array of private JWKs, relative to the project directory */
  signingKeysPath?: string
  /** `[auth.sms] template`: the text body, with `{{ .Code }}` for the OTP. */
  smsTemplate?: string
  /** `[auth.sms.http]`: your own SMS service, as one HTTP request (see auth/http-provider.ts) */
  smsHttp?: { enabled?: boolean; url?: string; method?: string; body?: string; contentType?: string; headers?: Record<string, string> }
  /** `[auth.email.http]`: your own mail service, the same way, with `from` for the sender */
  emailHttp?: { enabled?: boolean; url?: string; method?: string; body?: string; contentType?: string; headers?: Record<string, string>; from?: string }
  /** `[auth.sms.twilio_verify | messagebird | textlocal | vonage]`: the first that is enabled, where Twilio is not */
  smsProvider?: { name: 'twilio_verify' | 'messagebird' | 'textlocal' | 'vonage'; settings: Record<string, string> }
  /**
   * `[auth.sms.twilio]`, Supabase's provider block, plus `api_url` (ours) for
   * a Twilio-compatible gateway. Secrets arrive through `env(VAR)` like SMTP's.
   * Returned as-is; the CLI fills empty fields from `BUNBASE_SMS_TWILIO_*`.
   */
  smsTwilio?: { enabled?: boolean; accountSid?: string; authToken?: string; messageServiceSid?: string; apiUrl?: string }
}

/** The `[api]` slice of config.toml. */
export interface ApiConfig {
  /** [api].schemas: schemas exposed through the Data API (db-schemas) */
  schemas?: string[]
  /** [api].max_rows: REST read row cap */
  maxRows?: number
  /** [api].auto_expose_new_tables */
  autoExposeNewTables?: boolean
  /** [api].allow_tx_override: honour `Prefer: tx=rollback` (off by default) */
  allowTxOverride?: boolean
}

/** The `[studio]` slice of config.toml. */
export interface StudioConfig {
  /** [studio].enabled: on unless set to false */
  enabled: boolean
  /** [studio].port */
  port?: number
  /** [studio].login: ask for the service_role key on this computer too */
  login?: boolean
}

/** The `[storage]` slice of config.toml. */
export interface StorageConfig {
  /** [storage].file_size_limit: default per-bucket byte limit */
  fileSizeLimit?: number
  /** [storage].quota: project-wide storage quota in bytes (all objects together) */
  quota?: number
  /** [storage.buckets.*]: buckets to create at boot */
  buckets?: BucketSeed[]
  /** [storage.s3_protocol].enabled: serve the S3-compatible endpoint (default true) */
  s3ProtocolEnabled?: boolean
  /** [storage.vector]: limits and buckets of vector buckets; false when `enabled = false` */
  vector?: VectorConfig | false
}

/** The `[db.seed]` slice of config.toml. */
export interface SeedConfig {
  /** [db.seed].enabled */
  enabled?: boolean
  /** [db.seed].sql_paths (files or globs, relative to supabase/) */
  paths?: string[]
}

/** Per-function `[functions.<name>]` options. */
export interface FunctionOptions {
  /** [functions.<name>].enabled */
  enabled?: boolean
  /** [functions.<name>].verify_jwt */
  verifyJwt?: boolean
  /** [functions.<name>].entrypoint, relative to the project root */
  entrypoint?: string
}

/** Parse supabase/config.toml once and project it into a {@link ProjectConfig}. */
export function loadProjectConfig(projectDir: string, env: NodeJS.ProcessEnv = process.env): ProjectConfig {
  const root = loadConfigToml(projectDir, env)
  return {
    auth: readAuth(root, env),
    api: readApi(root),
    storage: readStorage(root),
    studio: readStudio(root),
    realtime: readRealtime(root),
    seed: readSeed(root),
    dbPoolSize: readPoolSize(root),
    dbPort: getInt(tableAt(root, 'db'), 'port'),
    functions: readFunctions(root),
    functionSecrets: readFunctionSecrets(root),
  }
}

// ── [auth] ─────────────────────────────────────────────────────────────────

/**
 * GOTRUE_EXTERNAL_ALLOWED_ID_TOKEN_ISSUERS (comma-separated issuers) plus GOTRUE_EXTERNAL_ALLOWED_ID_TOKEN_CLIENT_IDS
 * (JSON `{"<issuer>": ["<client id>", ...]}`). An issuer with no client ids is dropped: the audience must come from
 * the operator, never from the request.
 */
function readAllowedIdTokenIssuers(env: NodeJS.ProcessEnv): Record<string, string[]> | undefined {
  const issuers = (env.GOTRUE_EXTERNAL_ALLOWED_ID_TOKEN_ISSUERS ?? '').split(',').map((x) => x.trim()).filter(Boolean)
  if (!issuers.length) return undefined
  let ids: Record<string, unknown> = {}
  try {
    ids = JSON.parse(env.GOTRUE_EXTERNAL_ALLOWED_ID_TOKEN_CLIENT_IDS || '{}')
  } catch {
    /* unusable: every issuer is refused */
  }
  const out: Record<string, string[]> = {}
  for (const iss of issuers) {
    const list = Array.isArray(ids[iss]) ? (ids[iss] as unknown[]).filter((x): x is string => typeof x === 'string' && !!x) : []
    if (list.length) out[iss] = list
  }
  return Object.keys(out).length ? out : undefined
}

function readAuth(root: ConfigTable, env: NodeJS.ProcessEnv): AuthConfig {
  const auth = tableAt(root, 'auth')
  const out: AuthConfig = { settings: readAuthSettings(root), oauthProviders: readOAuthProviders(root, env), idTokenClients: readIdTokenClients(root, env), skipNonceCheck: readProviderFlag(root, env, 'skip_nonce_check', ID_TOKEN_PROVIDERS), emailOptional: readProviderFlag(root, env, 'email_optional'), allowUnverifiedEmailSignIns: env.GOTRUE_MAILER_ALLOW_UNVERIFIED_EMAIL_SIGN_INS === 'true', iosBundleId: env.GOTRUE_EXTERNAL_IOS_BUNDLE_ID || undefined, allowedIdTokenIssuers: readAllowedIdTokenIssuers(env) }

  const enabled = getBool(auth, 'enabled')
  if (enabled !== undefined) out.enabled = enabled
  const siteUrl = getString(auth, 'site_url')
  if (siteUrl !== undefined) out.siteUrl = siteUrl
  const apiExternalUrl = getString(auth, 'api_external_url')
  if (apiExternalUrl !== undefined) out.apiExternalUrl = apiExternalUrl
  const jwtExpiry = getInt(auth, 'jwt_expiry')
  if (jwtExpiry !== undefined && jwtExpiry > 0) out.jwtExpiry = jwtExpiry
  const reuse = getInt(auth, 'refresh_token_reuse_interval')
  if (reuse !== undefined && reuse >= 0) out.refreshTokenReuseSeconds = reuse
  const rotation = getBool(auth, 'enable_refresh_token_rotation')
  if (rotation !== undefined) out.refreshTokenRotation = rotation
  const redirects = getStringArray(auth, 'additional_redirect_urls')
  if (redirects !== undefined) out.uriAllowList = redirects

  // [auth.oauth_server]: the project as an OAuth 2.1 / OIDC provider (Supabase CLI keys)
  const oauth = tableAt(root, 'auth.oauth_server')
  if (oauth) {
    out.oauthServer = {
      enabled: getBool(oauth, 'enabled') ?? false,
      allowDynamicRegistration: getBool(oauth, 'allow_dynamic_registration'),
      authorizationPath: getString(oauth, 'authorization_url_path'),
    }
  }

  const rateLimits = readRateLimits(root)
  if (rateLimits) out.rateLimits = rateLimits

  const templates = readEmailTemplates(root)
  if (templates) out.emailTemplates = templates

  const smtp = readSmtp(root)
  if (smtp) out.smtp = smtp
  const emailHttp = readHttpProvider(root, 'auth.email.http', env)
  if (emailHttp) out.emailHttp = emailHttp
  const smsHttp = readHttpProvider(root, 'auth.sms.http', env)
  if (smsHttp) out.smsHttp = smsHttp
  if (!getBool(tableAt(root, 'auth.sms.twilio'), 'enabled'))
    for (const name of ['twilio_verify', 'messagebird', 'textlocal', 'vonage'] as const) {
      const t = tableAt(root, `auth.sms.${name}`)
      if (!t || out.smsProvider || getBool(t, 'enabled') !== true) continue
      const keys = { twilio_verify: ['account_sid', 'auth_token', 'message_service_sid'], messagebird: ['originator', 'access_key'], textlocal: ['sender', 'api_key'], vonage: ['from', 'api_key', 'api_secret'] }[name]
      out.smsProvider = { name, settings: Object.fromEntries(keys.map((key) => [key, getString(t, key) ?? ''])) }
      const missing = keys.filter((key) => !out.smsProvider!.settings[key])
      if (missing.length > 0) throw new Error(`auth.sms.${name}: enabled, but ${missing.join(', ')} is empty`)
    }
  const smsTemplate = getString(tableAt(root, 'auth.sms'), 'template')
  if (smsTemplate !== undefined) out.smsTemplate = smsTemplate
  const twilio = readTwilio(root)
  if (twilio) out.smsTwilio = twilio
  const sendEmailHook = readHook(root, 'send_email')
  if (sendEmailHook) out.sendEmailHook = sendEmailHook
  const sendSmsHook = readHook(root, 'send_sms')
  if (sendSmsHook) out.sendSmsHook = sendSmsHook
  const tokenHook = readHook(root, 'custom_access_token')
  if (tokenHook) out.customAccessTokenHook = tokenHook
  for (const name of ['mfa_verification_attempt', 'password_verification_attempt', 'before_user_created', 'after_user_created'] as const) {
    const { uri, ...more } = readHook(root, name) ?? {}
    if (uri) out.hooks = { ...out.hooks, [name]: { uri, ...more } }
  }
  const more = { captcha: readCaptcha(root), passwordRequirements: readPasswordRequirements(root), emailNotifications: readNotifications(root), saml: readSaml(env) }
  Object.assign(out, Object.fromEntries(Object.entries(more).filter(([, v]) => v !== undefined)))
  const ethereum = getBool(tableAt(root, 'auth.web3.ethereum'), 'enabled')
  const solana = getBool(tableAt(root, 'auth.web3.solana'), 'enabled')
  if (ethereum !== undefined || solana !== undefined) out.web3 = { ...(ethereum !== undefined ? { ethereum } : {}), ...(solana !== undefined ? { solana } : {}) }
  // [auth.mfa.phone] / [auth.mfa.web_authn]: Supabase CLI keys; [auth.passkey] enabled
  const phoneMfa = tableAt(root, 'auth.mfa.phone')
  const webauthnMfa = tableAt(root, 'auth.mfa.web_authn')
  const pick = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T
  const phone = pick({ enroll: getBool(phoneMfa, 'enroll_enabled'), verify: getBool(phoneMfa, 'verify_enabled'), maxFrequencySeconds: getDurationSeconds(phoneMfa, 'max_frequency') })
  const webauthn = pick({ enroll: getBool(webauthnMfa, 'enroll_enabled'), verify: getBool(webauthnMfa, 'verify_enabled') })
  const rcMfa = tableAt(root, 'auth.mfa.recovery_codes')
  const recoveryCodes = pick({ enroll: getBool(rcMfa, 'enroll_enabled'), verify: getBool(rcMfa, 'verify_enabled'), count: getInt(rcMfa, 'count'), codeLength: getInt(rcMfa, 'code_length'), maxVerifyAttempts: getInt(rcMfa, 'max_verify_attempts'), lockoutSeconds: getDurationSeconds(rcMfa, 'lockout_duration') })
  if (Object.keys(phone).length || Object.keys(webauthn).length || Object.keys(recoveryCodes).length) out.mfa = { ...(Object.keys(phone).length ? { phone } : {}), ...(Object.keys(webauthn).length ? { webauthn } : {}), ...(Object.keys(recoveryCodes).length ? { recoveryCodes } : {}) }
  const passkey = getBool(tableAt(root, 'auth.passkey'), 'enabled')
  if (passkey !== undefined) out.passkeys = passkey
  const rp = tableAt(root, 'auth.webauthn')
  const rpId = getString(rp, 'rp_id'), rpName = getString(rp, 'rp_display_name'), rpOrigins = getStringArray(rp, 'rp_origins')
  if (rpId !== undefined || rpName !== undefined || rpOrigins !== undefined) {
    out.webauthn = { ...(rpId !== undefined ? { rpId } : {}), ...(rpName !== undefined ? { rpName } : {}), ...(rpOrigins !== undefined ? { rpOrigins } : {}) }
  }
  const keysPath = getString(auth, 'signing_keys_path')
  if (keysPath) out.signingKeysPath = keysPath

  const sessions = tableAt(root, 'auth.sessions')
  const timebox = getDurationSeconds(sessions, 'timebox')
  if (timebox !== undefined) out.sessionTimeboxSeconds = timebox
  const inactivity = getDurationSeconds(sessions, 'inactivity_timeout')
  if (inactivity !== undefined) out.sessionInactivitySeconds = inactivity

  return out
}

/** `[auth.sms.http]` / `[auth.email.http]`: ours, for a service that Supabase has no block for. */
function readHttpProvider(root: ConfigTable, path: string, env: NodeJS.ProcessEnv): (NonNullable<AuthConfig['smsHttp']> & { from?: string }) | undefined {
  const t = tableAt(root, path)
  if (!t) return undefined
  const out: NonNullable<AuthConfig['emailHttp']> = {}
  const enabled = getBool(t, 'enabled')
  if (enabled !== undefined) out.enabled = enabled
  for (const [key, field] of [['url', 'url'], ['method', 'method'], ['body', 'body'], ['content_type', 'contentType'], ['from', 'from']] as const) {
    const v = getString(t, key)
    if (v !== undefined) (out as Record<string, string>)[field] = v
  }
  const headers = tableAt(t, 'headers')
  if (headers) out.headers = Object.fromEntries([...headers.values].flatMap(([k, v]) => (typeof v === 'string' ? [[k, v.replace(/env\((\w+)\)/g, (_m, name: string) => env[name] ?? '')]] : [])))
  return Object.keys(out).length ? out : undefined
}

/**
 * `[auth.email.smtp]`, spelled as Supabase spells it so a project's block works
 * on either. Returned as-is; the CLI decides whether to build a transport from
 * it, since this module also runs where there is no network stack.
 */
function readSmtp(root: ConfigTable): AuthConfig['smtp'] | undefined {
  const t = tableAt(root, 'auth.email.smtp')
  if (!t) return undefined
  const out: NonNullable<AuthConfig['smtp']> = {}
  const enabled = getBool(t, 'enabled')
  if (enabled !== undefined) out.enabled = enabled
  const host = getString(t, 'host')
  if (host !== undefined) out.host = host
  const port = getInt(t, 'port')
  if (port !== undefined) out.port = port
  const user = getString(t, 'user')
  if (user !== undefined) out.user = user
  const pass = getString(t, 'pass')
  if (pass !== undefined) out.pass = pass
  const adminEmail = getString(t, 'admin_email')
  if (adminEmail !== undefined) out.adminEmail = adminEmail
  const senderName = getString(t, 'sender_name')
  if (senderName !== undefined) out.senderName = senderName
  const secure = getBool(t, 'secure')
  if (secure !== undefined) out.secure = secure
  return Object.keys(out).length ? out : undefined
}

/**
 * `[auth.sms.twilio]`, spelled as Supabase spells it (`account_sid`,
 * `auth_token`, `message_service_sid`), with one addition: `api_url`, the base
 * of a Twilio-compatible API other than Twilio's own.
 */
function readTwilio(root: ConfigTable): AuthConfig['smsTwilio'] | undefined {
  const t = tableAt(root, 'auth.sms.twilio')
  if (!t) return undefined
  const out: NonNullable<AuthConfig['smsTwilio']> = {}
  const enabled = getBool(t, 'enabled')
  if (enabled !== undefined) out.enabled = enabled
  const accountSid = getString(t, 'account_sid')
  if (accountSid !== undefined) out.accountSid = accountSid
  const authToken = getString(t, 'auth_token')
  if (authToken !== undefined) out.authToken = authToken
  const messageServiceSid = getString(t, 'message_service_sid')
  if (messageServiceSid !== undefined) out.messageServiceSid = messageServiceSid
  const apiUrl = getString(t, 'api_url')
  if (apiUrl !== undefined) out.apiUrl = apiUrl
  return Object.keys(out).length ? out : undefined
}

/**
 * `[auth.email.template.<name>]` blocks: `subject` and `content_path`, exactly
 * as Supabase's config.toml spells them. The mails that tell of a change (`[auth.email.notification.<name>]`) have the same two. The body itself is left on disk for
 * the CLI to read - this module also runs where there is no filesystem.
 */
function readEmailTemplates(root: ConfigTable): Record<string, { subject?: string; contentPath?: string }> | undefined {
  const out: Record<string, { subject?: string; contentPath?: string }> = {}
  const tables = [...(tableAt(root, 'auth.email.template')?.children ?? []), ...[...(tableAt(root, 'auth.email.notification')?.children ?? [])].map(([name, t]) => [`${name}_notification`, t] as const)]
  for (const [name, t] of tables) {
    const subject = getString(t, 'subject')
    const contentPath = getString(t, 'content_path')
    if (subject === undefined && contentPath === undefined) continue
    out[name] = { ...(subject !== undefined ? { subject } : {}), ...(contentPath !== undefined ? { contentPath } : {}) }
  }
  return Object.keys(out).length ? out : undefined
}

/** The [auth]/[auth.email]/[auth.sms]/[auth.mfa] keys that become AuthSettings defaults. */
function readAuthSettings(root: ConfigTable): Partial<AuthSettings> {
  const auth = tableAt(root, 'auth')
  const email = tableAt(root, 'auth.email')
  const sms = tableAt(root, 'auth.sms')
  const mfa = tableAt(root, 'auth.mfa')
  const mfaTotp = tableAt(root, 'auth.mfa.totp')
  const out: Partial<AuthSettings> = {}

  // Signups: [auth].disable_signup (legacy) or enable_signup at [auth]/[auth.email].
  const disableSignup = getBool(auth, 'disable_signup')
  if (disableSignup !== undefined) out.disableSignup = disableSignup
  const enableSignup = getBool(auth, 'enable_signup') ?? getBool(email, 'enable_signup')
  if (enableSignup !== undefined) out.disableSignup = !enableSignup

  const anon = getBool(auth, 'enable_anonymous_sign_ins')
  if (anon !== undefined) out.anonymousUsers = anon

  const manualLinking = getBool(auth, 'enable_manual_linking')
  if (manualLinking !== undefined) out.manualLinking = manualLinking

  // [auth.email] secure_password_change: a password change needs the reauthenticate() code on an older session
  const securePassword = getBool(email, 'secure_password_change')
  if (securePassword !== undefined) out.securePasswordChange = securePassword

  // enable_confirmations (require email confirmation) is the inverse of autoconfirm;
  // [auth.email] is canonical, top-level [auth] is the legacy alias.
  const confirmations = getBool(email, 'enable_confirmations') ?? getBool(auth, 'enable_confirmations')
  if (confirmations !== undefined) out.autoconfirm = !confirmations

  const minLen = getInt(auth, 'minimum_password_length')
  if (minLen !== undefined) out.minPasswordLength = minLen

  const otpLength = getInt(email, 'otp_length')
  if (otpLength !== undefined) out.otpLength = otpLength
  const otpExpiry = getInt(email, 'otp_expiry')
  if (otpExpiry !== undefined) out.otpExpirySeconds = otpExpiry
  // Supabase writes this as a duration ("60s", "1m0s"); accept a bare number too.
  const secureEmailChange = getBool(email, 'secure_email_change_enabled')
  if (secureEmailChange !== undefined) out.secureEmailChange = secureEmailChange
  const maxFrequency = getDurationSeconds(email, 'max_frequency') ?? getInt(email, 'max_frequency')
  if (maxFrequency !== undefined) out.maxEmailFrequencySeconds = maxFrequency

  // [auth.sms]: Supabase's keys. enable_signup is whether phone auth is on at
  // all (GoTrue's EXTERNAL_PHONE_ENABLED), enable_confirmations the inverse of
  // SMS autoconfirm, both as the Supabase dashboard presents them.
  const phoneEnabled = getBool(sms, 'enable_signup')
  if (phoneEnabled !== undefined) out.phoneEnabled = phoneEnabled
  const smsConfirmations = getBool(sms, 'enable_confirmations')
  if (smsConfirmations !== undefined) out.smsAutoconfirm = !smsConfirmations
  const smsOtpLength = getInt(sms, 'otp_length')
  if (smsOtpLength !== undefined) out.smsOtpLength = smsOtpLength
  const smsOtpExpiry = getInt(sms, 'otp_expiry')
  if (smsOtpExpiry !== undefined) out.smsOtpExpirySeconds = smsOtpExpiry
  const smsMaxFrequency = getDurationSeconds(sms, 'max_frequency') ?? getInt(sms, 'max_frequency')
  if (smsMaxFrequency !== undefined) out.maxSmsFrequencySeconds = smsMaxFrequency
  // [auth.sms.test_otp]: `<number> = "<code>"`, Supabase's test phone numbers.
  const testOtp = tableAt(root, 'auth.sms.test_otp')
  if (testOtp) {
    const raw: Record<string, unknown> = {}
    for (const [k, v] of testOtp.values) raw[k] = v
    out.smsTestOtp = normalizeTestOtp(raw)
  }

  const maxFactors = getInt(mfa, 'max_enrolled_factors')
  if (maxFactors !== undefined) out.maxEnrolledFactors = maxFactors
  const totpEnroll = getBool(mfaTotp, 'enroll_enabled')
  if (totpEnroll !== undefined) out.totpEnrollEnabled = totpEnroll
  const totpVerify = getBool(mfaTotp, 'verify_enabled')
  if (totpVerify !== undefined) out.totpVerifyEnabled = totpVerify

  return out
}

/** [auth.rate_limit].*, as the Supabase CLI hands it to GoTrue (whose names the result uses). */
function readRateLimits(root: ConfigTable): Record<string, RateLimitRule> | undefined {
  const rl = tableAt(root, 'auth.rate_limit')
  if (!rl) return undefined
  const out: Record<string, RateLimitRule> = {}
  const set = (key: string, windowMs: number, ...names: string[]) => {
    const limit = getInt(rl, key)
    if (limit !== undefined) for (const name of names) out[name] = { limit, windowMs }
  }
  const FIVE_MIN = 5 * 60 * 1000
  const ONE_HOUR = 60 * 60 * 1000
  set('sign_in_sign_ups', FIVE_MIN, 'signup', 'otp', 'recover', 'user')
  set('token_refresh', FIVE_MIN, 'token')
  set('token_verifications', FIVE_MIN, 'verify')
  set('web3', FIVE_MIN, 'web3')
  set('anonymous_users', ONE_HOUR, 'anonymous')
  set('sms_sent', ONE_HOUR, 'sms_sent')
  // (every config.toml of the CLI says 2 here, and the CLI heeds it only for a project with a mail server of its own)
  const smtp = tableAt(root, 'auth.email.smtp')
  if (smtp && getBool(smtp, 'enabled') !== false) set('email_sent', ONE_HOUR, 'email_sent')
  return Object.keys(out).length ? out : undefined
}

/** [auth] password_requirements, as the Supabase CLI spells them out for GoTrue. */
function readPasswordRequirements(root: ConfigTable): string[] | undefined {
  const asked = getString(tableAt(root, 'auth'), 'password_requirements')
  if (!asked) return undefined
  const lower = 'abcdefghijklmnopqrstuvwxyz'
  const digits = '0123456789'
  const each = [lower, lower.toUpperCase(), digits]
  if (asked === 'letters_digits') return [lower + lower.toUpperCase(), digits]
  if (asked === 'lower_upper_letters_digits') return each
  if (asked === 'lower_upper_letters_digits_symbols') return [...each, '!@#$%^&*()_+-=[]{};\'\\:"|<>?,./`~']
  throw new ConfigError(`auth.password_requirements: unknown value ${JSON.stringify(asked)}`)
}

/** [auth.captcha] */
function readCaptcha(root: ConfigTable): AuthConfig['captcha'] {
  const t = tableAt(root, 'auth.captcha')
  if (!t || getBool(t, 'enabled') === false) return undefined
  const provider = getString(t, 'provider')
  const secret = getString(t, 'secret')
  if (!provider || !secret) return undefined
  if (provider !== 'hcaptcha' && provider !== 'turnstile') throw new ConfigError(`auth.captcha.provider: must be hcaptcha or turnstile, not ${JSON.stringify(provider)}`)
  return { provider, secret }
}

/** [auth.email.notification.*] `enabled` */
function readNotifications(root: ConfigTable): AuthConfig['emailNotifications'] {
  const t = tableAt(root, 'auth.email.notification')
  if (!t) return undefined
  return Object.fromEntries([...t.children].map(([name, n]) => [`${name}_notification`, getBool(n, 'enabled') === true]))
}

/** [auth.hook.<name>]; Supabase's key for the secret is `secrets` */
function readHook(root: ConfigTable, name: string): NonNullable<AuthConfig['sendEmailHook']> | undefined {
  const t = tableAt(root, `auth.hook.${name}`)
  if (!t) return undefined
  const enabled = getBool(t, 'enabled')
  const uri = getString(t, 'uri')
  const secret = getString(t, 'secrets') ?? getString(t, 'secret')
  if (enabled === undefined && uri === undefined && secret === undefined) return undefined
  return { ...(enabled !== undefined ? { enabled } : {}), ...(uri !== undefined ? { uri } : {}), ...(secret !== undefined ? { secret } : {}) }
}

/** GOTRUE_SAML_*, as a self-hosted Supabase sets it: the key is base64 of its PKCS#1 form (PEM works too). */
function readSaml(env: NodeJS.ProcessEnv): SamlConfig | undefined {
  if (env.GOTRUE_SAML_ENABLED !== 'true') return undefined
  return { enabled: true, privateKey: env.GOTRUE_SAML_PRIVATE_KEY, privateKeyNext: env.GOTRUE_SAML_PRIVATE_KEY_NEXT, allowEncryptedAssertions: env.GOTRUE_SAML_ALLOW_ENCRYPTED_ASSERTIONS === 'true' }
}

/**
 * OAuth providers, highest precedence first:
 *   1. config.toml [auth.external.<provider>]
 *   2. GOTRUE_EXTERNAL_<PROVIDER>_CLIENT_ID / _SECRET / _ENABLED
 *   3. BUNBASE_OAUTH_<PROVIDER>_CLIENT_ID / _CLIENT_SECRET / _ENABLED
 * Endpoints come from presets in oauth.ts; only real overrides are passed.
 */
function readOAuthProviders(root: ConfigTable, env: NodeJS.ProcessEnv): Record<string, OAuthProviderConfig> {
  const out: Record<string, OAuthProviderConfig> = {}

  const external = tableAt(root, 'auth.external')
  if (external) {
    for (const [name, t] of external.children) {
      const enabled = getBool(t, 'enabled') ?? true
      const clientId = getString(t, 'client_id')
      const secret = getString(t, 'secret')
      if (!enabled || !clientId || !secret) continue
      const url = getString(t, 'url')
      out[name.toLowerCase()] = {
        clientId,
        clientSecret: secret,
        // (a service GoTrue knows has its own paths there)
        ...(url && isProvider(name.toLowerCase()) ? { url } : {}),
        authorizeUrl: getString(t, 'authorize_url') ?? (url && !isProvider(name.toLowerCase()) ? `${url}/authorize` : undefined),
        tokenUrl: getString(t, 'token_url') ?? (url && !isProvider(name.toLowerCase()) ? `${url}/token` : undefined),
        userInfoUrl: getString(t, 'userinfo_url') ?? (url && !isProvider(name.toLowerCase()) ? `${url}/userinfo` : undefined),
        scopes: getString(t, 'scopes'),
      }
    }
  }

  collectEnvProviders(env, out, 'GOTRUE_EXTERNAL_', 'SECRET')
  collectEnvProviders(env, out, 'BUNBASE_OAUTH_', 'CLIENT_SECRET')
  return out
}

/** Collect providers declared via `<prefix><NAME>_CLIENT_ID/_<secretKey>/_ENABLED` env vars. */
/**
 * Client ids for native ID-token sign-in, per provider that supports it:
 *   1. config.toml [auth.external.<provider>] client_id = "com.acme.app,com.acme.web"
 *      (enabled, no secret needed: the token is checked against the provider's keys)
 *   2. GOTRUE_EXTERNAL_<PROVIDER>_CLIENT_ID / BUNBASE_OAUTH_<PROVIDER>_CLIENT_ID
 */
function readIdTokenClients(root: ConfigTable, env: NodeJS.ProcessEnv): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  const split = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  const external = tableAt(root, 'auth.external')
  if (external) {
    for (const [name, t] of external.children) {
      const p = name.toLowerCase()
      if (!ID_TOKEN_PROVIDERS.includes(p) || getBool(t, 'enabled') === false) continue
      const ids = split(getString(t, 'client_id'))
      if (ids.length) out[p] = ids
    }
  }
  for (const p of ID_TOKEN_PROVIDERS) {
    if (out[p]) continue
    for (const prefix of ['GOTRUE_EXTERNAL_', 'BUNBASE_OAUTH_']) {
      const up = p.toUpperCase()
      const enabled = env[`${prefix}${up}_ENABLED`]
      const ids = split(env[`${prefix}${up}_CLIENT_ID`])
      if (ids.length && (enabled === undefined || enabled === 'true')) {
        out[p] = ids
        break
      }
    }
  }
  return out
}

/**
 * Providers with `[auth.external.<p>] <key> = true` or GOTRUE_EXTERNAL_<P>_<KEY>=true (skip_nonce_check,
 * email_optional). `only` limits the env scan to those providers.
 */
function readProviderFlag(root: ConfigTable, env: NodeJS.ProcessEnv, key: string, only?: string[]): string[] {
  const out = new Set<string>()
  const external = tableAt(root, 'auth.external')
  if (external) for (const [name, t] of external.children) if (getBool(t, key) === true) out.add(name.toLowerCase())
  const suffix = `_${key.toUpperCase()}`
  for (const [k, v] of Object.entries(env)) {
    if (!k.startsWith('GOTRUE_EXTERNAL_') || !k.endsWith(suffix) || v !== 'true') continue
    const p = k.slice('GOTRUE_EXTERNAL_'.length, -suffix.length).toLowerCase()
    if (p && (!only || only.includes(p))) out.add(p)
  }
  return [...out]
}

function collectEnvProviders(
  env: NodeJS.ProcessEnv,
  out: Record<string, OAuthProviderConfig>,
  prefix: string,
  secretKey: string
): void {
  const names = new Set<string>()
  for (const key of Object.keys(env)) {
    if (key.startsWith(prefix) && key.endsWith('_CLIENT_ID')) {
      names.add(key.slice(prefix.length, -'_CLIENT_ID'.length))
    }
  }
  for (const upper of names) {
    const name = upper.toLowerCase()
    if (out[name]) continue // higher-precedence source already set it
    const g = (s: string) => env[`${prefix}${upper}_${s}`]
    const clientId = g('CLIENT_ID')
    const clientSecret = g(secretKey)
    if (!clientId || !clientSecret) continue
    if (g('ENABLED') !== undefined && g('ENABLED') !== 'true') continue
    out[name] = {
      clientId,
      clientSecret,
      ...(g('URL') ? { url: g('URL') } : {}),
      authorizeUrl: g('AUTHORIZE_URL'),
      tokenUrl: g('TOKEN_URL'),
      userInfoUrl: g('USERINFO_URL'),
      scopes: g('SCOPES'),
    }
  }
}

// ── [api] ────────────────────────────────────────────────────────────────

function readApi(root: ConfigTable): ApiConfig {
  const api = tableAt(root, 'api')
  const out: ApiConfig = {}
  const schemas = getStringArray(api, 'schemas')
  if (schemas !== undefined) out.schemas = schemas
  const maxRows = getInt(api, 'max_rows')
  if (maxRows !== undefined && maxRows > 0) out.maxRows = maxRows
  const expose = getBool(api, 'auto_expose_new_tables')
  if (expose !== undefined) out.autoExposeNewTables = expose
  const allowTx = getBool(api, 'allow_tx_override')
  if (allowTx !== undefined) out.allowTxOverride = allowTx
  return out
}

// ── [studio] ─────────────────────────────────────────────────────────────

function readStudio(root: ConfigTable): StudioConfig {
  const studio = tableAt(root, 'studio')
  return { enabled: getBool(studio, 'enabled') ?? true, port: getInt(studio, 'port'), login: getBool(studio, 'login') }
}

// ── [realtime] ─────────────────────────────────────────────────────────────

function readRealtime(root: ConfigTable): RealtimeLimits {
  const t = tableAt(root, 'realtime')
  return {
    privateOnly: getBool(t, 'private_only'),
    maxChannelsPerClient: getInt(t, 'max_channels_per_client'),
    maxConcurrentUsers: getInt(t, 'max_concurrent_users'),
    maxPresenceEventsPerWindow: getInt(t, 'max_client_presence_events_per_window'),
    presenceWindowMs: getInt(t, 'client_presence_window_ms'),
  }
}

// ── [storage] ──────────────────────────────────────────────────────────────

function readStorage(root: ConfigTable): StorageConfig {
  const storage = tableAt(root, 'storage')
  const out: StorageConfig = {}
  const limit = getByteSize(storage, 'file_size_limit')
  if (limit !== undefined) out.fileSizeLimit = limit
  const quota = getByteSize(storage, 'quota')
  if (quota !== undefined) out.quota = quota
  const s3Enabled = getBool(tableAt(root, 'storage.s3_protocol'), 'enabled')
  if (s3Enabled !== undefined) out.s3ProtocolEnabled = s3Enabled

  const vector = tableAt(root, 'storage.vector')
  if (getBool(vector, 'enabled') === false) out.vector = false
  else if (vector) {
    out.vector = {
      maxBuckets: getInt(vector, 'max_buckets'),
      maxIndexes: getInt(vector, 'max_indexes'),
      buckets: [...(tableAt(root, 'storage.vector.buckets')?.children.keys() ?? [])],
    }
  }

  const buckets = tableAt(root, 'storage.buckets')
  if (buckets && buckets.children.size > 0) {
    out.buckets = [...buckets.children].map(([id, t]) => ({
      id,
      public: getBool(t, 'public') ?? false,
      fileSizeLimit: getByteSize(t, 'file_size_limit') ?? null,
      allowedMimeTypes: getStringArray(t, 'allowed_mime_types') ?? null,
      ...bucketPlace(id, getString(t, 'storage')),
    }))
  }
  return out
}

function bucketPlace(id: string, storage: string | undefined): Pick<BucketSeed, 'storage'> {
  if (storage === undefined || storage === '') return {}
  if (storage !== 'local' && storage !== 's3') {
    throw new ConfigError(`[storage.buckets.${id}] storage must be "local" or "s3", not "${storage}"`)
  }
  return { storage }
}

// ── [db] pool_size ──

function readPoolSize(root: ConfigTable): number | undefined {
  const size = getInt(tableAt(root, 'db'), 'pool_size')
  if (size !== undefined && (size < 1 || size > 100)) throw new ConfigError(`[db] pool_size must be a whole number from 1 to 100, not ${size}`)
  return size
}

// ── [db.seed] ──────────────────────────────────────────────────────────────

function readSeed(root: ConfigTable): SeedConfig {
  const seed = tableAt(root, 'db.seed')
  const out: SeedConfig = {}
  const enabled = getBool(seed, 'enabled')
  if (enabled !== undefined) out.enabled = enabled
  const paths = getStringArray(seed, 'sql_paths')
  if (paths !== undefined) out.paths = paths
  return out
}

// ── [functions.<name>] ───────────────────────────────────────────────────

function readFunctionSecrets(root: ConfigTable): Record<string, string> {
  const t = tableAt(root, 'edge_runtime.secrets')
  return Object.fromEntries([...(t?.values.keys() ?? [])].map((k) => [k, getString(t, k) ?? '']))
}

function readFunctions(root: ConfigTable): Record<string, FunctionOptions> {
  const fns = tableAt(root, 'functions')
  const out: Record<string, FunctionOptions> = {}
  if (!fns) return out
  for (const [name, t] of fns.children) {
    const opts: FunctionOptions = {}
    const enabled = getBool(t, 'enabled')
    if (enabled !== undefined) opts.enabled = enabled
    const verifyJwt = getBool(t, 'verify_jwt')
    if (verifyJwt !== undefined) opts.verifyJwt = verifyJwt
    const entrypoint = getString(t, 'entrypoint')
    if (entrypoint !== undefined) opts.entrypoint = entrypoint
    out[name] = opts
  }
  return out
}
