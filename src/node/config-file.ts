/**
 * A running project's settings as a supabase/config.toml, for a folder that is linked to it: what its own file says, and over
 * that what Studio changed and what is only in the database. It ends up in git, so a secret is written as env(NAME).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadAuthSettings, withProjectDefaults, type AuthSettings } from '../auth/settings.js'
import type { Database } from '../db/database.js'
import { steersRuntime } from '../functions/process.js'
import { CONFIG_TEMPLATE } from './config-template.js'
import type { ProjectConfig } from './load-config.js'
import { isTable, tomlKey, tomlLine, type Table, type Value } from './toml-edit.js'

export const ENV_REF = /^\s*env\(\s*"?([A-Za-z0-9_]+)"?\s*\)\s*$/

/** Tables whose entries are secrets under names of the user's choosing. */
const SECRET_TABLES = ['secrets', 'vault', 'test_otp']

/** What must not be shown: by the table or the name it is under, or an address that carries a password or a key. */
export const isSecret = (path: string[], value: string): boolean =>
  path.slice(0, -1).some((t) => SECRET_TABLES.includes(t)) ||
  /(secret|pass|password|token|key|credential)s?$/i.test(path.at(-1)!) ||
  /:\/\/[^/@\s]*@|[?&][^=&]*(key|token|secret|pass|sig|auth|code)[^=&]*=/i.test(value)

export const envName = (path: string[]) => `SUPABASE_${path.join('_').toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`

function withoutSecrets(table: Table, path: string[] = []): Table {
  const out: Table = {}
  for (const [key, value] of Object.entries(table)) {
    const at = [...path, key]
    if (isTable(value)) out[key] = withoutSecrets(value, at)
    else if ([value].flat().some((v) => typeof v !== 'boolean' && v !== '' && !ENV_REF.test(String(v)) && isSecret(at, String(v)))) out[key] = `env(${envName(at)})`
    else out[key] = value
  }
  return out
}

function toToml(table: Table, path: string[] = []): string {
  const entries = Object.entries(table).filter(([, v]) => v !== undefined)
  const own = entries.filter(([, v]) => !isTable(v)).map(([k, v]) => `${tomlLine(k, v as Value)}\n`)
  const inner = entries.filter(([, v]) => isTable(v)).map(([k, v]) => toToml(v as Table, [...path, k]))
  const head = path.length && (own.length || !inner.length) ? `\n[${path.map(tomlKey).join('.')}]\n` : ''
  return head + own.join('') + inner.join('')
}

/** `table` as a config.toml that also explains what else there is to set (config-template.ts). */
export function explainedConfig(table: Table): string {
  const left = structuredClone(table)
  const blocks = CONFIG_TEMPLATE.trimEnd().split('\n\n').map((block) => {
    let at: Table = left
    let isSet = /^project_id/m.test(block) // the other block without a section is the introduction
    const lines = block.split('\n').map((line) => {
      const section = /^#?\[(.+)\]$/.exec(line)?.[1]
      if (section) {
        const found = section.split('.').reduce<Value | Table | undefined>((t, k) => (isTable(t) ? t[k] : undefined), left)
        at = isTable(found) ? found : {}
        // tables inside it have a section of their own
        isSet = !line.startsWith('#') || Object.values(at).some((v) => !isTable(v))
        return isSet ? `[${section}]` : line
      }
      const key = /^#?([\w-]+) = /.exec(line)?.[1]
      if (!key || at[key] === undefined || isTable(at[key])) return line
      const value = at[key] as Value
      delete at[key]
      return tomlLine(key, value)
    })
    // what this section has besides
    if (isSet) for (const [k, v] of Object.entries(at)) if (!isTable(v)) (lines.push(tomlLine(k, v)), delete at[k])
    return lines.join('\n')
  })
  const prune = (t: Table): Table => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, isTable(v) ? prune(v) : v] as const).filter(([, v]) => !isTable(v) || Object.keys(v).length))
  return `${blocks.join('\n\n')}\n${toToml(prune(left))}`
}

/** Put `values` into the table at `path`, over what is there. */
function put(root: Table, path: string, values: Record<string, Value | undefined>): void {
  let t = root
  for (const key of path.split('.').filter(Boolean)) t = (isTable(t[key]) ? t[key] : (t[key] = {})) as Table
  for (const [k, v] of Object.entries(values)) if (v !== undefined) t[k] = v
}

