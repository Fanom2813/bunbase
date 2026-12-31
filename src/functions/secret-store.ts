/**
 * The secrets saved from Studio's Edge Functions > Secrets, or with `bunbase secrets set` (as on Supabase, they stay until
 * deleted, restarts included). One JSON file in `.bunbase/`, readable by its owner only, written whole and moved into place.
 * What was saved wins over `[edge_runtime.secrets]` and `supabase/functions/.env`, so what was done last is what runs; and a
 * name that was deleted stays deleted, even when one of those files still has it (`removed`) until it is set again.
 */
import { stateDir } from '../node/places.js'
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeOwnFolder } from '../cli/own-secret.js'

const fileOf = (dir: string) => join(stateDir(dir), 'function-secrets.json')

export interface StoredSecrets {
  set: Record<string, string>
  removed: string[]
}

export function loadStored(dir: string): StoredSecrets {
  try {
    const raw = JSON.parse(readFileSync(fileOf(dir), 'utf8')) as Record<string, unknown>
    const strings = (o: unknown) => Object.fromEntries(Object.entries((o ?? {}) as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'))
    // the first version of the file was the bare map of names and values
    if (raw.version === 1) return { set: strings(raw.set), removed: Array.isArray(raw.removed) ? raw.removed.filter((n): n is string => typeof n === 'string') : [] }
    return { set: strings(raw), removed: [] }
  } catch {
    return { set: {}, removed: [] }
  }
}

export const loadStoredSecrets = (dir: string): Record<string, string> => loadStored(dir).set

/** What the functions get: the files' values, then what was saved, less what was deleted. */
export function withStored(dir: string, fromFiles: Record<string, string>): Record<string, string> {
  const { set, removed } = loadStored(dir)
  const env = { ...fromFiles, ...set }
  for (const name of removed) delete env[name]
  return env
}

export function saveStoredSecrets(dir: string, change: { set?: Record<string, string>; remove?: string[] }): StoredSecrets {
  const now = loadStored(dir)
  Object.assign(now.set, change.set)
  const removed = new Set(now.removed)
  for (const name of Object.keys(change.set ?? {})) removed.delete(name)
  for (const name of change.remove ?? []) {
    delete now.set[name]
    removed.add(name)
  }
  now.removed = [...removed]
  makeOwnFolder(dir) // with its .gitignore: the file is not for git
  const file = fileOf(dir)
  const tmp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify({ version: 1, ...now }), { mode: 0o600, flag: 'w' })
    chmodSync(tmp, 0o600)
    renameSync(tmp, file)
  } catch (e) {
    if (existsSync(tmp)) rmSync(tmp, { force: true })
    throw e
  }
  return now
}
