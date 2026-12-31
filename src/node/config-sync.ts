/**
 * `bunbase config push` and `config pull`: which settings go between a folder and the project it is linked to, what differs,
 * and how a running project takes new ones. It writes them into its own config.toml and starts again with them.
 */
import { stateDir } from './places.js'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { AuthSettings } from '../auth/settings.js'
import type { Database } from '../db/database.js'
import { ENV_REF, envName, explainedConfig, isOwnVariable, isSecret } from './config-file.js'
import { ConfigError, configSecrets, configSecretsFile, getByteSize, getDurationSeconds } from './config-toml.js'
import { loadProjectConfig } from './load-config.js'
import { editToml, isTable, settingsIn, tomlKey, valueAt, type Setting, type Table, type Value } from './toml-edit.js'

export interface Change {
  name: string
  /** as JSON; undefined when it was not set */
  from?: string
  to: string
}
export interface ConfigPush {
  settings: Setting[]
  /** the text of mail templates, by the table that names one */
  templates: Record<string, string>
  apply: boolean
}
export interface ConfigPushResult {
  changes: Change[]
  /** what stays as it is on that server, and why */
  kept: string[]
}

export const nameOf = (path: string[]) => path.map(tomlKey).join('.')
const TEMPLATE = /^auth\.email\.(template|notification)\.([\w-]+)$/

/** The file of a mail's text, by its table: `auth.email.template.invite`. */
export const templatePath = (table: string): string | undefined => {
  const m = TEMPLATE.exec(table)
  return m ? `./supabase/templates/${m[2]}${m[1] === 'notification' ? '_notification' : ''}.html` : undefined
}
export const isTemplate = (path: string[]) => path.at(-1) === 'content_path' && TEMPLATE.test(nameOf(path.slice(0, -1)))

/** Whether a setting is about the project, wherever it runs, and not about one computer: its ports, its files, its accounts. */
export function isShared(path: string[]): boolean {
  if (path.some((k) => k === '__proto__' || k === 'constructor' || k === 'prototype')) return false
  const [top] = path
  const key = path.at(-1)!
  if (top === 'functions') return path.length === 3 && (key === 'verify_jwt' || key === 'enabled')
  if (top === 'edge_runtime') return path.length === 3 && path[1] === 'secrets' && isOwnVariable(key)
  if (!['api', 'auth', 'storage', 'realtime'].includes(top) || path.length < 2) return false
  if (nameOf(path) === 'auth.sms.twilio.api_url') return false
  if (top === 'api' && ['port', 'enabled', 'tls'].includes(path[1])) return false
  // where the files of a bucket are is decided on the server, and `storage sync` moves them
  if (top === 'storage' && path[1] === 'buckets' && ['storage', 'objects_path'].includes(key)) return false
  return !['signing_keys_path', 'content_path'].includes(key)
}

/** A setting in one spelling: "1m0s" is "60s", and "1MiB" is 1048576. */
function plain(path: string[], value: Value): string {
  const key = path.at(-1)!
  const t = { values: new Map([[key, Array.isArray(value) ? value : String(value)]]), children: new Map() }
  if (/(frequency|timebox|timeout)$/.test(key)) return String(getDurationSeconds(t, key) ?? value)
  if (key === 'file_size_limit' || key === 'quota') return String(getByteSize(t, key) ?? value)
  return Array.isArray(value) ? JSON.stringify(value.map(String)) : String(value)
}
export const isSame = (path: string[], a: Value | Table | undefined, b: Value) => a !== undefined && !isTable(a) && plain(path, a) === plain(path, b)

/** `env(NAME)` by what NAME is; undefined when it is not set. */
export function resolved(value: Value, env: Record<string, string | undefined>): Value | undefined {
  const one = (v: string) => {
    const name = ENV_REF.exec(v)?.[1]
    return name ? env[name] : v
  }
  if (typeof value === 'string') return one(value)
  if (!Array.isArray(value)) return value
  const all = value.map(one)
  return all.includes(undefined) ? undefined : (all as string[])
}

export const shown = (path: string[], value: Value | Table | undefined): string | undefined =>
  value === undefined || isTable(value) ? undefined : [value].flat().some((v) => v !== '' && typeof v !== 'boolean' && isSecret(path, String(v))) ? '(secret)' : JSON.stringify(value)

