import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, expect, it } from 'bun:test'
import { serve, type RunningServer } from '../src/node/server.js'
import { createBackend, type BunbaseBackend } from '../src/index.js'

const MIGRATION = `
insert into storage.buckets (id, name, public) values ('docs', 'docs', false);
create policy "docs insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'docs' and (storage.foldername(name))[1] = (select auth.uid())::text);
`
let backend: BunbaseBackend
let server: RunningServer
const clients: SupabaseClient[] = []
beforeAll(async () => {
  backend = await createBackend({ migrations: [{ name: '20240101000000_docs', sql: MIGRATION }] })
  server = await serve(backend, { port: 0 })
})
afterAll(async () => {
  for (const c of clients) c.realtime.disconnect()
  await server.close()
  await backend.close()
})

it('a plain upload needs only an INSERT policy', async () => {
  const c = createClient(server.url, backend.anonKey, { auth: { persistSession: false } })
  clients.push(c)
  const u = (await c.auth.signUp({ email: `s-${Date.now()}@x.com`, password: 'password123' })).data
  const own = await c.storage.from('docs').upload(`${u.user!.id}/a.txt`, new Blob(['hi']))
  expect(own.error).toBeNull()
  const other = await c.storage.from('docs').upload(`someone-else/a.txt`, new Blob(['hi']))
  expect(other.error).not.toBeNull()
  const again = await c.storage.from('docs').upload(`${u.user!.id}/a.txt`, new Blob(['hi again']))
  expect(again.error).not.toBeNull() // a replacement is an UPDATE, which has no policy
})
