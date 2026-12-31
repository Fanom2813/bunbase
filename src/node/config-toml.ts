/**
 * Reads supabase/config.toml with `Bun.TOML` into the table tree the loaders
 * (auth, api, storage, functions, oauth) share, resolving `env(VAR)` strings
 * against process.env (or a provided env).
 */
import { stateDir } from './places.js'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** A parsed table: its scalar/array values plus nested child tables. */
export interface ConfigTable {
  /** scalar and array values declared directly under this table, by key */
  values: Map<string, string | string[]>
  /** nested child tables, by their (single, undotted) segment name */
  children: Map<string, ConfigTable>
}

function emptyTable(): ConfigTable {
  return { values: new Map(), children: new Map() }
}

/** A mistake in the user's config file: the message is all they need, not a stack trace. */
export class ConfigError extends Error {}

/** Variables of the terminal the project was started from (`bunbase start`), which its settings name: another one may not have them. */
export const startEnvFile = (projectDir: string): string => join(stateDir(projectDir), 'env.json')
export function startedWith(projectDir: string): Record<string, string> {
  const file = startEnvFile(projectDir)
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>) : {}
}

/** The secrets that `bunbase config push` sent here, by the names config.toml reads them under. */
export const configSecretsFile = (projectDir: string): string => join(stateDir(projectDir), 'config-secrets.json')
export function configSecrets(projectDir: string): Record<string, string> {
  const file = configSecretsFile(projectDir)
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>) : {}
}

/**
 * Parse config.toml at `projectDir/supabase/config.toml`; empty root if absent/unreadable.
 *
 * @throws if the file is not valid TOML, as the Supabase CLI does
 */
export function loadConfigToml(projectDir: string, env: NodeJS.ProcessEnv = process.env): ConfigTable {
  env = { ...startedWith(projectDir), ...env, ...configSecrets(projectDir) }
  const path = join(projectDir, 'supabase', 'config.toml')
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return emptyTable()
  }
  try {
    return parseConfigToml(text, env)
  } catch (e) {
    throw new ConfigError(`${path} is not valid TOML: ${(e as Error).message}`)
  }
}

/** Parse TOML `text` into a table tree, resolving `env(VAR)` references. */
export function parseConfigToml(text: string, env: NodeJS.ProcessEnv = process.env): ConfigTable {
  return toTable(Bun.TOML.parse(text) as Record<string, unknown>, env)
}

function toTable(obj: Record<string, unknown>, env: NodeJS.ProcessEnv): ConfigTable {
  const table = emptyTable()
  for (const [key, value] of Object.entries(obj)) {
    if (Array.isArray(value)) {
      const items = value.map((v) => resolveScalar(v, env)).filter((v): v is string => v !== undefined && v !== '')
      table.values.set(key, items)
    } else if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
      table.children.set(key, toTable(value as Record<string, unknown>, env))
    } else {
      const v = resolveScalar(value, env)
      if (v !== undefined) table.values.set(key, v)
    }
  }
  return table
}

/** A scalar as a string, with an `env(VAR)` reference expanded to its value. */
function resolveScalar(value: unknown, env: NodeJS.ProcessEnv): string | undefined {
  const v = String(value).trim()
  const m = v.match(/^env\(\s*"?([A-Za-z0-9_]+)"?\s*\)$/)
  return m ? env[m[1]] : v
}

// ── typed accessors ───────────────────────────────────────────────────────

/** Child table at a dotted path, or undefined if any segment is missing. */
export function tableAt(root: ConfigTable, path: string): ConfigTable | undefined {
  let t: ConfigTable | undefined = root
  for (const key of path.split('.')) {
    t = t?.children.get(key)
    if (!t) return undefined
  }
  return t
}

/** String value at `key`, or undefined if absent, empty, or an array. */
export function getString(table: ConfigTable | undefined, key: string): string | undefined {
  const v = table?.values.get(key)
  return typeof v === 'string' && v !== '' ? v : undefined
}

/** Boolean value at `key`, or undefined if absent or not exactly true/false. */
export function getBool(table: ConfigTable | undefined, key: string): boolean | undefined {
  const v = table?.values.get(key)
  if (v === 'true') return true
  if (v === 'false') return false
  return undefined
}

/** Integer value at `key` (base 10), or undefined if absent or unparseable. */
export function getInt(table: ConfigTable | undefined, key: string): number | undefined {
  const v = table?.values.get(key)
  if (typeof v !== 'string') return undefined
  const n = parseInt(v, 10)
  return Number.isFinite(n) ? n : undefined
}

/** String-array value at `key`, or undefined if absent or a scalar. */
export function getStringArray(table: ConfigTable | undefined, key: string): string[] | undefined {
  const v = table?.values.get(key)
  return Array.isArray(v) ? v : undefined
}

/**
 * Parse a Go duration to seconds: a single unit ("1m", "24h", "10s") or the
 * compound form Supabase itself writes ("1m0s", "24h0m0s").
 *
 * The compound form matters - it is what lands in the file when Supabase
 * generates it - and reading only the first unit turns "1m0s" into 1 second
 * and "24h0m0s" into 24, quietly shortening a window by orders of magnitude.
 *
 * Returns undefined if absent or malformed.
 */
export function getDurationSeconds(table: ConfigTable | undefined, key: string): number | undefined {
  const v = table?.values.get(key)
  if (typeof v !== 'string') return undefined
  const text = v.trim()
  if (/^(\d+\s*[hms]\s*)+$/i.test(text)) {
    let total = 0
    for (const [, digits, unit] of text.matchAll(/(\d+)\s*([hms])/gi)) {
      const n = parseInt(digits, 10)
      total += unit.toLowerCase() === 'h' ? n * 3600 : unit.toLowerCase() === 'm' ? n * 60 : n
    }
    return total
  }
  const n = parseInt(text, 10)
  return Number.isFinite(n) ? n : undefined
}

/**
 * Parse a Supabase byte-size string ("50MiB", "5MB", "500KB") to bytes.
 * Returns undefined if absent or malformed.
 */
export function getByteSize(table: ConfigTable | undefined, key: string): number | undefined {
  const v = table?.values.get(key)
  if (typeof v !== 'string') return undefined
  const m = v.trim().match(/^(\d+(?:\.\d+)?)\s*(b|kb|kib|mb|mib|gb|gib)?$/i)
  if (!m) return undefined
  const n = parseFloat(m[1])
  const unit = (m[2] ?? 'b').toLowerCase()
  const mult: Record<string, number> = {
    b: 1,
    kb: 1000,
    kib: 1024,
    mb: 1000 * 1000,
    mib: 1024 * 1024,
    gb: 1000 * 1000 * 1000,
    gib: 1024 * 1024 * 1024,
  }
  return Math.round(n * (mult[unit] ?? 1))
}
