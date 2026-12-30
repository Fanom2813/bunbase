/**
 * What Supabase's own storage-js suite expects of Storage, checked through the real client: custom metadata and
 * content encoding survive an upload, `info` has Supabase's shape, a signed upload URL is used once, list-v2 pages by
 * cursor and groups by delimiter, copy takes its options, and buckets update partially with decimal size units.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { gzipSync } from 'node:zlib'
import { createTestEnv, type TestEnv } from './helpers.js'

let env: TestEnv
let files: ReturnType<TestEnv['admin']['storage']['from']>
const text = (s: string) => new TextEncoder().encode(s)

/** A copy with the options current storage-js sends (copyMetadata, metadata). */
async function copyWith(from: string, to: string, extra: object) {
  const res = await env.backend.fetch(new Request('http://localhost:54321/storage/v1/object/copy', {
    method: 'POST',
    headers: { apikey: env.backend.serviceRoleKey, 'content-type': 'application/json' },
    body: JSON.stringify({ bucketId: 'b', sourceKey: from, destinationKey: to, ...extra }),
  }))
  expect(res.status).toBe(200)
}

/**
 * An upload the way current storage-js sends one: a raw body with cache-control, content-encoding and a base64
 * `x-metadata` header, or a form with cacheControl, metadata and contentEncoding fields ahead of the file.
 */
async function send(path: string, body: Uint8Array, o: { form?: boolean; encoding?: string; cacheControl?: string; metadata?: object; type?: string } = {}) {
  const headers: Record<string, string> = { apikey: env.backend.serviceRoleKey, 'x-upsert': 'true' }
  let payload: BodyInit
  if (o.form) {
    const form = new FormData()
    if (o.cacheControl) form.append('cacheControl', o.cacheControl)
    if (o.metadata) form.append('metadata', JSON.stringify(o.metadata))
    if (o.encoding) form.append('contentEncoding', o.encoding)
    form.append('', new Blob([body], { type: o.type ?? 'text/plain' }), 'file')
    payload = form
  } else {
    headers['content-type'] = o.type ?? 'text/plain'
    if (o.cacheControl) headers['cache-control'] = `max-age=${o.cacheControl}`
    if (o.encoding) headers['content-encoding'] = o.encoding
    if (o.metadata) headers['x-metadata'] = btoa(JSON.stringify(o.metadata))
    payload = body as BodyInit
  }
  const res = await env.backend.fetch(new Request(`http://localhost:54321/storage/v1/object/b/${path}`, { method: 'POST', headers, body: payload }))
  expect(res.status).toBe(200)
}

beforeAll(async () => {
  env = await createTestEnv()
  for (const id of ['b', 'other']) expect((await env.admin.storage.createBucket(id, { public: true })).error).toBeNull()
  files = env.admin.storage.from('b')
})
afterAll(async () => env.close())