/** What Studio may have changed in the database, over what the file says. (`auth.email.enable_signup` is not in it: `auth.enable_signup` wins over that.) */
const OVERRIDES: Record<string, keyof AuthSettings> = {
  'auth.enable_signup': 'disableSignup',
  'auth.enable_anonymous_sign_ins': 'anonymousUsers',
  'auth.enable_manual_linking': 'manualLinking',
  'auth.minimum_password_length': 'minPasswordLength',
  'auth.email.enable_confirmations': 'autoconfirm',
  'auth.email.secure_email_change_enabled': 'secureEmailChange',
  'auth.email.secure_password_change': 'securePasswordChange',
  'auth.email.max_frequency': 'maxEmailFrequencySeconds',
  'auth.email.otp_length': 'otpLength',
  'auth.email.otp_expiry': 'otpExpirySeconds',
  'auth.sms.enable_signup': 'phoneEnabled',
  'auth.sms.enable_confirmations': 'smsAutoconfirm',
  'auth.sms.max_frequency': 'maxSmsFrequencySeconds',
  'auth.sms.otp_length': 'smsOtpLength',
  'auth.sms.otp_expiry': 'smsOtpExpirySeconds',
  'auth.mfa.max_enrolled_factors': 'maxEnrolledFactors',
  'auth.mfa.totp.enroll_enabled': 'totpEnrollEnabled',
  'auth.mfa.totp.verify_enabled': 'totpVerifyEnabled',
}
const TWILIO: Record<string, string> = { account_sid: 'accountSid', auth_token: 'authToken', message_service_sid: 'messageServiceSid' }

type Stored = Record<string, any>
const readStored = async (db: Database) => (await db.query<{ value: Stored }>(`select value from auth.config where key = 'settings'`)).rows[0]?.value

/** `stored` without what the file now decides. */
function withoutOverrides(stored: Stored, settings: Setting[]): Stored {
  const out = structuredClone(stored)
  for (const { path, value } of settings) {
    const [, group, kind, name] = path
    delete out[OVERRIDES[nameOf(path)] ?? '']
    if (group === 'external' && name === 'enabled' && out.disabledProviders) out.disabledProviders = out.disabledProviders.filter((p: string) => p !== kind)
    if (group === 'sms' && kind === 'twilio' && out.smsTwilio && TWILIO[name]) out.smsTwilio[TWILIO[name]] = ''
    // (the others in it are only there)
    if (group === 'sms' && kind === 'test_otp' && out.smsTestOtp) out.smsTestOtp[name] = String(value)
  }
  return out
}

const configPath = (dir: string) => join(dir, 'supabase', 'config.toml')
const beforePath = (dir: string) => join(stateDir(dir), 'config-before.json')
const readOr = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : null)

function replaceFile(file: string, text: string | null, mode?: number): void {
  if (text === null) return rmSync(file, { force: true })
  mkdirSync(join(file, '..'), { recursive: true })
  const partial = `${file}.${process.pid}.tmp`
  writeFileSync(partial, text, mode ? { mode } : {})
  renameSync(partial, file)
}

interface BucketRow {
  id: string
  public: boolean | null
  file_size_limit: string | number | null
  allowed_mime_types: string[] | null
}
interface Before {
  config: string | null
  secrets: string | null
  auth: Stored | null
  buckets: BucketRow[]
  tried?: boolean
}

/**
 * Called when a project starts. The first start with pushed settings may fail; the next one then takes the old settings back.
 * Returns what else has to be put back into the database, once that is open.
 */
export function beginWithPushedConfig(dir: string): Before | undefined {
  const text = readOr(beforePath(dir))
  if (!text) return undefined
  const before = JSON.parse(text) as Before
  if (!before.tried) {
    replaceFile(beforePath(dir), JSON.stringify({ ...before, tried: true }), 0o600)
    return undefined
  }
  replaceFile(configPath(dir), before.config)
  replaceFile(configSecretsFile(dir), before.secrets, 0o600)
  console.error('  \u26a0 The project did not start with the settings that were pushed, so it goes on with those from before.')
  return before
}
export const hasPushedConfig = (dir: string) => existsSync(beforePath(dir))
export const keepPushedConfig = (dir: string) => rmSync(beforePath(dir), { force: true })

/** Put back what the push changed in the database. */
export const restoreDatabase = (db: Database, { auth, buckets }: Pick<Before, 'auth' | 'buckets'>) =>
  db.engine.transaction(async (tx) => {
    if (auth) await tx.query(`update auth.config set value = $1::jsonb where key = 'settings'`, [JSON.stringify(auth)])
    for (const b of buckets) await tx.query('update storage.buckets set public = $2, file_size_limit = $3, allowed_mime_types = $4 where id = $1', [b.id, b.public, b.file_size_limit, b.allowed_mime_types])
  })

/** The texts of the project's mails that are files, by the table that names them. */
export function templatesOf(dir: string, root: Table): Record<string, string> {
  const out: Record<string, string> = {}
  for (const { path, value } of settingsIn(root)) if (isTemplate(path)) out[nameOf(path.slice(0, -1))] = readOr(resolve(dir, String(value))) ?? ''
  return out
}

const isValue = (v: unknown): v is Value => ['string', 'number', 'boolean'].includes(typeof v) || (Array.isArray(v) && v.every((x) => typeof x === 'string'))

export function isConfigPush(b: any): b is ConfigPush {
  return (
    typeof b?.apply === 'boolean' &&
    Array.isArray(b.settings) &&
    b.settings.every((s: any) => Array.isArray(s?.path) && s.path.length > 1 && s.path.every((k: unknown) => typeof k === 'string') && isShared(s.path) && isValue(s.value) && ![s.value].flat().some((v: unknown) => ENV_REF.test(String(v)))) &&
    isTable(b.templates) &&
    Object.entries(b.templates).every(([k, v]) => templatePath(k) && typeof v === 'string')
  )
}

