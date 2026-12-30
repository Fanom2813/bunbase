/** Bun checks imported hashes itself, so these run under Bun: bun test ./test/password-import.test.ts */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createBackend, type BunbaseBackend } from '../src/index.js'

const { password } = (globalThis as any).Bun
let backend: BunbaseBackend
let admin: SupabaseClient
let anon: SupabaseClient
let sql: string[] = []

beforeAll(async () => {
  backend = await createBackend({})
  const opts = {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: ((i: any, init: any) => backend.fetch(new Request(i, init))) as typeof fetch },
  }
  admin = createClient('http://localhost:54321', backend.serviceRoleKey, opts)
  anon = createClient('http://localhost:54321', backend.anonKey, opts)
  const query = backend.db.engine.query.bind(backend.db.engine)
  backend.db.engine.query = ((text: string, params?: unknown[]) => (sql.push(text), query(text, params))) as any
}, 60_000)
afterAll(() => backend.close())

const create = (attrs: Record<string, unknown>) => admin.auth.admin.createUser({ email_confirm: true, ...attrs } as any)
const signIn = async (email: string, pw: string) => (await anon.auth.signInWithPassword({ email, password: pw })).error?.code ?? 'ok'
const stored = async (email: string) =>
  ((await backend.db.query(`select encrypted_password h from auth.users where email = $1`, [email])).rows[0] as { h: string }).h

describe('password_hash', () => {
  it.each([
    ['bcrypt', { algorithm: 'bcrypt', cost: 10 }],
    ['argon2id', { algorithm: 'argon2id', memoryCost: 1024, timeCost: 2 }],
    ['argon2i', { algorithm: 'argon2i', memoryCost: 1024, timeCost: 2 }],
  ])('signs in a user imported with %s, without hashing in the database', async (name, options) => {
    const email = `${name}@example.com`
    const hash = await password.hash('old secret', options)
    expect((await create({ email, password_hash: hash })).error).toBeNull()
    expect(await signIn(email, 'wrong')).toBe('invalid_credentials')
    expect(await signIn(email, '')).not.toBe('ok')
    expect(await stored(email)).toBe(hash)
    sql = []
    expect(await signIn(email, 'old secret')).toBe('ok')
    expect(sql.filter((q) => q.includes('crypt('))).toEqual([])
    expect(await stored(email)).toBe(hash)
    expect(await signIn(email, 'old secret')).toBe('ok')
  })

  it('reads the first 72 bytes of a long bcrypt password, as Supabase does', async () => {
    const long = 'é'.repeat(50) // 100 bytes
    const hash = ((await backend.db.query(`select extensions.crypt($1, extensions.gen_salt('bf', 6)) h`, [long])).rows[0] as any).h
    await create({ email: 'long@example.com', password_hash: hash })
    expect(await signIn('long@example.com', 'é'.repeat(35))).toBe('invalid_credentials')
    expect(await signIn('long@example.com', long)).toBe('ok')
  })

  it('works when updating a user', async () => {
    const { data } = await create({ email: 'upd@example.com', password: 'first-pass' })
    const password_hash = await password.hash('second-pass', { algorithm: 'bcrypt', cost: 6 })
    expect((await admin.auth.admin.updateUserById(data.user!.id, { password_hash } as any)).error).toBeNull()
    expect(await signIn('upd@example.com', 'first-pass')).toBe('invalid_credentials')
    expect(await signIn('upd@example.com', 'second-pass')).toBe('ok')
  })

  it('refuses an unknown hash, and a hash together with a password', async () => {
    for (const password_hash of ['hunter2', '$2a$10$short', '$1$abc$def', 'pbkdf2$1$00$00', 5]) {
      expect((await create({ email: 'bad@example.com', password_hash })).error?.status).toBe(400)
    }
    const hash = await password.hash('x', { algorithm: 'bcrypt', cost: 4 })
    expect((await create({ email: 'bad@example.com', password: 'secret123', password_hash: hash })).error?.message).toBe(
      'Only a password or a password hash should be provided'
    )
  })
})

describe('user id', () => {
  it('keeps the id the user had before', async () => {
    const id = '7b1f0c52-3c1e-4a0f-9d54-0f3f2f1a9e11'
    const { data, error } = await create({ id, email: 'id@example.com', password: 'secret123' })
    expect([error, data.user?.id]).toEqual([null, id])
    expect((await create({ id: 'nope', email: 'id2@example.com' })).error?.status).toBe(400)
    expect((await create({ id, email: 'id3@example.com' })).error).not.toBeNull()
    expect((await create({ email: 'id4@example.com' })).data.user?.id).toMatch(/^[0-9a-f-]{36}$/)
  })
})