describe('storage compatibility with storage-js', () => {
  it('keeps custom metadata, content encoding and cache control, and info shows them', async () => {
    const gz = gzipSync(text('encoded payload'))
    for (const body of [gz, new Blob([gz], { type: 'text/plain' })]) {
      await send('enc.txt', gz, { form: body instanceof Blob, encoding: 'gzip', cacheControl: '7200', metadata: { source: 'test' } })
      const info = await files.info('enc.txt')
      expect(info.data).toMatchObject({ contentEncoding: 'gzip', contentType: expect.stringMatching(/^text\/plain(;charset=utf-8)?$/i), cacheControl: 'max-age=7200', size: gz.length, metadata: { source: 'test' }, bucketId: 'b' })
      expect(info.data!.version).toBeTruthy()
      // the stored bytes go out as stored, labelled; a real HTTP client decodes them
      const got = await env.backend.fetch(new Request('http://localhost:54321/storage/v1/object/public/b/enc.txt'))
      expect(got.headers.get('content-encoding')).toBe('gzip')
      expect(Buffer.from(await got.arrayBuffer())).toEqual(gz)
    }
    await files.upload('plain.txt', text('x'))
    expect((await files.info('plain.txt')).data!.metadata).toEqual({})
  })

  it('refuses to use a signed upload URL twice, and honours the upsert the token was signed with', async () => {
    const signed = await files.createSignedUploadUrl('once.txt')
    expect((await files.uploadToSignedUrl('once.txt', signed.data!.token, text('a'))).error).toBeNull()
    const again = await files.uploadToSignedUrl('once.txt', signed.data!.token, text('b'))
    expect(again.error).toMatchObject({ message: 'The resource already exists', statusCode: '409' })
    const allowed = await files.createSignedUploadUrl('once.txt', { upsert: true })
    expect((await files.uploadToSignedUrl('once.txt', allowed.data!.token, text('c'))).error).toBeNull()
  })

  it('lists v2: flat by prefix, one level with a delimiter, and by cursor in either order', async () => {
    for (const n of ['zz', 'bb', 'xx', 'aa']) await files.upload(`dir/f-${n}`, text(n))
    const flat = await files.listV2({ prefix: 'dir' })
    expect(flat.data).toMatchObject({ hasNext: false, folders: [] })
    expect(flat.data!.objects.map((o) => o.name)).toEqual(['dir/f-aa', 'dir/f-bb', 'dir/f-xx', 'dir/f-zz'])
    const tree = await files.listV2({ with_delimiter: true })
    expect(tree.data!.folders).toEqual(expect.arrayContaining([expect.objectContaining({ id: null, name: 'dir/' })]))
    for (const order of ['asc', 'desc'] as const) {
      const seen: string[] = []
      let cursor: string | undefined
      do {
        const page = await files.listV2({ prefix: 'dir/', with_delimiter: true, limit: 3, sortBy: { column: 'name', order }, ...(cursor ? { cursor } : {}) })
        expect(page.error).toBeNull()
        seen.push(...page.data!.objects.map((o) => o.name))
        cursor = page.data!.hasNext ? page.data!.nextCursor : undefined
      } while (cursor)
      expect(seen).toEqual(order === 'asc' ? ['dir/f-aa', 'dir/f-bb', 'dir/f-xx', 'dir/f-zz'] : ['dir/f-zz', 'dir/f-xx', 'dir/f-bb', 'dir/f-aa'])
    }
  })

  it('copies with its options, across buckets, and moves across buckets', async () => {
    const gz = gzipSync(text('copy me'))
    await send('src.txt', gz, { encoding: 'gzip', cacheControl: '7200', metadata: { source: 'x' } })
    await files.copy('src.txt', 'kept.txt')
    expect((await files.info('kept.txt')).data).toMatchObject({ contentEncoding: 'gzip', cacheControl: 'max-age=7200', metadata: { source: 'x' } })
    await copyWith('src.txt', 'over.txt', { copyMetadata: false, metadata: { cacheControl: 'max-age=300' } })
    expect((await files.info('over.txt')).data).toMatchObject({ contentEncoding: 'gzip', cacheControl: 'max-age=300', metadata: null })
    await copyWith('src.txt', 'cleared.txt', { copyMetadata: false, metadata: { contentEncoding: '' } })
    expect((await files.info('cleared.txt')).data).toMatchObject({ contentEncoding: null, cacheControl: 'max-age=7200' })
    expect((await files.copy('src.txt', 'moved/c.txt', { destinationBucket: 'other' })).error).toBeNull()
    expect((await files.move('kept.txt', 'm/k.txt', { destinationBucket: 'other' })).error).toBeNull()
    expect((await env.admin.storage.from('other').download('m/k.txt')).error).toBeNull()
    expect((await files.move('over.txt', 'x.txt', { destinationBucket: 'no-such-bucket' })).error).toMatchObject({ message: 'Bucket not found' })
  })

  it('does not let a copy override the type past the destination bucket\'s allowed types', async () => {
    await env.admin.storage.createBucket('imgs', { public: true, allowedMimeTypes: ['image/*'] })
    await files.upload('p.png', text('x'), { contentType: 'image/png' })
    const res = await env.backend.fetch(new Request('http://localhost:54321/storage/v1/object/copy', {
      method: 'POST',
      headers: { apikey: env.backend.serviceRoleKey, 'content-type': 'application/json' },
      body: JSON.stringify({ bucketId: 'b', sourceKey: 'p.png', destinationKey: 'q.html', destinationBucket: 'imgs', copyMetadata: false, metadata: { mimetype: 'text/html' } }),
    }))
    expect([res.status, await res.json()]).toMatchObject([400, { statusCode: '415', error: 'invalid_mime_type' }])
  })

  it('updates a bucket partially, with decimal size units, and returns Supabase\'s bucket shape', async () => {
    await env.admin.storage.createBucket('lim', { public: true, fileSizeLimit: '20mb', allowedMimeTypes: ['image/jpeg'] })
    expect((await env.admin.storage.updateBucket('lim', { public: false })).error).toBeNull()
    const got = (await env.admin.storage.getBucket('lim')).data!
    expect(got).toMatchObject({ public: false, file_size_limit: 20_000_000, allowed_mime_types: ['image/jpeg'], versioning_status: 'DISABLED' })
    expect((await env.admin.storage.emptyBucket('lim')).data).toEqual({ message: 'Empty bucket has been queued. Completion may take up to an hour.' })
  })
})

