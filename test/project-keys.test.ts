import { createClient } from '@supabase/supabase-js'
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import type { BackendConfig } from '../src/types.js'

const SECRET = 'a-secret-of-this-test-with-32-characters'
const dir = mkdtempSync(join(tmpdir(), 'bunbase-keys-'))
let backend: BunbaseBackend | undefined
let n = 0
const start = async (dataDir: string, config: BackendConfig = {}): Promise<BunbaseBackend> => {
  await backend?.close()
  return (backend = await createBackend({ dataDir, jwtSecret: SECRET, authSettings: { autoconfirm: true }, log: () => {}, ...config }))
}
const fresh = (): string => join(dir, `db${n++}`)
const jwks = async (): Promise<{ kid: string }[]> => (await (await backend!.fetch(new Request('http://localhost/auth/v1/.well-known/jwks.json'))).json()).keys
const header = (token: string) => JSON.parse(atob(token.split('.')[0]))
async function signUp(email = 'a@example.com') {
  const b = backend!
  const client = createClient('http://localhost', b.anonKey, { auth: { persistSession: false }, global: { fetch: (i, init) => b.fetch(new Request(i, init)) } })
  const { data, error } = await client.auth.signUp({ email, password: 'password123' })
  expect(error).toBeNull()
  return { client, session: data.session! }
}
afterEach(async () => {
  await backend?.close()
  backend = undefined
})
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))

describe("jwtSigningKeys: 'auto'", () => {
  it('gives a new project an ES256 key, even when its seed adds users, and keeps it', async () => {
    const db = fresh()
    await start(db, { jwtSigningKeys: 'auto', seedSql: `insert into auth.users (id, email) values (gen_random_uuid(), 'seed@example.com')` })
    const [key] = await jwks()
    const { client, session } = await signUp()
    expect(header(session.access_token)).toEqual({ alg: 'ES256', typ: 'JWT', kid: key.kid })
    expect((await client.auth.getClaims()).data?.claims.sub).toBe(session.user.id)
    // what is stored is not the key itself
    const { keys } = (await backend!.db.engine.query<{ keys: string }>('select keys from bunbase.signing_keys')).rows[0]
    expect(keys + Buffer.from(keys, 'base64').toString('latin1')).not.toContain('"d"')
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const { rows } = await backend!.db.engine.query<{ ok: boolean }>(`select has_schema_privilege($1, 'bunbase', 'usage') and has_table_privilege($1, 'bunbase.signing_keys', 'select') as ok`, [role])
      expect([role, rows[0].ok]).toEqual([role, false])
    }

    await start(db, { jwtSigningKeys: 'auto' })
    expect(await jwks()).toEqual([key] as never)
    const me = await backend!.fetch(new Request('http://localhost/auth/v1/user', { headers: { apikey: backend!.anonKey, authorization: `Bearer ${session.access_token}` } }))
    expect(me.status).toBe(200)

    // another secret ends the sessions, as it did when that secret signed them
    await start(db, { jwtSigningKeys: 'auto', jwtSecret: `${SECRET}-2` })
    expect((await jwks())[0].kid).not.toBe(key.kid)
  }, 60_000)

  it('leaves a project that has users as it is', async () => {
    const db = fresh()
    await start(db)
    await signUp()
    await start(db, { jwtSigningKeys: 'auto' })
    expect(await jwks()).toEqual([])
    expect(header((await signUp('b@example.com')).session.access_token).alg).toBe('HS256')
  }, 60_000)
})