const size = (bytes: number): string => (bytes > 0 && bytes % 1048576 === 0 ? `${bytes / 1048576}MiB` : String(bytes))

export interface ConfigSource {
  dir: string
  ref: string
  cfg: ProjectConfig
  db: Database
  authDefaults: Partial<AuthSettings>
}

/** The project's settings as a config.toml, without its secrets. */
export const describeConfig = async (from: ConfigSource): Promise<string> => toToml(withoutSecrets(await settingsNow(from)))

/** What the project is set to now. A secret may be in it. */
export async function settingsNow(opts: ConfigSource): Promise<Table> {
  const { cfg, db } = opts
  let file: Table = {}
  try {
    file = Bun.TOML.parse(readFileSync(join(opts.dir, 'supabase', 'config.toml'), 'utf8')) as Table
  } catch {
    // it has none: all it is set to is below
  }
  const { project_id: _, api, db: database, auth, storage, ...rest } = file
  const root: Table = { project_id: opts.ref }
  // in the order of the Supabase CLI's own file
  for (const [k, v] of Object.entries({ api, db: database, auth, storage, ...rest })) if (v !== undefined) root[k] = v
  const table = (key: string) => (isTable(root[key]) ? root[key] : {})

  const marked = (await db.query<{ marked: boolean }>(`select to_regclass('bunbase.supabase_defaults') is not null as marked`)).rows[0].marked
  put(root, 'api', { schemas: cfg.api.schemas ?? ['public'], max_rows: cfg.api.maxRows ?? (marked ? 1000 : undefined), auto_expose_new_tables: cfg.api.autoExposeNewTables ?? true })

  const s = await loadAuthSettings(db, await withProjectDefaults(db, opts.authDefaults))
  // these have an older spelling, which would win over the one below
  for (const old of ['disable_signup', 'enable_confirmations']) delete table('auth')[old]
  put(root, 'auth', {
    jwt_expiry: cfg.auth.jwtExpiry ?? 3600,
    enable_refresh_token_rotation: cfg.auth.refreshTokenRotation ?? true,
    refresh_token_reuse_interval: cfg.auth.refreshTokenReuseSeconds ?? 10,
    enable_signup: !s.disableSignup,
    enable_anonymous_sign_ins: s.anonymousUsers,
    enable_manual_linking: s.manualLinking,
    minimum_password_length: s.minPasswordLength,
  })
  put(root, 'auth.email', {
    enable_confirmations: !s.autoconfirm,
    secure_email_change_enabled: s.secureEmailChange,
    secure_password_change: s.securePasswordChange,
    max_frequency: `${s.maxEmailFrequencySeconds}s`,
    otp_length: s.otpLength,
    otp_expiry: s.otpExpirySeconds,
  })
  put(root, 'auth.sms', {
    enable_signup: s.phoneEnabled,
    enable_confirmations: !s.smsAutoconfirm,
    max_frequency: `${s.maxSmsFrequencySeconds}s`,
    otp_length: s.smsOtpLength,
    otp_expiry: s.smsOtpExpirySeconds,
  })
  if (Object.keys(s.smsTestOtp).length) put(root, 'auth.sms.test_otp', s.smsTestOtp)
  const twilio = s.smsTwilio
  if (twilio.accountSid || twilio.authToken) {
    put(root, 'auth.sms.twilio', { account_sid: twilio.accountSid, message_service_sid: twilio.messageServiceSid, auth_token: keepRef(root, 'auth.sms.twilio', 'auth_token') ?? twilio.authToken })
  }
  put(root, 'auth.mfa', { max_enrolled_factors: s.maxEnrolledFactors })
  put(root, 'auth.mfa.totp', { enroll_enabled: s.totpEnrollEnabled, verify_enabled: s.totpVerifyEnabled })
  for (const [name, p] of Object.entries(cfg.auth.oauthProviders)) {
    const at = `auth.external.${name}`
    put(root, at, { enabled: !s.disabledProviders.includes(name), client_id: keepRef(root, at, 'client_id') ?? p.clientId, secret: keepRef(root, at, 'secret') ?? p.clientSecret })
  }

  if (cfg.storage.fileSizeLimit !== undefined) put(root, 'storage', { file_size_limit: size(cfg.storage.fileSizeLimit) })
  const buckets = await db.query<{ id: string; public: boolean; file_size_limit: string | number | null; allowed_mime_types: string[] | null }>(
    `select id, public, file_size_limit, allowed_mime_types from storage.buckets order by id`
  )
  for (const b of buckets.rows) {
    put(root, 'storage.buckets', {})
    const all = (root.storage as Table).buckets as Table
    all[b.id] = {
      ...(isTable(all[b.id]) ? (all[b.id] as Table) : {}),
      public: b.public ?? false,
      ...(b.file_size_limit != null ? { file_size_limit: size(Number(b.file_size_limit)) } : {}),
      ...(b.allowed_mime_types ? { allowed_mime_types: b.allowed_mime_types } : {}),
    }
  }
  // the server has the last word on these two
  put(root, 'auth', { site_url: process.env.BUNBASE_SITE_URL || undefined, api_external_url: process.env.BUNBASE_API_EXTERNAL_URL || undefined })
  return root
}

