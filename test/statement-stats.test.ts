import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { signJwt } from '../src/jwt.js'
import { BOOTSTRAP_SQL } from '../src/db/bootstrap.js'
import { testEngine } from './helpers.js'

/** pg_stat_statements, which Studio's Query Performance page shows, holds queries but never what a caller sent. */
const engine = await testEngine()
let backend: BunbaseBackend
beforeAll(async () => {
  if (engine) backend = await createBackend({ engine, jwtSecret: 's'.repeat(40), migrations: [{ name: '20260101000000_a', sql: 'create table things (id int primary key, note text); create function hello() returns text language sql as $$ select current_role::text $$;' }], log: () => {} })
}, 60_000)
afterAll(() => backend?.close())

describe.skipIf(!engine)('statement statistics', () => {
  const kept = async () => (await backend.db.query<{ query: string }>('select query from extensions.pg_stat_statements')).rows.map((r) => r.query)

  it('keep nothing private of a request', async () => {
    const token = await signJwt({ role: 'authenticated', sub: '00000000-0000-0000-0000-00000000beef', email: 'hush@example.com', exp: Math.floor(Date.now() / 1000) + 600 }, 's'.repeat(40))
    for (const key of [backend.anonKey, backend.serviceRoleKey, token]) {
      const db = createClient('http://localhost', key, { global: { fetch: (i, init) => backend.fetch(new Request(i, init)), headers: { 'x-mine': 'hush-header' } } })
      expect((await db.from('things').select()).error).toBeNull()
      expect((await db.from('things').upsert({ id: 1, note: 'hush-note' })).error).toBeNull()
      expect((await db.rpc('hello')).data).toBe(key === backend.anonKey ? 'anon' : key === token ? 'authenticated' : 'service_role')
      expect((await db.storage.listBuckets()).error).toBeNull()
    }
    const all = await kept()
    expect(all.some((q) => q.includes('"public"."things"'))).toBe(true)
    for (const word of ['hush', 'beef', token, backend.anonKey, backend.serviceRoleKey]) expect(all.filter((q) => q.includes(word))).toEqual([])
  })

  it('lose what an earlier version kept', async () => {
    await backend.db.exec(`begin; select set_config('role', 'anon', true), set_config('request.jwt.claims', 'old-secret', true), set_config('request.method', 'GET', true); commit`)
    expect((await kept()).some((q) => q.includes('old-secret'))).toBe(true)
    await backend.db.exec(BOOTSTRAP_SQL[0])
    expect((await kept()).some((q) => q.includes('old-secret'))).toBe(false)
  })
})
