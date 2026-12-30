/** Buckets as Supabase guards them: every bucket operation runs as the caller under the policies on storage.buckets. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { ALL_FILES, createTestEnv, type TestEnv } from './helpers.js'

const url = 'http://localhost:54321/storage/v1'

describe('bucket access', () => {
  let env: TestEnv
  let user: string
  const call = (method: string, path: string, key: string, body?: unknown) =>
    env.backend.fetch(
      new Request(`${url}/${path}`, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    )
  const code = async (res: Response) => ((await res.json()) as { code: string }).code

  beforeAll(async () => {
    env = await createTestEnv()
    const { data } = await env.supabase.auth.signUp({ email: 'buckets@example.com', password: 'password123' })
    user = data.session!.access_token
    await env.supabase.auth.signOut()
    await env.admin.storage.createBucket('open', { public: true })
    await env.admin.storage.createBucket('closed')
    await env.admin.storage.from('open').upload('a.txt', 'a')
  })
  afterAll(() => env.close())

  it('shows and changes nothing without a policy', async () => {
    for (const key of [env.backend.anonKey, user]) {
      expect(await (await call('GET', 'bucket', key)).json()).toEqual([])
      expect(await code(await call('GET', 'bucket/open', key))).toBe('NoSuchBucket')
      const denied = await call('POST', 'bucket', key, { name: 'mine' })
      expect(await denied.json()).toEqual({ statusCode: '403', error: 'Unauthorized', message: 'new row violates row-level security policy', code: 'AccessDenied' })
      expect(await code(await call('PUT', 'bucket/closed', key, { public: true }))).toBe('NoSuchBucket')
      expect(await code(await call('DELETE', 'bucket/closed', key))).toBe('NoSuchBucket')
      expect(await code(await call('POST', 'bucket/open/empty', key))).toBe('AccessDenied')
      expect(await code(await call('PUT', 'bucket/closed/lifecycle', key, { rules: [{ status: 'Enabled', filter: {}, noncurrentVersionExpiration: { noncurrentDays: 1 } }] }))).toBe('NoSuchBucket')
    }
    expect((await env.admin.storage.getBucket('closed')).data!.public).toBe(false)
    expect((await env.admin.storage.from('open').list()).data).toHaveLength(1)
  })

  it('keeps the files of a new project private, as Supabase does', async () => {
    expect((await env.backend.db.query(`select policyname from pg_policies where schemaname = 'storage'`)).rows).toEqual([])
    await env.admin.storage.from('closed').upload('b.txt', 'b')
    for (const key of [env.backend.anonKey, user]) for (const bucket of ['open', 'closed']) {
      const name = bucket === 'open' ? 'a.txt' : 'b.txt'
      expect(await (await call('POST', `object/list/${bucket}`, key, { prefix: '' })).json()).toEqual([])
      // (a public bucket's files need no policy to be read, only to be listed)
      const read = await call('GET', `object/${bucket}/${name}`, key)
      if (bucket === 'open') expect(await read.text()).toBe('a')
      else expect(await code(read)).toBe('NoSuchKey')
      expect(await code(await call('POST', `object/${bucket}/new.txt`, key, 'x'))).toBe('AccessDenied')
      expect(await (await call('DELETE', `object/${bucket}`, key, { prefixes: [name] })).json()).toEqual([])
      expect((await call('POST', `object/sign/${bucket}/${name}`, key, { expiresIn: 60 })).status).toBe(400)
    }
    // what needs no policy: the address of a public file, and one the server signed
    expect(await (await call('GET', 'object/public/open/a.txt', '')).text()).toBe('a')
    expect((await call('GET', 'object/public/closed/b.txt', '')).status).toBe(400)
    const { data } = await env.admin.storage.from('closed').createSignedUrl('b.txt', 60)
    expect(await (await env.backend.fetch(new Request(data!.signedUrl))).text()).toBe('b')
  })

  it('still serves public files to anyone and knows the limits of a bucket the caller cannot see', async () => {
    await env.backend.db.exec(`${ALL_FILES}; create policy public_files on storage.objects for select to anon using (bucket_id in (select bunbase.public_buckets()))`)
    expect((await call('GET', 'object/public/open/a.txt', '')).status).toBe(200)
    expect((await call('GET', 'object/open/a.txt', env.backend.anonKey)).status).toBe(200)
    expect((await env.supabase.storage.from('open').list()).data).toHaveLength(1)
    expect((await env.supabase.storage.from('closed').list()).data).toEqual([])
  })

  it('lets through what policies allow, and no more', async () => {
    await env.backend.db.exec(`
      create policy own_insert on storage.buckets for insert to authenticated with check (owner_id = auth.uid()::text);
    `)
    // may create without being able to see
    expect((await call('POST', 'bucket', user, { name: 'mine', public: false })).status).toBe(200)
    expect(await code(await call('GET', 'bucket/mine', user))).toBe('NoSuchBucket')
    await env.backend.db.exec(`
      create policy own_read on storage.buckets for select to authenticated using (owner_id = auth.uid()::text);
      create policy own_update on storage.buckets for update to authenticated using (owner_id = auth.uid()::text);
      create policy own_delete on storage.buckets for delete to authenticated using (owner_id = auth.uid()::text);
    `)
    expect(((await (await call('GET', 'bucket', user)).json()) as { id: string }[]).map((b) => b.id)).toEqual(['mine'])
    expect((await call('PUT', 'bucket/mine', user, { public: true })).status).toBe(200)
    expect(await code(await call('PUT', 'bucket/closed', user, { public: true }))).toBe('NoSuchBucket')
    expect(await code(await call('POST', 'bucket', user, { name: 'closed' }))).toBe('BucketAlreadyExists')

    // what the caller can't see still keeps the bucket from being deleted
    await env.backend.db.exec(`drop policy all_files on storage.objects`)
    await env.admin.storage.from('mine').upload('hidden.txt', 'x')
    expect(await code(await call('DELETE', 'bucket/mine', user))).toBe('ResourceNotEmpty')
    // emptying is for the service role alone, also where the caller sees objects but may not delete them
    await env.backend.db.exec(`create policy see_all on storage.objects for select to authenticated using (true)`)
    const refused = await call('POST', 'bucket/mine/empty', user)
    expect(await refused.json()).toMatchObject({ statusCode: '403', message: 'Access denied: Invalid role' })
    expect((await env.admin.storage.from('mine').list()).data).toHaveLength(1)
    await env.admin.storage.emptyBucket('mine')
    expect((await call('DELETE', 'bucket/mine', user)).status).toBe(200)
  })

  it('refuses names, limits and bodies Supabase refuses', async () => {
    const make = async (b: unknown) => code(await call('POST', 'bucket', env.backend.serviceRoleKey, b))
    expect(await make({ name: ' lead' })).toBe('InvalidBucketName')
    expect(await make({ name: 'x--table-s3' })).toBe('InvalidBucketName')
    expect(await make({ id: 'no-name' })).toBe('InvalidRequest')
    expect(await make({ name: 'm', allowed_mime_types: ['nonsense'] })).toBe('InvalidMimeType')
    expect(await code(await call('PUT', 'bucket/closed', env.backend.serviceRoleKey, {}))).toBe('InvalidRequest')
    // stored the way they are compared
    expect((await call('POST', 'bucket', env.backend.serviceRoleKey, { name: 'mimes', allowed_mime_types: ['Image/PNG; q=1', '', 'text/*'] })).status).toBe(200)
    expect((await env.admin.storage.getBucket('mimes')).data!.allowed_mime_types).toEqual(['image/png', 'text/*'])
  })

  it('leaves `type` out for Python clients that fail on it', async () => {
    const list = async (headers: Record<string, string>) => {
      const res = await env.backend.fetch(new Request(`${url}/bucket`, { headers: { apikey: env.backend.serviceRoleKey, ...headers } }))
      return ((await res.json()) as { type?: string }[])[0].type
    }
    expect(await list({})).toBe('STANDARD')
    expect(await list({ 'x-client-info': 'supabase-py/2.17.3' })).toBeUndefined()
    expect(await list({ 'x-client-info': 'supabase-py/2.18.0' })).toBe('STANDARD')
    expect(await list({ 'user-agent': 'supabase-py/storage3 v0.12.0' })).toBeUndefined()
  })
})

/** What the storage schema was before buckets had row security and objects had versions: put a fresh one back to that. */
const OLD_SCHEMA = `
  delete from storage.config where key = 'schema';
  drop trigger enforce_versioning_status_transition on storage.buckets;
  drop function storage.enforce_versioning_status_transition();
  drop trigger protect_bucket_lifecycle on storage.buckets;
  drop function storage.protect_bucket_lifecycle();
  alter table storage.buckets drop column versioning_status, drop column lifecycle_configuration, drop column lifecycle_configuration_generation;
  alter table storage.objects drop column archived_at, drop column is_delete_marker, drop column is_versioned;
  drop index storage.objects_bucket_id_name_version_key;
  alter table storage.objects add unique (bucket_id, name);
  alter table storage.buckets disable row level security;
  revoke all on storage.buckets from anon, authenticated;
  grant select on storage.buckets to anon, authenticated;
  grant all on storage.objects to anon, authenticated;
  drop function bunbase.public_buckets();
  create policy bunbase_authenticated_all on storage.objects for all to authenticated using (true) with check (true);
  create policy bunbase_public_read on storage.objects for select to anon using (bucket_id in (select id from storage.buckets where public));
`

