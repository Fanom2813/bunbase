/**
 * The key a project signs its users' tokens with when config.toml names none: ES256, as on Supabase. It is made the
 * first time a new project starts and kept in the database, encrypted with a key that comes from the JWT secret.
 */
import { createCipheriv, createDecipheriv, hkdfSync } from 'node:crypto'
import { randomBytes } from '../crypto.js'
import type { JWK } from 'jose'
import type { Database } from '../db/database.js'
import { generateSigningKey } from './signing.js'

const keyFor = (secret: string): Uint8Array => new Uint8Array(hkdfSync('sha256', secret, '', 'bunbase signing keys', 32))

function encrypt(text: string, secret: string): string {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', keyFor(secret), iv)
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')
}

/** null when it was encrypted with another secret */
function decrypt(stored: string, secret: string): string | null {
  const all = Buffer.from(stored, 'base64')
  try {
    const d = createDecipheriv('aes-256-gcm', keyFor(secret), all.subarray(0, 12), { authTagLength: 16 })
    d.setAuthTag(all.subarray(12, 28))
    return Buffer.concat([d.update(all.subarray(28)), d.final()]).toString('utf8')
  } catch {
    return null
  }
}

/**
 * This project's keys, or undefined for one that signs with the shared secret: it had users before it had a key, and
 * something may be checking their tokens with that secret. Call it before the migrations and the seed, which may add users.
 */
export async function projectSigningKeys(db: Database, secret: string): Promise<JWK[] | undefined> {
  if (db.engine.minimalBootstrap) return [await generateSigningKey()] // pg-mem keeps nothing anyway
  await db.engine.exec('create table if not exists bunbase.signing_keys (id int primary key default 1 check (id = 1), keys text not null)')
  const stored = (await db.engine.query<{ keys: string }>('select keys from bunbase.signing_keys')).rows[0]?.keys
  const known = stored && decrypt(stored, secret)
  if (known) return JSON.parse(known) as JWK[]
  if (!stored && (await db.engine.query('select 1 from auth.users limit 1')).rows.length > 0) return undefined
  // a new project, or a new JWT secret, which ends every session as it always did
  const keys = [await generateSigningKey()]
  await db.engine.query('insert into bunbase.signing_keys (keys) values ($1) on conflict (id) do update set keys = excluded.keys', [encrypt(JSON.stringify(keys), secret)])
  return keys
}
