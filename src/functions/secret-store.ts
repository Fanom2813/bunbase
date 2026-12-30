/**
 * The secrets saved from Studio's Edge Functions > Secrets (as on Supabase, they stay until deleted, restarts included).
 * One JSON file in `.bunbase/`, readable by its owner only, written whole and moved into place. They win over
 * `[edge_runtime.secrets]` and `supabase/functions/.env`, so what was saved last is what runs.
 */
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeOwnFolder } from '../cli/own-secret.js'

const fileOf = (dir: string) => join(dir, '.bunbase', 'function-secrets.json')

export function loadStoredSecrets(dir: string): Record<string, string> {
  try {
    const raw = JSON.parse(readFileSync(fileOf(dir), 'utf8')) as Record<string, unknown>
    return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string'))
  } catch {
    return {}
  }
}

export function saveStoredSecrets(dir: string, change: { set?: Record<string, string>; remove?: string[] }): Record<string, string> {
  const now = { ...loadStoredSecrets(dir), ...change.set }
  for (const name of change.remove ?? []) delete now[name]
  makeOwnFolder(dir) // with its .gitignore: the file is not for git
  const file = fileOf(dir)
  const tmp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(now), { mode: 0o600, flag: 'w' })
    chmodSync(tmp, 0o600)
    renameSync(tmp, file)
  } catch (e) {
    if (existsSync(tmp)) rmSync(tmp, { force: true })
    throw e
  }
  return now
}