describe('a project from before', () => {
  it('is brought over once, and what its migrations changed stays', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'storage-upgrade-'))
    const start = async (): Promise<BunbaseBackend> => {
      if (process.env.BUNBASE_TEST_ENGINE !== 'native') return createBackend({ dataDir: join(dir, 'pg') })
      const { createNativeEngine } = await import('../src/node/native/engine.js')
      return createBackend({ engine: await createNativeEngine({ dataDir: join(dir, 'pg') }) })
    }
    const anon = (b: BunbaseBackend) =>
      createClient('http://localhost:54321', b.anonKey, { auth: { persistSession: false }, global: { fetch: ((i, o) => b.fetch(new Request(i as string, o))) as typeof fetch } })
    let b = await start()
    try {
      await b.db.exec(OLD_SCHEMA)
      await b.db.exec(`insert into storage.buckets (id, name, public) values ('pub', 'pub', true), ('priv', 'priv', false);
        insert into storage.objects (bucket_id, name) values ('pub', 'a.txt'), ('priv', 'b.txt');`)
      expect((await b.db.queryAs({ role: 'anon', claims: { role: 'anon' } }, `select name from storage.objects`)).rows).toEqual([{ name: 'a.txt' }])
      await b.close()

      b = await start()
      expect((await anon(b).storage.listBuckets()).data).toEqual([])
      expect((await anon(b).storage.from('pub').list()).data).toHaveLength(1)
      expect((await anon(b).storage.from('priv').list()).data).toEqual([])
      const can = `select has_table_privilege('anon', 'storage.objects', 'truncate') as t, has_table_privilege('anon', 'storage.objects', 'insert') as i`
      expect((await b.db.query(can)).rows[0]).toEqual({ t: false, i: true })

      // a policy or grant taken away does not come back at the next start
      await b.db.exec(`drop policy bunbase_public_read on storage.objects; drop policy bunbase_authenticated_all on storage.objects;
        revoke insert on storage.objects from anon`)
      await b.close()
      b = await start()
      expect((await b.db.query(`select policyname from pg_policies where schemaname = 'storage'`)).rows).toEqual([])
      expect((await b.db.query(can)).rows[0]).toEqual({ t: false, i: false })
    } finally {
      await b.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})
