/** Object versioning and lifecycle rules, over the REST API and S3, with the files on disk checked too. */
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CreateBucketCommand,
  DeleteBucketLifecycleCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetBucketLifecycleConfigurationCommand,
  GetBucketVersioningCommand,
  GetObjectAttributesCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutBucketLifecycleConfigurationCommand,
  PutBucketVersioningCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { FsStorageDriver } from '../src/node/fs-driver.js'
import { serve, type RunningServer } from '../src/node/server.js'
import { SplitStorageDriver } from '../src/storage/storage-places.js'
import { MemoryStorageDriver } from '../src/storage/driver.js'
import { testEngine } from './helpers.js'

type Row = { name: string; version: string; archived_at: string | null; is_delete_marker: boolean; is_versioned: boolean }

let backend: BunbaseBackend
let server: RunningServer
let dir: string
let s3: S3Client
const url = 'http://localhost:54321/storage/v1'

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'storage-versions-'))
  backend = await createBackend({ engine: await testEngine(), storageDriver: new FsStorageDriver(dir) })
  server = await serve(backend, { port: 0 })
  s3 = new S3Client({ endpoint: `${server.url}/storage/v1/s3`, region: 'local', forcePathStyle: true, credentials: backend.s3! })
  await backend.db.exec(`create policy buckets_read on storage.buckets for select to authenticated using (true)`)
})
afterAll(async () => {
  s3.destroy()
  await server.close()
  await backend.close()
  rmSync(dir, { recursive: true, force: true })
})

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, key = backend.serviceRoleKey): Promise<{ status: number; json: any; text: string }> {
  const raw = typeof body === 'string'
  const res = await backend.fetch(
    new Request(`${url}/${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'content-type': raw ? 'text/plain' : 'application/json' }), ...headers },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    })
  )
  const text = await res.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, json, text }
}
const bucket = async (name: string, versioning_status = 'ENABLED') => expect((await call('POST', 'bucket', { name, versioning_status })).status).toBe(200)
const suspend = (name: string, versioning_status = 'SUSPENDED') => call('PUT', `bucket/${name}`, { versioning_status })
const put = async (path: string, text: string) => expect((await call('POST', `object/${path}`, text, { 'x-upsert': 'true' })).status).toBe(200)
const read = async (path: string, version?: string) => (await call('GET', `object/${path}${version ? `?versionId=${version}` : ''}`)).text
const versions = async (name: string): Promise<Row[]> => (await call('POST', `object/list-v2/${name}`, { noncurrentVersions: 'include', deleteMarkers: 'include' })).json.objects
/** the files a bucket has, under names and as versions */
const files = (name: string) => [join(dir, name), join(dir, '.bunbase-versions', name)].map((d) => (existsSync(d) ? readdirSync(d) : []))

describe('object versions', () => {
  it('keeps what a write replaces, and brings it back when the marker over it goes', async () => {
    await bucket('keep')
    await put('keep/a.txt', 'one')
    await put('keep/a.txt', 'two')
    const [two, one] = await versions('keep')
    expect([await read('keep/a.txt'), await read('keep/a.txt', one.version), await read('keep/a.txt', two.version)]).toEqual(['two', 'one', 'two'])
    expect((await call('POST', 'object/keep/a.txt', 'three')).json.statusCode).toBe('409')

    expect((await call('DELETE', 'object/keep/a.txt')).status).toBe(200)
    expect((await call('GET', 'object/keep/a.txt')).json.code).toBe('NoSuchKey')
    expect((await call('POST', 'object/list/keep', { prefix: '' })).json).toEqual([])
    const [marker] = await versions('keep')
    expect(marker).toMatchObject({ is_delete_marker: true, archived_at: null })
    expect((await call('GET', `object/keep/a.txt?versionId=${marker.version}`)).json.code).toBe('NoSuchKey')
    // nothing to see, but not empty
    expect((await call('DELETE', 'bucket/keep')).json.code).toBe('ResourceNotEmpty')

    expect((await call('DELETE', 'object/keep', { prefixes: [{ path: 'a.txt', versionId: marker.version }] })).json).toHaveLength(1)
    expect(await read('keep/a.txt')).toBe('two')
    expect((await call('DELETE', `object/keep/a.txt?versionId=${two.version}`)).status).toBe(200)
    expect(await read('keep/a.txt')).toBe('one')
    expect(files('keep')).toEqual([[], [one.version]])
    expect((await call('POST', 'bucket/keep/empty')).status).toBe(200)
    expect(files('keep')).toEqual([[], []])
    expect((await call('DELETE', 'bucket/keep')).status).toBe(200)
  })

  it('has one replaceable version while suspended, which keeps its place under the name', async () => {
    await bucket('pause', 'DISABLED')
    await put('pause/a.txt', 'before')
    expect((await suspend('pause')).json).toMatchObject({ code: 'InvalidParameter', message: 'Cannot transition bucket versioning status from DISABLED to SUSPENDED' })
    expect((await suspend('pause', 'ENABLED')).status).toBe(200)
    await put('pause/a.txt', 'kept')
    expect((await suspend('pause')).status).toBe(200)
    // takes the place of the one from before there were versions
    await put('pause/a.txt', 'loose')
    await put('pause/a.txt', 'loose again')
    const rows = await versions('pause')
    expect(rows.map((r) => r.is_versioned)).toEqual([false, true])
    expect([await read('pause/a.txt'), await read('pause/a.txt', rows[1].version)]).toEqual(['loose again', 'kept'])
    expect(files('pause')).toEqual([['a.txt'], [rows[1].version]])
    // a delete puts its marker there as well, and frees the file
    expect((await call('DELETE', 'object/pause/a.txt')).status).toBe(200)
    expect(files('pause')).toEqual([[], [rows[1].version]])
    expect((await suspend('pause', 'DISABLED')).status).toBe(400)
  })

  it('copies and moves the version it is told to', async () => {
    await bucket('from')
    await bucket('to', 'DISABLED')
    await put('from/a.txt', 'one')
    await put('from/a.txt', 'two')
    const [two, one] = await versions('from')
    const from = { bucketId: 'from', sourceKey: 'a.txt' }
    expect((await call('POST', 'object/copy', { ...from, sourceVersionId: one.version, destinationKey: 'c.txt' })).json).toMatchObject({ is_versioned: true, Key: 'from/c.txt' })
    expect(await read('from/c.txt')).toBe('one')
    // away: a marker stays behind, or with a version, nothing of it
    expect((await call('POST', 'object/move', { ...from, destinationBucket: 'to', destinationKey: 'm.txt' })).status).toBe(200)
    expect(await read('to/m.txt')).toBe('two')
    expect((await call('GET', 'object/from/a.txt')).json.code).toBe('NoSuchKey')
    expect((await call('POST', 'object/move', { ...from, sourceVersionId: one.version, destinationKey: 'back.txt' })).status).toBe(200)
    expect(await read('from/back.txt')).toBe('one')
    // an old version onto its own name is how one is restored
    expect((await call('POST', 'object/move', { ...from, sourceVersionId: two.version, destinationKey: 'a.txt' })).status).toBe(200)
    expect(await read('from/a.txt')).toBe('two')
    const rows = await versions('from')
    expect(rows.filter((r) => r.name === 'a.txt').map((r) => r.is_delete_marker)).toEqual([false, true])
    expect(files('from')[1].sort()).toEqual(rows.filter((r) => !r.is_delete_marker).map((r) => r.version).sort())
  })

  it('leaves everything to the policies on objects', async () => {
    await bucket('rls')
    await backend.db.exec(`create policy own_read on storage.objects for select to authenticated using (name like 'mine/%');
      create policy own_write on storage.objects for insert to authenticated with check (name like 'mine/%');
      create policy own_update on storage.objects for update to authenticated using (name like 'mine/%') with check (name like 'mine/%');
      create policy own_delete on storage.objects for delete to authenticated using (name like 'mine/%' and name not like '%/locked')`)
    const { data } = await createClient('http://localhost:54321', backend.anonKey, {
      auth: { persistSession: false },
      global: { fetch: ((i: string, o: RequestInit) => backend.fetch(new Request(i, o))) as typeof fetch },
    }).auth.signUp({ email: 'v@example.com', password: 'password123' })
    const key = data.session!.access_token
    const as = (method: string, path: string, body?: unknown) => call(method, path, body, { 'x-upsert': 'true' }, key)
    try {
      for (const name of ['mine/a', 'mine/locked']) for (const text of ['1', '2']) expect((await as('POST', `object/rls/${name}`, text)).status).toBe(200)
      await put('rls/theirs', 'x')
      const before = await versions('rls')
      expect((await as('POST', 'object/rls/theirs', 'y')).json.code).toBe('AccessDenied')
      expect((await as('DELETE', 'object/rls/theirs')).json.code).toBe('AccessDenied')
      expect((await as('DELETE', 'object/rls/mine/locked')).json.code).toBe('AccessDenied')
      expect((await as('DELETE', 'object/rls/nothing')).json.code).toBe('NoSuchKey')
      expect((await as('DELETE', 'object/rls', { prefixes: ['theirs', 'mine/locked', 'nothing'] })).json).toEqual([])
      // a move is a delete of the source as well
      expect((await as('POST', 'object/move', { bucketId: 'rls', sourceKey: 'mine/locked', destinationKey: 'mine/new' })).json.code).toBe('AccessDenied')
      const old = before.find((r) => r.name === 'mine/locked' && r.archived_at)!
      expect((await as('DELETE', `object/rls/mine/locked?versionId=${old.version}`)).json.code).toBe('AccessDenied')
      expect(await versions('rls')).toEqual(before)
      expect((await as('DELETE', 'object/rls/mine/a')).status).toBe(200)
      expect((await as('DELETE', 'object/rls/mine/never-there')).status).toBe(200)
      expect((await versions('rls')).filter((r) => r.is_delete_marker).map((r) => r.name)).toEqual(['mine/a', 'mine/never-there'])
    } finally {
      await backend.db.exec(`drop policy own_read on storage.objects; drop policy own_write on storage.objects;
        drop policy own_update on storage.objects; drop policy own_delete on storage.objects`)
    }
  })

  it('writes to one name one after the other, and loses none', async () => {
    await bucket('race')
    await Promise.all(Array.from({ length: 12 }, (_, i) => put('race/a.txt', `v${i}`)))
    const rows = await versions('race')
    expect(rows.filter((r) => r.archived_at === null)).toHaveLength(1)
    const texts = await Promise.all(rows.map((r) => read('race/a.txt', r.version)))
    expect(texts.sort()).toEqual(Array.from({ length: 12 }, (_, i) => `v${i}`).sort())
  })

  it('signs a URL for one version, and lists with the filters its first page had', async () => {
    await bucket('pinned')
    for (const text of ['one', 'two', 'three']) await put('pinned/a.txt', text)
    const [, two] = await versions('pinned')
    const { signedURL } = (await call('POST', 'object/sign/pinned/a.txt', { expiresIn: 60, versionId: two.version })).json
    expect(await (await backend.fetch(new Request(`${url}${signedURL}`))).text()).toBe('two')
    expect((await call('GET', `object/info/pinned/a.txt?versionId=${two.version}`)).json).toMatchObject({ version: two.version, is_versioned: true, archived_at: expect.any(String) })
    const page = (await call('POST', 'object/list-v2/pinned', { noncurrentVersions: 'only', limit: 1 })).json
    expect(page).toMatchObject({ hasNext: true, objects: [{ version: two.version }] })
    expect((await call('POST', 'object/list-v2/pinned', { cursor: page.nextCursor })).json.objects).toHaveLength(1)
    expect((await call('POST', 'object/list-v2/pinned', { cursor: page.nextCursor, noncurrentVersions: 'include' })).json.code).toBe('InvalidParameter')
  })

  it('counts every version against the quota', async () => {
    await bucket('full')
    await put('full/a.txt', 'x'.repeat(100))
    const quota = (method: string, body?: object) =>
      backend.fetch(new Request('http://localhost:54321/admin/v1/storage', { method, headers: { apikey: backend.serviceRoleKey, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }))
    const { used_bytes } = (await (await quota('GET')).json()) as { used_bytes: number }
    await quota('PUT', { quota_bytes: used_bytes + 50 })
    try {
      expect((await call('POST', 'object/full/a.txt', 'y'.repeat(100), { 'x-upsert': 'true' })).json.code).toBe('QuotaExceeded')
      expect(await read('full/a.txt')).toBe('x'.repeat(100))
      expect(await versions('full')).toHaveLength(1)
    } finally {
      await quota('PUT', { quota_bytes: null })
    }
  })

  it('keeps versions where the bucket keeps its files', async () => {
    const [local, cloud] = [new MemoryStorageDriver(), new MemoryStorageDriver()]
    const split = new SplitStorageDriver({ local, s3: cloud }, { default: 'local', buckets: { far: 's3' } })
    await split.put('.bunbase-versions/far/1', new Uint8Array([1]))
    await split.put('.bunbase-versions/near/1', new Uint8Array([1]))
    expect([await cloud.get('.bunbase-versions/far/1'), await cloud.get('.bunbase-versions/near/1')].map((b) => b !== null)).toEqual([true, false])
  })
})

describe('versions over S3', () => {
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.name)

  it('turns versioning on and off, and deletes with markers', async () => {
    const Bucket = 's3-versions'
    await s3.send(new CreateBucketCommand({ Bucket }))
    expect((await s3.send(new GetBucketVersioningCommand({ Bucket }))).Status).toBeUndefined()
    const set = (Status?: 'Enabled' | 'Suspended', MFADelete?: 'Enabled') => code(s3.send(new PutBucketVersioningCommand({ Bucket, VersioningConfiguration: { Status, MFADelete } })))
    expect(await set('Suspended')).toBe('InvalidParameter')
    expect(await set()).toBe('IllegalVersioningConfigurationException')
    expect(await set('Enabled', 'Enabled')).toBe('NotSupported')
    expect(await set('Enabled')).toBe('ok')
    expect((await s3.send(new GetBucketVersioningCommand({ Bucket }))).Status).toBe('Enabled')

    for (const Body of ['one', 'two']) await s3.send(new PutObjectCommand({ Bucket, Key: 'k', Body }))
    await s3.send(new PutObjectCommand({ Bucket, Key: 'j', Body: 'j' }))
    const [two] = (await versions(Bucket)).filter((r) => r.name === 'k')
    const attributes = await s3.send(new GetObjectAttributesCommand({ Bucket, Key: 'k', ObjectAttributes: ['ObjectSize', 'ETag'] }))
    expect(attributes).toMatchObject({ ObjectSize: 3, VersionId: two.version })
    // reading or deleting one version is for the REST API: never the current one instead
    expect(await code(s3.send(new GetObjectCommand({ Bucket, Key: 'k', VersionId: two.version })))).toBe('NotSupported')
    expect(await code(s3.send(new DeleteObjectCommand({ Bucket, Key: 'k', VersionId: two.version })))).toBe('NotSupported')
    expect(await code(s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: [{ Key: 'k', VersionId: two.version }] } })))).toBe('NotSupported')

    await s3.send(new DeleteObjectCommand({ Bucket, Key: 'k' }))
    await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: [{ Key: 'j' }] } }))
    expect((await s3.send(new ListObjectsV2Command({ Bucket }))).KeyCount).toBe(0)
    expect((await versions(Bucket)).map((r) => [r.name, r.is_delete_marker])).toEqual([['j', true], ['j', false], ['k', true], ['k', false], ['k', false]])
  })

  it('stores with If-None-Match: * only what is not there', async () => {
    const at = { Bucket: 's3-versions', Key: 'once' }
    const once = (Body: string) => code(s3.send(new PutObjectCommand({ ...at, Body, IfNoneMatch: '*' })))
    expect([await once('a'), await once('b')]).toEqual(['ok', 'PreconditionFailed'])
    await s3.send(new DeleteObjectCommand(at))
    expect(await once('c')).toBe('ok')
  })
})

describe('lifecycle rules', () => {
  it('delete what stopped being current long enough ago, and keep as many as they say', async () => {
    await bucket('old')
    for (const text of ['1', '2', '3', '4']) await put('old/a.txt', text)
    await put('old/gone.txt', 'x')
    await call('DELETE', 'object/old/gone.txt')
    const rule = { status: 'Enabled', filter: {}, noncurrentVersionExpiration: { noncurrentDays: 2, newerNoncurrentVersions: 1 } }
    const age = (days: number) => backend.db.query(`update storage.objects set archived_at = archived_at - make_interval(days => $1::int) where bucket_id = 'old'`, [days])
    // new rules are followed at once: wait for the round they start
    const apply = async (rules: object[], left: number) => {
      const set = await call('PUT', 'bucket/old/lifecycle', { rules })
      for (let i = 0; i < 100 && (await versions('old')).length !== left; i++) await Bun.sleep(20)
      await Bun.sleep(50)
      expect(await versions('old')).toHaveLength(left)
      return set
    }
    await age(1)
    const set = await apply([rule], 6)
    expect(set.json.rules[0]).toMatchObject({ ...rule, id: expect.stringMatching(/^rule-[0-9a-f]{64}$/) })
    await age(2)
    await apply([rule], 4)
    // the current one, and one behind it; a marker that is current stays, and so does the one version under it
    expect(await Promise.all((await versions('old')).filter((r) => r.name === 'a.txt').map((r) => read('old/a.txt', r.version)))).toEqual(['4', '3'])
    expect((await versions('old')).filter((r) => r.name === 'gone.txt').map((r) => r.is_delete_marker)).toEqual([true, false])
    expect(files('old')[1]).toHaveLength(3)

    await apply([{ ...rule, noncurrentVersionExpiration: { noncurrentDays: 2 } }, { ...rule, id: 'off', status: 'Disabled' }], 2)
    expect((await versions('old')).map((r) => [r.name, r.is_delete_marker])).toEqual([['a.txt', false], ['gone.txt', true]])
  })

  it('refuse what they can not do', async () => {
    const put = async (rule: object) => (await call('PUT', 'bucket/old/lifecycle', { rules: [{ status: 'Enabled', filter: {}, noncurrentVersionExpiration: { noncurrentDays: 1 }, ...rule }] })).json.code
    expect(await put({ filter: { prefix: 'a/' } })).toBe('InvalidParameter')
    expect(await put({ status: 'On' })).toBe('InvalidParameter')
    expect(await put({ noncurrentVersionExpiration: { noncurrentDays: 0 } })).toBe('InvalidParameter')
    expect(await put({ noncurrentVersionExpiration: { noncurrentDays: 1, newerNoncurrentVersions: 101 } })).toBe('InvalidParameter')
    expect(await put({ expiration: { days: 1 } })).toBe('InvalidParameter')
    expect(await put({ filter: { prefix: '' } })).toBeUndefined()
  })

  it('are the same ones over S3', async () => {
    const Bucket = 'old'
    const Rules = [{ ID: 'r', Status: 'Enabled' as const, Filter: {}, NoncurrentVersionExpiration: { NoncurrentDays: 30, NewerNoncurrentVersions: 2 } }]
    await s3.send(new PutBucketLifecycleConfigurationCommand({ Bucket, LifecycleConfiguration: { Rules } }))
    expect((await s3.send(new GetBucketLifecycleConfigurationCommand({ Bucket }))).Rules).toEqual(Rules)
    expect((await call('GET', 'bucket/old/lifecycle')).json).toEqual({ rules: [{ id: 'r', status: 'Enabled', filter: {}, noncurrentVersionExpiration: { noncurrentDays: 30, newerNoncurrentVersions: 2 } }] })
    const refused = s3.send(new PutBucketLifecycleConfigurationCommand({ Bucket, LifecycleConfiguration: { Rules: [{ ...Rules[0], Expiration: { Days: 1 } }] } }))
    expect(await refused.then(() => 'ok', (e) => e.name)).toBe('InvalidRequest')
    await s3.send(new DeleteBucketLifecycleCommand({ Bucket }))
    expect(await s3.send(new GetBucketLifecycleConfigurationCommand({ Bucket })).then(() => 'ok', (e) => e.name)).toBe('NoSuchLifecycleConfiguration')
  })

  it('can not be written past the API', async () => {
    await backend.db.exec(`create policy buckets_write on storage.buckets for update to authenticated using (true) with check (true); grant update on storage.buckets to authenticated`)
    const sql = `update storage.buckets set lifecycle_configuration = '{"rules":[{}]}', lifecycle_configuration_generation = gen_random_uuid() where id = 'old'`
    expect(await backend.db.queryAs({ role: 'authenticated', claims: { role: 'authenticated' } }, sql).then(() => 'ok', (e) => e.code)).toBe('42501')
    await backend.db.exec(`drop policy buckets_write on storage.buckets`)
  })
})