describe('security regressions', () => {
  const url = 'http://localhost:54321/storage/v1'
  const svc = () => ({ apikey: env.backend.serviceRoleKey })

  it('a signed upload replaces an object only when the token allows upsert, whatever x-upsert says', async () => {
    await files.upload('signed-existing.txt', text('one'), { upsert: true, contentType: 'text/plain' })
    const { data } = await files.createSignedUploadUrl('signed-existing.txt')
    const res = await env.backend.fetch(new Request(`${url}/object/upload/sign/b/signed-existing.txt?token=${data!.token}`, {
      method: 'PUT', headers: { 'content-type': 'text/plain', 'x-upsert': 'true' }, body: 'two',
    }))
    expect([res.status, await res.json()]).toMatchObject([400, { statusCode: '409', error: 'Duplicate' }])
  })

  it('a move into another bucket obeys that bucket mime and size limits', async () => {
    expect((await env.admin.storage.createBucket('imgs-only', { allowedMimeTypes: ['image/png'] })).error).toBeNull()
    await files.upload('mv.txt', text('hello'), { upsert: true, contentType: 'text/plain' })
    const res = await env.backend.fetch(new Request(`${url}/object/move`, {
      method: 'POST', headers: { ...svc(), 'content-type': 'application/json' },
      body: JSON.stringify({ bucketId: 'b', sourceKey: 'mv.txt', destinationBucket: 'imgs-only', destinationKey: 'mv.txt' }),
    }))
    expect([res.status, await res.json()]).toMatchObject([400, { statusCode: '415', error: 'invalid_mime_type' }])
    expect((await files.download('mv.txt')).error).toBeNull()
  })
})

describe('object info routes', () => {
  it('serves info under /public and /authenticated and answers HEAD', async () => {
    await files.upload('info-x.txt', text('hi'), { upsert: true, contentType: 'text/plain' })
    for (const [m, p] of [['GET', 'info/public/b/info-x.txt'], ['GET', 'info/authenticated/b/info-x.txt'], ['HEAD', 'info/b/info-x.txt']]) {
      const res = await env.backend.fetch(new Request(`http://localhost:54321/storage/v1/object/${p}`, { method: m, headers: { apikey: env.backend.serviceRoleKey } }))
      expect(res.status).toBe(200)
    }
  })
})