/** A value that the file reads from the environment stays that way. */
function keepRef(root: Table, path: string, key: string): string | undefined {
  const v = path.split('.').reduce<Value | Table | undefined>((t, k) => (isTable(t) ? t[k] : undefined), root)
  const ref = isTable(v) ? v[key] : undefined
  return typeof ref === 'string' && ENV_REF.test(ref) ? ref : undefined
}

/** Settings that name files, from the folder of the project, and what kind of file each may be. */
const FILE_KEYS: Record<string, RegExp> = {
  content_path: /\.(html?|txt)$/i,
  signing_keys_path: /\.json$/i,
  entrypoint: /\.[cm]?[jt]sx?$/i,
  import_map: /\.jsonc?$/i,
  static_files: /\.(html?|txt|css|json|svg|png|jpe?g|gif|webp|ico|woff2?)$/i,
  sql_paths: /\.sql$/i,
}
/** A path down from the folder, through nothing hidden: no "..", no .env, no .ssh. */
const PLAIN_PATH = /^(\.\/)?([\w@*-][\w@*. -]*\/)*[\w@*-][\w@*. -]*$/

/** A variable that a project may give its functions: not what Bunbase tells them (its address and keys), nor what runs them. */
export const isOwnVariable = (name: string) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !/^(SUPABASE|SB|BUNBASE|PG|DENO)/i.test(name) && !steersRuntime(name)

/**
 * A project's config, made safe to use on another computer, as nobody has read it yet. Every environment variable it asks for gets
 * the name of its own setting: otherwise a project could name any secret of this computer, beside a server of its own to send it
 * to. Its files are plain ones inside the folder. `env` and `files` are what it needs that is not in it, `dropped` what was left out:
 * other files, what changes how functions are run or which project they talk to, and the address that this computer's own Twilio account would be used at.
 */
export function copyOfConfig(toml: string): { text: string; env: string[]; files: string[]; dropped: string[] } {
  const env = new Set<string>()
  const files = new Set<string>()
  const dropped: string[] = []
  const walk = (t: Table, path: string[] = []): Table => {
    const out: Table = {}
    for (const [k, v] of Object.entries(t)) {
      const at = [...path, k]
      const name = at.map(tomlKey).join('.')
      if (isTable(v)) out[k] = walk(v, at)
      else if (name === 'auth.sms.twilio.api_url' || (path.join('.') === 'edge_runtime.secrets' && !isOwnVariable(k))) dropped.push(name)
      else if (Object.hasOwn(FILE_KEYS, k)) {
        const all = [v].flat().map((f) => String(f).trim())
        const inside = all.filter((f) => PLAIN_PATH.test(f) && FILE_KEYS[k].test(f))
        if (inside.length < all.length) dropped.push(name)
        for (const f of inside) if (k === 'content_path' || k === 'signing_keys_path') files.add(f)
        if (Array.isArray(v)) out[k] = inside
        else if (inside.length) out[k] = inside[0]
      } else if ([v].flat().some((x) => ENV_REF.test(String(x)))) {
        env.add(envName(at))
        out[k] = Array.isArray(v) ? [`env(${envName(at)})`] : `env(${envName(at)})`
      } else out[k] = v
    }
    return out
  }
  return { text: explainedConfig(walk(Bun.TOML.parse(toml) as Table)), env: [...env], files: [...files], dropped }
}
