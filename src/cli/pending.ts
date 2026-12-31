/**
 * Two things a person can forget after editing files by hand while the project runs: a migration that was never run,
 * and a `config.toml` change that was never pushed. Neither is applied by itself (on Supabase these need
 * `migration up` / `db push` and `stop` + `start`), so they are said out loud instead of staying silent.
 */
import { stateDir } from '../node/places.js'
import { existsSync, mkdirSync, readFileSync, watch, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadProjectConfig } from '../node/load-config.js'
import { loadSupabaseProject } from '../node/project.js'

/** Names of the migration files in supabase/migrations that the ledger does not have. */
export async function pendingMigrations(dir: string, applied: { name: string | null; version: string }[]): Promise<string[]> {
  const known = new Set(applied.flatMap((m) => [m.name, m.version]))
  const { migrations } = await loadSupabaseProject(dir, { enabled: false })
  return migrations.map((m) => m.name).filter((name) => !known.has(name) && !known.has(name.split('_')[0]!))
}

export function pendingMigrationsText(names: string[]): string {
  const shown = names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ')
  return `${names.length} migration${names.length === 1 ? ' is' : 's are'} not applied yet (${shown}): run \`bunbase migrate\` (\`bunbase db push\` for a linked project)`
}

/**
 * What the running project was started with, apart from [api] schemas and max_rows, which it reads again while serving.
 * Empty when the file cannot be read: nothing is claimed then.
 */
export function configFingerprint(dir: string): string {
  try {
    const { api: _live, ...rest } = loadProjectConfig(dir)
    return Bun.hash(JSON.stringify(rest, (_k, v) => (typeof v === 'function' ? undefined : v))).toString(36)
  } catch {
    return ''
  }
}

const seenFile = (dir: string) => join(stateDir(dir), 'config-at-start')

/** The server says what it started with, so `bunbase status` can compare it with the file as it is now. */
export function rememberConfig(dir: string): void {
  try {
    mkdirSync(stateDir(dir), { recursive: true })
    writeFileSync(seenFile(dir), configFingerprint(dir))
  } catch {
    // a read-only folder only loses the hint
  }
}

/** True when config.toml has changed since the server started, and the change is not one it applies by itself. */
export function configChanged(dir: string): boolean {
  try {
    const then = readFileSync(seenFile(dir), 'utf8')
    const now = configFingerprint(dir)
    return !!then && !!now && then !== now
  } catch {
    return false
  }
}

export const CONFIG_CHANGED_TEXT = 'config.toml has changes the running project does not have: run `bunbase config push` (or `bunbase stop`, then `bunbase start`)'

/** Says it once per change, while serving, when files in supabase/ were edited and nobody applied them. */
export function watchForgotten(dir: string, applied: () => Promise<{ name: string | null; version: string }[]>, say: (text: string) => void): void {
  const folder = join(dir, 'supabase')
  if (!existsSync(folder)) return
  let said = new Set<string>()
  let soon: ReturnType<typeof setTimeout> | undefined
  const check = async () => {
    const lines: string[] = []
    try {
      const names = await pendingMigrations(dir, await applied())
      if (names.length > 0) lines.push(pendingMigrationsText(names))
    } catch {
      // the ledger is not readable now: nothing to say
    }
    if (configChanged(dir)) lines.push(CONFIG_CHANGED_TEXT)
    for (const l of lines) if (!said.has(l)) say(`warning: ${l}`)
    said = new Set(lines)
  }
  // a file still being written is looked at once it has been quiet for a moment
  const onChange = (file: string | null) => {
    if (file && !/^(config\.toml|migrations([\\/].*)?)$/.test(file)) return
    clearTimeout(soon)
    soon = setTimeout(() => void check(), 1500)
  }
  try {
    const w = watch(folder, { recursive: true }, (_e, file) => onChange(file))
    w.unref()
    w.on('error', () => {})
  } catch {
    // watching is not possible here
  }
}
