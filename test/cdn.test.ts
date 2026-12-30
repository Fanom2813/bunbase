import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { testEngine } from './helpers.js'

/** Cloudflare as its documentation describes it: caches what the origin allows, by URL, and purges by tag. */
let origin: (req: Request) => Promise<Response>
const kept = new Map<string, { body: Uint8Array; headers: Headers; tags: string[] }>()
const purged: { tags: string[] }[] = []
const told: { auth: string | null; body: Record<string, unknown> }[] = []
let refuse = 0
const cloudflare = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === '/own/purge') {
      told.push({ auth: req.headers.get('authorization'), body: (await req.json()) as Record<string, unknown> })
      return new Response('ok')
    }
    if (url.pathname === '/api/zones/zone1/purge_cache') {
      if (req.headers.get('authorization') !== 'Bearer token1') return new Response('no', { status: 403 })
      if (refuse > 0) return refuse--, new Response('slow down', { status: 429, headers: { 'retry-after': '1' } })
      const { tags } = (await req.json()) as { tags: string[] }
      purged.push({ tags })
      for (const [k, v] of kept) if (v.tags.some((t) => tags.includes(t))) kept.delete(k)
      return Response.json({ success: true })
    }
    const hit = kept.get(req.url)
    if (hit) return new Response(hit.body as Uint8Array<ArrayBuffer>, { headers: { ...Object.fromEntries(hit.headers), 'cf-cache-status': 'HIT' } })
    const res = await origin(req)
    const [body, headers] = [await res.bytes(), new Headers(res.headers)]
    const tags = headers.get('cache-tag')?.split(',') ?? []
    if (req.method === 'GET' && /max-age=[1-9]/.test(headers.get('cloudflare-cdn-cache-control') ?? '')) kept.set(req.url, { body, headers, tags })
    headers.set('cf-cache-status', 'MISS')
    return new Response(body as Uint8Array<ArrayBuffer>, { status: res.status, headers })
  },
})
const cdn = { cloudflare: { zoneId: 'zone1', apiToken: 'token1', apiUrl: `${cloudflare.url.origin}/api` }, againMs: 600_000 }
const through = async (path: string, headers = {}) => {
  const res = await fetch(`${cloudflare.url.origin}/storage/v1/${path}`, { headers })
  return { status: res.status, cache: res.headers.get('cf-cache-status'), text: await res.text(), edge: res.headers.get('cloudflare-cdn-cache-control') }
}
const until = async (what: () => unknown) => {
  for (let i = 0; i < 100; i++) {
    if (await what()) return
    await Bun.sleep(100)
  }
  throw new Error(`still not: ${what}`)
}

let backend: BunbaseBackend
let admin: ReturnType<typeof createClient>['storage']
const attach = (b: BunbaseBackend) => {
  backend = b
  origin = (req) => b.fetch(new Request(req.url, req))
  const client = (key: string) => createClient('http://localhost', key, { auth: { persistSession: false }, global: { fetch: (i, init) => b.fetch(new Request(i, init)) } })
  admin = client(b.serviceRoleKey).storage
  return client
}
let client: ReturnType<typeof attach>
beforeAll(async () => {
  client = attach(await createBackend({ engine: await testEngine(), cdn, log: () => {} }))
  await admin.createBucket('pub', { public: true })
  await admin.createBucket('priv')
}, 60_000)
beforeEach(() => {
  kept.clear()
  purged.length = 0
})
afterAll(async () => {
  await backend.close()
  await cloudflare.stop(true)
})
const put = async (bucket: string, path: string, body: string, options = {}) => expect((await admin.from(bucket).upload(path, body, { upsert: true, contentType: 'text/plain', ...options })).error).toBeNull()

