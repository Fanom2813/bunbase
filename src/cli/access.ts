/**
 * What lets another program into a project: the access token, for `bunbase link` and coding assistants, and the password
 * of the database's port. Whoever has one of them can run code on this server, which the API keys do not allow.
 */
import { stateDir } from '../node/places.js'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from '../crypto.js'
import { makeOwnFolder } from './own-secret.js'

const read = (file: string): string | undefined => (existsSync(file) && readFileSync(file, 'utf8').trim()) || undefined

function readOrMake(dir: string, name: string, make: () => string): string {
  const file = join(stateDir(dir), name)
  const there = read(file)
  if (there) return there
  makeOwnFolder(dir)
  try {
    writeFileSync(file, `${make()}\n`, { mode: 0o600, flag: 'wx' })
  } catch (e) {
    // another process was first
    if ((e as { code?: string }).code !== 'EEXIST') throw e
  }
  return read(file)!
}

const TOKEN_FILE = 'access-token'

/** Read each time, so that deleting the file shuts out whoever had the token. A project nobody asked a token of has none. */
export const accessToken = (dir: string): string | undefined => read(join(stateDir(dir), TOKEN_FILE))
export const makeAccessToken = (dir: string): string => readOrMake(dir, TOKEN_FILE, () => `bbp_${randomBytes(24).toHex()}`)
export const databasePassword = (dir: string): string => readOrMake(dir, 'db-password', () => randomBytes(24).toHex())
