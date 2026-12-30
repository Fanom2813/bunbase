/**
 * The key that Vault encrypts its secrets with. On Supabase it is its own, kept apart from the database and from the JWT secret
 * (a self-hosted one sets VAULT_ENC_KEY). Here, in order: `BUNBASE_VAULT_KEY` (or `VAULT_ENC_KEY`), the file `.bunbase/vault-key`
 * (made with the project, readable by its owner only), or, for a project that already has data and no such file, the key
 * derived from the JWT secret as before, so secrets it stored can still be opened.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'

export function projectVaultKey(dir: string, dataDir: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const given = env.BUNBASE_VAULT_KEY || env.VAULT_ENC_KEY
  if (given) return given
  const file = join(dir, '.bunbase', 'vault-key')
  if (existsSync(file)) {
    const key = readFileSync(file, 'utf8').trim()
    if (key) return key
  }
  // a project with data from before has its secrets under the derived key; only a new one gets its own
  if (!dataDir || existsSync(dataDir)) return undefined
  const key = randomBytes(32).toString('hex')
  mkdirSync(join(dir, '.bunbase'), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, key, { mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
  } catch (e) {
    rmSync(tmp, { force: true })
    throw e
  }
  return key
}