describe('a CDN in front', () => {
  it('keeps a public file until it is replaced, moved, deleted, or changed with SQL', async () => {
    const at = 'object/public/pub/a.txt'
    await put('pub', 'a.txt', 'one')
    expect(await through(at)).toMatchObject({ cache: 'MISS', text: 'one' })
    expect(await through(at)).toMatchObject({ cache: 'HIT', text: 'one' })
    await through(`${at}?download`)

    await put('pub', 'a.txt', 'two')
    await until(() => kept.size === 0)
    expect(await through(at)).toMatchObject({ cache: 'MISS', text: 'two' })

    await put('pub', 'other.txt', 'x')
    await through('object/public/pub/other.txt')
    await admin.from('pub').move('a.txt', 'b.txt')
    await until(() => kept.size === 1) // only the one that moved
    expect((await through(at)).status).toBe(400)
    expect(await through('object/public/pub/b.txt')).toMatchObject({ cache: 'MISS', text: 'two' })
    await admin.from('pub').remove(['b.txt'])
    await until(() => kept.size === 1)

    await backend.db.query(`update storage.objects set metadata = metadata || '{"cacheControl":"max-age=5"}' where name = 'other.txt'`)
    await until(() => kept.size === 0)
  }, 30_000)

  it('clears a bucket that is no longer public', async () => {
    await admin.createBucket('flip', { public: true })
    await put('flip', 'a.txt', 'secret now')
    await through('object/public/flip/a.txt')
    expect(kept.size).toBe(1)
    await admin.updateBucket('flip', { public: false })
    await until(() => kept.size === 0)
    expect((await through('object/public/flip/a.txt')).status).toBe(400)
  }, 30_000)

  it('keeps nothing that depends on who asks, no errors, and a signed file no longer than its URL lives', async () => {
    await put('priv', 'a.txt', 'mine')
    await put('pub', 'fresh.txt', 'x', { cacheControl: '0' })
    const key = { authorization: `Bearer ${backend.serviceRoleKey}` }
    for (const path of ['object/authenticated/priv/a.txt', 'object/priv/a.txt', 'object/info/authenticated/priv/a.txt', 'object/public/pub/missing.txt', 'object/public/pub/fresh.txt', 'bucket']) {
      expect([path, (await through(path, key)).edge]).toEqual([path, 'no-store'])
    }
    expect(kept.size).toBe(0)

    const { data } = await admin.from('priv').createSignedUrl('a.txt', 100)
    const path = data!.signedUrl.split('/storage/v1/')[1]
    const age = Number(/max-age=(\d+)/.exec((await through(path)).edge!)?.[1])
    expect(age).toBeGreaterThan(90)
    expect(age).toBeLessThanOrEqual(100)
    await admin.from('priv').remove(['a.txt'])
    await until(() => kept.size === 0)
  }, 30_000)

  it('never lets the S3 endpoint be kept', async () => {
    await put('pub', 's3.txt', 'x')
    const [found, refused] = [await through('s3/pub/s3.txt?X-Amz-Signature=x'), await through('s3')]
    expect([found.edge, refused.edge]).toEqual(['no-store', 'no-store'])
  }, 30_000)

  it('gathers many changes into few requests, and tries again when told to wait', async () => {
    const names = Array.from({ length: 250 }, (_, i) => `many/${i}.txt`)
    await backend.db.query(`insert into storage.objects (bucket_id, name, metadata) select 'pub', 'many/' || i || '.txt', '{}' from generate_series(0, 249) i`)
    await Bun.sleep(1200)
    expect(purged).toEqual([]) // a new file has no old copy
    refuse = 1
    await backend.db.query(`delete from storage.objects where name like 'many/%'`)
    await until(() => purged.length >= 3)
    expect(refuse).toBe(0)
    expect(new Set(purged.flatMap((p) => p.tags)).size).toBe(names.length)

    purged.length = 0
    await backend.db.query(`insert into storage.objects (bucket_id, name, metadata) select 'pub', 'many/' || i, '{}' from generate_series(1, 1500) i`)
    await backend.db.query(`delete from storage.objects where name like 'many/%'`)
    await until(() => purged.length > 0)
    expect(purged.map((p) => p.tags.length)).toEqual([1]) // the bucket
  }, 40_000)

  it('storage.purgeCache() clears one file, only its images, or all, and only for service_role', async () => {
    await put('pub', 'p.txt', 'x')
    await through('object/public/pub/p.txt')
    expect((await client(backend.anonKey).storage.from('pub').purgeCache('p.txt')).error).toMatchObject({ status: 403 })
    expect((await admin.from('pub').purgeCache('p.txt', { transformations: true })).data).toEqual({ message: 'success' })
    expect(kept.size).toBe(1)
    expect((await admin.from('pub').purgeCache('p.txt')).data).toEqual({ message: 'success' })
    expect(kept.size).toBe(0)

    const del = async (path: string) => (await backend.fetch(new Request(`http://localhost/storage/v1/cdn${path}`, { method: 'DELETE', headers: { authorization: `Bearer ${backend.serviceRoleKey}` } }))).status
    const id = crypto.randomUUID()
    // the cases of Supabase's own test
    for (const path of ['', '/', '/?transformations=true', '/pub', '/pub?transformations=true', `/pub/p.txt?versionId=${id}`]) expect([path, await del(path)]).toEqual([path, 200])
    for (const path of ['/pub/', '/invalid%23bucket', '/invalid%23bucket/file.txt', '/pub/invalid%23key.txt', '/pub/f.txt?versionId=not-a-uuid', '/pub/f.txt?versionId=', `/pub/f.txt?versionId=${id}&transformations=true`]) {
      expect([path, await del(path)]).toEqual([path, 400])
    }
    refuse = 1
    expect(await del('/pub/p.txt')).toBe(500)
  }, 30_000)
})

it('still clears after a restart what it owed, tells a purge endpoint as Supabase does, and leaves nothing once there is no CDN', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bunbase-cdn-'))
  try {
    let b = await createBackend({ dataDir, cdn: { endpoint: { url: 'http://127.0.0.1:1/down' } }, log: () => {} })
    await b.db.query(`insert into storage.buckets (id, name, public) values ('b', 'b', true)`)
    await b.db.query(`insert into storage.objects (bucket_id, name) values ('b', 'dir/f.txt')`)
    await b.db.query(`delete from storage.objects`)
    await b.close()
    b = await createBackend({ dataDir, cdn: { endpoint: { url: `${cloudflare.url.origin}/own/`, key: 'k' }, againMs: 500 }, log: () => {} })
    // twice: a copy that was on its way during the first time goes the second
    await until(async () => told.length > 1 && (await b.db.query('select 1 from bunbase.cdn_purges')).rows.length === 0)
    const one = { auth: 'Bearer k', body: { type: 'object', tenant: { ref: 'bunbase' }, bucketId: 'b', objectName: 'dir/f.txt' } }
    expect(told).toEqual([one, one])
    await b.close()
    b = await createBackend({ dataDir, cdn: false, log: () => {} })
    expect((await b.db.query(`select 1 from pg_trigger where tgname like 'bunbase_cdn%'`)).rows).toEqual([])
    const res = await b.fetch(new Request('http://localhost/storage/v1/cdn/b/f.txt', { method: 'DELETE', headers: { authorization: `Bearer ${b.serviceRoleKey}` } }))
    expect([res.status, await res.json()]).toMatchObject([400, { code: 'MissingParameter' }])
    await b.close()
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
}, 60_000)
