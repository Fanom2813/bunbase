/**
 * The secret `bunbase start --prod` makes for a project: written once to .bunbase/jwt-secret and used from then on by
 * every command, so the API keys stay the same after a restart. A secret given by flag or environment goes before it.
 */
import { stateDir } from '../node/places.js'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from '../crypto.js'
import { ConfigError } from '../node/config-toml.js'
import { restoreFileOf } from '../node/native/dump.js'

const secretFile = (dir: string): string => join(stateDir(dir), 'jwt-secret')

/** Make the project's .bunbase folder, kept out of git: neither the secret nor the data belongs there. */
export function makeOwnFolder(dir: string): void {
  const ignore = join(stateDir(dir), '.gitignore')
  mkdirSync(dirname(ignore), { recursive: true })
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n')
}

/** The project's own secret, or undefined when it has none. */
export function readOwnSecret(dir: string): string | undefined {
  const file = secretFile(dir)
  if (!existsSync(file)) return undefined
  const secret = readFileSync(file, 'utf8').trim()
  if (secret.length < 32) throw new ConfigError(`${file} must hold a secret of at least 32 characters`)
  return secret
}

/**
 * Make the project's secret at its first production start.
 * @param dataDir where its database is. One with data was made with another secret, which its Vault and its users'
 *   sessions depend on, so that is for the user to decide.
 */
export function createOwnSecret(dir: string, dataDir: string): string {
  const file = secretFile(dir)
  const hasData = (existsSync(dataDir) && readdirSync(dataDir).length > 0) || existsSync(restoreFileOf(dir))
  if (hasData) {
    throw new ConfigError(
      `This project already has data, but no secret of its own yet.\n` +
        `    If you started it with a secret before, give the same one: BUNBASE_JWT_SECRET=<secret> bunbase start --prod\n` +
        `    If not, make one, then start again:\n` +
        `      (umask 077; openssl rand -hex 32 > '${file}')\n` +
        `    Users then have to sign in again, and secrets saved in Vault have to be entered again.`
    )
  }
  makeOwnFolder(dir)
  const secret = randomBytes(32).toHex()
  writeFileSync(file, `${secret}\n`, { mode: 0o600, flag: 'wx' })
  return secret
}