/** Compare what was sent with what the project has (`now`), and with `apply` write it down. The caller starts the project again. */
export async function takeConfig(dir: string, ref: string, now: Table, db: Database, push: ConfigPush): Promise<ConfigPushResult> {
  const env = { ...process.env, ...configSecrets(dir) }
  const kept: string[] = []
  const fixed: Record<string, boolean> = {
    'auth.site_url': !!process.env.BUNBASE_SITE_URL,
    'auth.api_external_url': !!(process.env.BUNBASE_API_EXTERNAL_URL || process.env.GOTRUE_API_EXTERNAL_URL || process.env.API_EXTERNAL_URL),
  }
  const settings = push.settings.filter(({ path, value }) => {
    if (nameOf(path) === 'auth.email.enable_signup' && valueAt(now, ['auth', 'enable_signup']) !== value && !push.settings.some((s) => nameOf(s.path) === 'auth.enable_signup')) {
      kept.push('auth.email.enable_signup: auth.enable_signup decides it. Set that one')
      return false
    }
    const had = valueAt(now, path)
    if (had !== undefined && !isTable(had) && isSame(path, resolved(had, env), value)) return false
    if (!fixed[nameOf(path)]) return true
    kept.push(`${nameOf(path)}: the server decides it (in the manager, or its environment)`)
    return false
  })
  const has = templatesOf(dir, now)
  const templates = Object.entries(push.templates).filter(([table, text]) => has[table] !== text)
  const changes: Change[] = [
    ...settings.map(({ path, value }) => ({ name: nameOf(path), from: shown(path, valueAt(now, path)), to: shown(path, value)! })),
    ...templates.map(([table, text]) => ({ name: `${table}.content_path`, from: has[table] === undefined ? undefined : `(${has[table].length} characters)`, to: `(${text.length} characters)` })),
  ]
  if (!push.apply || !changes.length) return { changes, kept }

  const secrets = configSecrets(dir)
  const lines = settings.map(({ path, value }): Setting => {
    if (typeof value !== 'string' || shown(path, value) !== '(secret)') return { path, value }
    secrets[envName(path)] = value
    return { path, value: `env(${envName(path)})` }
  })
  for (const [table] of templates) lines.push({ path: [...table.split('.'), 'content_path'], value: templatePath(table)! })
  const old = readOr(configPath(dir))
  // an older place for this one, which would win
  const confirm = settings.find((s) => nameOf(s.path) === 'auth.email.enable_confirmations')
  if (confirm && old && valueAt(Bun.TOML.parse(old) as Table, ['auth', 'enable_confirmations']) !== undefined) lines.push({ path: ['auth', 'enable_confirmations'], value: confirm.value })
  const text = editToml(old ?? explainedConfig({ project_id: ref }), lines)

  const trial = mkdtempSync(join(tmpdir(), 'bunbase-config-'))
  try {
    replaceFile(configPath(trial), text)
    loadProjectConfig(trial, { ...process.env, ...secrets })
  } catch (e) {
    throw new ConfigError(`These settings do not work: ${(e as Error).message.replaceAll(trial, dir)}`)
  } finally {
    rmSync(trial, { recursive: true, force: true })
  }

  const stored = await readStored(db)
  const touched = settings.filter(({ path }) => path[0] === 'storage' && path[1] === 'buckets' && path.length === 4)
  const buckets = (await db.query<BucketRow>('select id, public, file_size_limit, allowed_mime_types from storage.buckets where id = any($1::text[])', [touched.map((s) => s.path[2])])).rows
  // as the file is read: what is not true is false, and what is not a size is none
  const after = buckets.map((b) => ({ ...b }))
  for (const { path, value } of touched) {
    const b = after.find((x) => x.id === path[2])
    if (!b) continue // the start makes it
    if (path[3] === 'public') b.public = value === true
    if (path[3] === 'file_size_limit') {
      const bytes = plain(path, value)
      if (!/^\d+$/.test(bytes)) throw new ConfigError(`${nameOf(path)} is not a size: ${JSON.stringify(value)}`)
      b.file_size_limit = bytes
    }
    if (path[3] === 'allowed_mime_types') b.allowed_mime_types = [value].flat().map(String)
  }
  replaceFile(beforePath(dir), JSON.stringify({ config: old, secrets: readOr(configSecretsFile(dir)), auth: stored ?? null, buckets } satisfies Before), 0o600)
  for (const [table, content] of templates) replaceFile(join(dir, templatePath(table)!), content)
  if (Object.keys(secrets).length) replaceFile(configSecretsFile(dir), `${JSON.stringify(secrets, null, 2)}\n`, 0o600)
  replaceFile(configPath(dir), text)
  await restoreDatabase(db, { auth: stored ? withoutOverrides(stored, settings) : null, buckets: after })
  return { changes, kept }
}
