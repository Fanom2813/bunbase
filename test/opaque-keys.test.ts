import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createClient } from '@supabase/supabase-js'
import { createBackend, deriveOpaqueKeys, type BunbaseBackend } from '../src/index.js'
import { serve, type RunningServer } from '../src/node/server.js'
import { testEngine } from './helpers.js'

/** `sb_publishable_…` and `sb_secret_…` in place of the anon and service_role keys. */
const SECRET = 'opaque-keys-secret-with-at-least-32-characters'
let backend: BunbaseBackend
let server: RunningServer
beforeAll(async () => {
  backend = await createBackend({
    engine: await testEngine(), jwtSecret: SECRET, log: () => {}, authSettings: { autoconfirm: true }, buckets: [{ id: 'b', public: false }],
    functions: { who: async (req) => Response.json({ authorization: req.headers.get('authorization') }) },
    migrations: [{ name: '20260101000000_k', sql: `create table notes (id int primary key, owner uuid default auth.uid()); alter table notes enable row level security; insert into notes values (1, null);
      create policy own on notes for all to authenticated using (owner = auth.uid()) with check (true);` }],
  })
  server = await serve(backend, { port: 0 })
}, 60_000)
afterAll(async () => {
  await server.close()
  await backend.close()
})
const client = (key: string) => createClient(server.url, key, { auth: { persistSession: false, autoRefreshToken: false } })

describe('new-style API keys', () => {
  it('are the same at every start, and give nothing away', () => {
    expect(deriveOpaqueKeys(SECRET)).toEqual({ publishableKey: backend.publishableKey, secretKey: backend.secretKey })
    expect(backend.publishableKey).toMatch(/^sb_publishable_[\w-]{22}_[\w-]{8}$/)
    expect(backend.secretKey).toMatch(/^sb_secret_[\w-]{22}_[\w-]{8}$/)
    expect(deriveOpaqueKeys('another-secret-with-at-least-32-characters').secretKey).not.toBe(backend.secretKey)
  })

  it('work for the database, users, files, functions and realtime', async () => {
    const [pub, admin] = [client(backend.publishableKey), client(backend.secretKey)]
    expect((await pub.from('notes').select()).data).toEqual([])
    expect((await admin.from('notes').select('id')).data).toEqual([{ id: 1 }])
    expect((await pub.auth.admin.listUsers()).error).not.toBeNull()
    expect((await admin.auth.admin.listUsers()).error).toBeNull()
    // a signed-in user's own token is left as it is
    expect((await pub.auth.signUp({ email: 'a@example.com', password: 'password123' })).error).toBeNull()
    expect((await pub.from('notes').insert({ id: 2 }).select('id')).data).toEqual([{ id: 2 }])
    expect((await admin.storage.from('b').upload('x.txt', 'hi')).error).toBeNull()
    expect((await client(backend.publishableKey).storage.from('b').upload('y.txt', 'hi')).error).not.toBeNull()
    const seen = await client(backend.publishableKey).functions.invoke('who')
    // (a function is handed the token that was checked)
    expect(seen.data).toEqual({ authorization: `Bearer ${backend.anonKey}` })
    const live = client(backend.publishableKey)
    expect(await new Promise((r) => live.channel('room').subscribe(r))).toBe('SUBSCRIBED')
    await live.removeAllChannels()
  })

  it('are refused when they are not ours', async () => {
    const wrong = `${backend.secretKey.slice(0, -1)}!`
    for (const path of ['rest/v1/notes', 'auth/v1/settings', 'storage/v1/bucket', 'auth/v1/admin/users']) {
      expect((await fetch(`${server.url}/${path}`, { headers: { apikey: wrong } })).status, path).toBe(401)
      expect((await fetch(`${server.url}/${path}`, { headers: { apikey: backend.anonKey, authorization: `Bearer ${wrong}` } })).status, path).not.toBe(500)
    }
    // the bearer token does not lift the key above what it is
    const mixed = await fetch(`${server.url}/auth/v1/admin/users`, { headers: { apikey: backend.publishableKey, authorization: `Bearer ${wrong}` } })
    expect(mixed.status).toBe(403)
  })
})
