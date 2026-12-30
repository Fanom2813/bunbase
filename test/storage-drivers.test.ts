/**
 * The storage API over a real server, with files on disk and in S3 storage. The
 * "provider" is a second Bunbase, which checks every signature; set
 * TEST_S3_ENDPOINT (+ S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY) to use another.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { S3StorageDriver, s3StorageFromEnv } from '../src/storage/s3-driver.js'
import { SplitStorageDriver, type Places } from '../src/storage/storage-places.js'
import { createBackend, MemoryStorageDriver, type BunbaseBackend } from '../src/index.js'
import { FsStorageDriver } from '../src/node/fs-driver.js'
import { serve, type RunningServer } from '../src/node/server.js'
import type { StorageDriver } from '../src/types.js'
import { testEngine } from './helpers.js'

const MB = 1024 * 1024
const random = (n: number) => {
  const b = new Uint8Array(n)
  for (let i = 0; i < n; i += 65536) crypto.getRandomValues(b.subarray(i, Math.min(n, i + 65536)))
  return b
}
const md5 = (b: Uint8Array) => new Bun.CryptoHasher('md5').update(b).digest('hex')
const root = mkdtempSync(join(tmpdir(), 'bunbase-drivers-'))
let provider: { backend: BunbaseBackend; server: RunningServer } | undefined

async function s3Driver(prefix = '/my app/'): Promise<S3StorageDriver> {
  if (process.env.TEST_S3_ENDPOINT) {
    return new S3StorageDriver({ ...s3StorageFromEnv(), endpoint: process.env.TEST_S3_ENDPOINT, prefix: `t-${Date.now()}` })
  }
  if (!provider) {
    const backend = await createBackend({ storageDriver: new MemoryStorageDriver(), log: () => {} })
    provider = { backend, server: await serve(backend, { port: 0 }) }
    await backend.db.query(`insert into storage.buckets (id, name) values ('cloud', 'cloud')`)
  }
  const { accessKeyId, secretAccessKey } = provider.backend.s3!
  return new S3StorageDriver({ bucket: 'cloud', endpoint: `${provider.server.url}/storage/v1/s3`, accessKeyId, secretAccessKey, prefix })
}
const disk = (name: string) => new FsStorageDriver(join(root, name))

afterAll(async () => {
  await provider?.server.close()
  await provider?.backend.close()
  rmSync(root, { recursive: true, force: true })
})

describe.each([
  ['disk', async (): Promise<StorageDriver> => new FsStorageDriver(root)],
  ['S3 storage', () => s3Driver()],
  ['both', async () => new SplitStorageDriver({ local: disk('both'), s3: await s3Driver('both') }, { default: 'local', buckets: { files: 's3' } })],
])('files on %s', (where, make) => {
  let driver: StorageDriver
  let backend: BunbaseBackend
  let server: RunningServer
  let admin: SupabaseClient
  let anon: SupabaseClient
  /** set to make the next write fail, as a full disk or a provider outage would */
  let broken = false

  beforeAll(async () => {
    driver = await make()
    for (const name of ['put', 'move'] as const) {
      const real = (driver[name] as (...a: unknown[]) => Promise<void>).bind(driver)
      Object.assign(driver, { [name]: (...a: unknown[]) => (broken ? Promise.reject(new Error('no space left')) : real(...a)) })
    }
    backend = await createBackend({ engine: await testEngine(), storageDriver: driver, log: () => {} })
    server = await serve(backend, { port: 0 })
    const client = (key: string) => createClient(server.url, key, { auth: { persistSession: false, autoRefreshToken: false } })
    admin = client(backend.serviceRoleKey)
    anon = client(backend.anonKey)
    await admin.storage.createBucket('files', { public: false })
    await admin.storage.createBucket('small', { public: true, fileSizeLimit: 6 * MB, allowedMimeTypes: ['image/*'] })
  }, 60_000)
  afterAll(async () => {
    await server?.close()
    await backend?.close()
  })

  const files = () => admin.storage.from('files')
  const text = async (key: string) => {
    const { data, error } = await files().download(key)
    return error ? error.message : data!.text()
  }
  const etag = async (key: string) =>
    (await backend.db.query<{ e: string }>(`select metadata->>'eTag' as e from storage.objects where name = $1`, [key])).rows[0]?.e

  it('stores, reads, lists and deletes small and awkwardly named files', async () => {
    for (const key of ['plain.txt', 'a b/x+y (1).txt', "q&a=1's.txt", 'empty.txt']) {
      const body = key === 'empty.txt' ? '' : `body of ${key}`
      expect((await files().upload(key, new Blob([body], { type: 'text/plain' }))).error).toBeNull()
      expect(await text(key)).toBe(body)
      expect((await files().remove([key])).error).toBeNull()
      expect(await driver.get(`files/${key}`)).toBeNull()
    }
  })

  it('stores a large file sent as a form and as a raw body, and reads parts of it', async () => {
    const big = random(17 * MB + 3)
    expect((await files().upload('big-form', new Blob([big]))).error).toBeNull()
    expect((await files().upload('big-raw', big, { contentType: 'video/mp4' })).error).toBeNull()
    for (const key of ['big-form', 'big-raw']) {
      expect(await etag(key)).toBe(`"${md5(big)}"`)
      expect(md5(new Uint8Array(await (await files().download(key)).data!.arrayBuffer()))).toBe(md5(big))
    }
    const get = (range: string) =>
      fetch(`${server.url}/storage/v1/object/files/big-raw`, { headers: { range, authorization: `Bearer ${backend.serviceRoleKey}` } })
    const part = await get('bytes=9000000-9000099')
    expect([part.status, part.headers.get('content-length')]).toEqual([206, '100'])
    expect(await part.bytes()).toEqual(big.slice(9000000, 9000100))
    expect(await (await get('bytes=-5')).bytes()).toEqual(big.slice(-5))
    expect((await get('bytes=99999999-')).status).toBe(416)
  }, 60_000)

  it('copies and moves', async () => {
    await files().upload('from', 'one')
    expect((await files().copy('from', 'dir/copy')).error).toBeNull()
    expect((await files().move('from', 'dir/moved')).error).toBeNull()
    expect([await text('dir/copy'), await text('dir/moved'), await text('from')]).toEqual(['one', 'one', 'Object not found'])
    // onto itself there is nothing to do, as on Supabase
    expect((await files().move('dir/copy', 'dir/copy')).error).toBeNull()
    expect((await files().move('nope', 'x')).error?.message).toBe('Object not found')
    expect(await text('dir/copy')).toBe('one')
  })

  it('keeps each version of a file', async () => {
    const name = `versions-${crypto.randomUUID()}`
    await backend.db.query(`insert into storage.buckets (id, name, versioning_status) values ($1, $1, 'ENABLED')`, [name])
    const bucket = admin.storage.from(name)
    for (const body of ['one', 'two']) expect((await bucket.upload('a', body, { upsert: true })).error).toBeNull()
    const { rows } = await backend.db.query<{ version: string }>(`select version from storage.objects where bucket_id = $1 order by archived_at nulls last`, [name])
    const read = async (version: string) =>
      (await backend.fetch(new Request(`http://localhost:54321/storage/v1/object/${name}/a?versionId=${version}`, { headers: { apikey: backend.serviceRoleKey } }))).text()
    expect(await Promise.all(rows.map((r) => read(r.version)))).toEqual(['one', 'two'])
    expect((await admin.storage.emptyBucket(name)).error).toBeNull()
  })

  it('never touches the bytes of a file when a move or copy is refused', async () => {
    await files().upload('mine', 'secret one')
    await files().upload('yours', 'secret two')
    for (const who of [anon, admin]) {
      expect((await who.storage.from('files').move('mine', 'yours')).error).not.toBeNull()
      expect((await who.storage.from('files').copy('mine', 'yours')).error).not.toBeNull()
    }
    expect([await text('mine'), await text('yours')]).toEqual(['secret one', 'secret two'])
  })

  it('keeps the old file when an overwrite fails', async () => {
    await files().upload('keep', 'old')
    const before = await etag('keep')
    for (const body of ['new', new Blob([random(5 * MB)])]) {
      broken = true
      const res = await files().upload('keep', body, { upsert: true })
      const fresh = await files().upload('never', body)
      broken = false
      expect([res.error?.message, fresh.error?.message]).toEqual(['no space left', 'no space left'])
      expect([await text('keep'), await etag('keep'), await etag('never')]).toEqual(['old', before, undefined])
    }
    expect((await files().upload('keep', 'new', { upsert: true })).error).toBeNull()
    expect(await text('keep')).toBe('new')
  }, 30_000)

  it('refuses a file over the limit or of the wrong type, also when its size is not declared', async () => {
    const small = admin.storage.from('small')
    expect((await small.upload('ok.png', new Blob([random(5 * MB)], { type: 'image/png' }))).error).toBeNull()
    expect((await small.upload('no.txt', new Blob(['x'], { type: 'text/plain' }))).error?.message).toContain('mime type')
    const stream = new ReadableStream({
      async pull(c) {
        c.enqueue(random(MB))
      },
    })
    const res = await fetch(`${server.url}/storage/v1/object/small/endless.png`, {
      method: 'POST',
      headers: { authorization: `Bearer ${backend.serviceRoleKey}`, 'content-type': 'image/png' },
      body: stream,
    }).catch(() => null) // the server may hang up before the client stops sending
    if (res) expect(await res.json()).toMatchObject({ statusCode: '413', error: 'Payload too large' })
    expect(await driver.get('small/endless.png')).toBeNull()
  }, 30_000)

  it('refuses a resumable upload whose name leads out of its bucket', async () => {
    await admin.storage.from('small').upload('victim.png', new Blob(['safe'], { type: 'image/png' }))
    for (const name of ['../small/victim.png', 'a/../../small/victim.png', './x']) {
      const meta = Object.entries({ bucketName: 'files', objectName: name }).map(([k, v]) => `${k} ${btoa(v)}`)
      const res = await fetch(`${server.url}/storage/v1/upload/resumable`, {
        method: 'POST', body: 'evil',
        headers: {
          authorization: `Bearer ${backend.serviceRoleKey}`, 'tus-resumable': '1.0.0', 'x-upsert': 'true', 'upload-length': '4',
          'upload-metadata': meta.join(','), 'content-type': 'application/offset+octet-stream',
        },
      })
      expect(res.status).toBe(400)
      await expect(driver.put(`files/${name}`, new Uint8Array(1))).rejects.toThrow('invalid storage key')
    }
    expect(await (await admin.storage.from('small').download('victim.png')).data!.text()).toBe('safe')
  })

  it('stops an upload of undeclared size at the storage quota', async () => {
    const quota = async (method: string, quota_bytes?: number | null) => {
      const res = await fetch(`${server.url}/admin/v1/storage`, {
        method, body: method === 'PUT' ? JSON.stringify({ quota_bytes }) : undefined,
        headers: { apikey: backend.serviceRoleKey, 'content-type': 'application/json' },
      })
      return (await res.json()) as { used_bytes: number }
    }
    await quota('PUT', (await quota('GET')).used_bytes + 6 * MB)
    let sent = 0
    try {
      const body = new ReadableStream({
        async pull(c) {
          if (++sent > 60) return c.close()
          c.enqueue(random(MB))
        },
      })
      const res = await fetch(`${server.url}/storage/v1/object/files/endless`, {
        method: 'POST', body, headers: { authorization: `Bearer ${backend.serviceRoleKey}` },
      }).catch(() => null)
      if (res) expect(await res.json()).toMatchObject({ statusCode: '413', error: 'storage_quota_exceeded' })
      expect(await etag('endless')).toBeUndefined()
      expect((await files().upload('fits', new Blob([random(5 * MB)]))).error).toBeNull()
    } finally {
      await quota('PUT', null)
    }
  }, 30_000)

  it('counts every unfinished upload against the quota, and frees it when they end', async () => {
    const quota = async (method: string, quota_bytes?: number | null) => {
      const res = await fetch(`${server.url}/admin/v1/storage`, {
        method, body: method === 'PUT' ? JSON.stringify({ quota_bytes }) : undefined,
        headers: { apikey: backend.serviceRoleKey, 'content-type': 'application/json' },
      })
      return (await res.json()) as { used_bytes: number }
    }
    const start = async (name: string, size: number, key = backend.serviceRoleKey) => {
      const meta = Object.entries({ bucketName: 'files', objectName: name }).map(([k, v]) => `${k} ${btoa(v)}`)
      return fetch(`${server.url}/storage/v1/upload/resumable`, {
        method: 'POST', body: random(size - 1), // one byte short, so it stays unfinished
        headers: {
          authorization: `Bearer ${key}`, 'tus-resumable': '1.0.0', 'upload-length': String(size),
          'upload-metadata': meta.join(','), 'content-type': 'application/offset+octet-stream',
        },
      })
    }
    // someone who may not write here can't park bytes either
    expect((await start('anon', MB, backend.anonKey)).status).toBe(403)
    await quota('PUT', (await quota('GET')).used_bytes + 5 * MB)
    try {
      const first = await start('parked-1', 3 * MB)
      expect(first.status).toBe(201)
      expect((await start('parked-2', 3 * MB)).status).toBe(413)
      const gone = await fetch(first.headers.get('location')!, {
        method: 'DELETE', headers: { authorization: `Bearer ${backend.serviceRoleKey}`, 'tus-resumable': '1.0.0' },
      })
      expect(gone.status).toBe(204)
      const again = await start('parked-3', 3 * MB)
      expect(again.status).toBe(201)
      await fetch(again.headers.get('location')!, {
        method: 'DELETE', headers: { authorization: `Bearer ${backend.serviceRoleKey}`, 'tus-resumable': '1.0.0' },
      })
    } finally {
      await quota('PUT', null)
    }
  }, 30_000)

  it('drops an upload the client abandons', async () => {
    const stop = new AbortController()
    let sent = 0
    const body = new ReadableStream({
      async pull(c) {
        c.enqueue(random(MB))
        if (++sent === 12) stop.abort()
      },
    })
    await fetch(`${server.url}/storage/v1/object/files/abandoned`, {
      method: 'POST', body, signal: stop.signal, headers: { authorization: `Bearer ${backend.serviceRoleKey}` },
    }).catch(() => {})
    await Bun.sleep(300)
    expect(await driver.get('files/abandoned')).toBeNull()
    expect(await etag('abandoned')).toBeUndefined()
  }, 30_000)

  it('takes a resumable upload in chunks', async () => {
    const data = random(9 * MB)
    const auth = { authorization: `Bearer ${backend.serviceRoleKey}`, 'tus-resumable': '1.0.0' }
    const meta = Object.entries({ bucketName: 'files', objectName: 'tus/video', contentType: 'video/mp4' })
    const start = await fetch(`${server.url}/storage/v1/upload/resumable`, {
      method: 'POST',
      headers: { ...auth, 'upload-length': String(data.length), 'upload-metadata': meta.map(([k, v]) => `${k} ${btoa(v)}`).join(',') },
    })
    const url = start.headers.get('location')!
    const send = (from: number, to: number) =>
      fetch(url, { method: 'PATCH', headers: { ...auth, 'content-type': 'application/offset+octet-stream', 'upload-offset': String(from) }, body: data.slice(from, to) })
    expect((await send(0, 6 * MB)).headers.get('upload-offset')).toBe(String(6 * MB))
    expect((await send(0, 6 * MB)).status).toBe(409)
    expect((await fetch(url, { method: 'HEAD', headers: auth })).headers.get('upload-offset')).toBe(String(6 * MB))
    const twice = await Promise.all([send(6 * MB, data.length), send(6 * MB, data.length)])
    expect(twice.filter((r) => r.status === 204).length).toBe(1)
    expect(await etag('tus/video')).toBe(`"${md5(data)}"`)
    expect(md5(new Uint8Array(await (await files().download('tus/video')).data!.arrayBuffer()))).toBe(md5(data))
  }, 30_000)

  it('leaves nothing behind but the files themselves', async () => {
    if (where === 'disk') {
      const staging = join(root, '.bunbase-s3-staging')
      const left = existsSync(staging) ? readdirSync(staging, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()) : []
      expect(left.map((e) => e.name)).toEqual([])
      expect((await files().upload('mine/below', 'x')).error?.message).toContain('cannot have the same name')
      expect(await text('mine')).toBe('secret one')
    } else if (provider) {
      const { rows } = await provider.backend.db.query<{ name: string }>(`select name from storage.objects`)
      expect(rows.map((r) => r.name).filter((n) => !/^(my app\/(files|small)|both\/files)\//.test(n))).toEqual([])
    }
  })
})

describe('buckets in different places', () => {
  let backend: BunbaseBackend
  let server: RunningServer
  let admin: SupabaseClient
  let local: FsStorageDriver
  let cloud: S3StorageDriver
  const split = (buckets: Places['buckets']) => new SplitStorageDriver({ local, s3: cloud }, { default: 'local', buckets })
  const start = async (driver: SplitStorageDriver) => {
    await server?.close()
    backend = await createBackend({ engine: backend?.db.engine ?? (await testEngine()), storageDriver: driver, log: () => {} })
    await driver.check(backend.db)
    server = await serve(backend, { port: 0 })
    const client = (key: string) => createClient(server.url, key, { auth: { persistSession: false, autoRefreshToken: false } })
    admin = client(backend.serviceRoleKey)
  }
  beforeAll(async () => {
    local = disk('split')
    cloud = await s3Driver('split')
    await start(split({ images: 's3' }))
    await admin.storage.createBucket('images', { public: true })
    await admin.storage.createBucket('documents', { public: false })
  }, 60_000)
  afterAll(async () => {
    await server?.close()
    await backend?.close()
  })

  it('keeps each bucket where it belongs, and moves and copies between them', async () => {
    const big = random(5 * MB)
    await admin.storage.from('documents').upload('a.bin', new Blob([big]))
    await admin.storage.from('images').upload('b.png', new Blob([random(100)], { type: 'image/png' }))
    expect([await local.size('documents/a.bin'), await cloud.size('documents/a.bin')]).toEqual([big.length, null])
    expect([await local.size('images/b.png'), await cloud.size('images/b.png')]).toEqual([null, 100])

    expect((await admin.storage.from('documents').copy('a.bin', 'copy.bin', { destinationBucket: 'images' })).error).toBeNull()
    expect((await admin.storage.from('documents').move('a.bin', 'moved.bin', { destinationBucket: 'images' })).error).toBeNull()
    expect([await local.size('documents/a.bin'), await cloud.size('images/copy.bin')]).toEqual([null, big.length])
    expect(md5(new Uint8Array(await (await admin.storage.from('images').download('moved.bin')).data!.arrayBuffer()))).toBe(md5(big))
    expect((await admin.storage.from('images').remove(['moved.bin', 'copy.bin'])).error).toBeNull()
    expect(await cloud.size('images/moved.bin')).toBeNull()
  }, 30_000)

  it('refuses settings that would hide files, until they are moved', async () => {
    await split({ images: 's3' }).check(backend.db)
    await admin.storage.from('documents').upload('d.txt', 'my document')
    const next = split({ documents: 's3', images: 'local' })
    await expect(next.check(backend.db)).rejects.toThrow('bunbase storage sync')
    await next.sync(backend.db, () => {})
    await next.sync(backend.db, () => {}) // nothing left to do
    expect([await local.size('documents/d.txt'), await cloud.size('documents/d.txt')]).toEqual([null, 11])
    expect([await local.size('images/b.png'), await cloud.size('images/b.png')]).toEqual([100, null])
  })
})

it('accepts an upload past the 128 MB Bun allows by default', async () => {
  const backend = await createBackend({ storageDriver: new FsStorageDriver(join(root, 'huge')), log: () => {} })
  const server = await serve(backend, { port: 0 })
  try {
    const admin = createClient(server.url, backend.serviceRoleKey, { auth: { persistSession: false } })
    await admin.storage.createBucket('b')
    const chunk = new Blob([random(MB)])
    expect((await admin.storage.from('b').upload('huge', new Blob(Array(140).fill(chunk)))).error).toBeNull()
    expect(Bun.file(join(root, 'huge', 'b', 'huge')).size).toBe(140 * MB)
    const json = await fetch(`${server.url}/rest/v1/x`, { method: 'POST', body: new Blob(Array(140).fill(chunk)), headers: { apikey: backend.anonKey } }).catch(() => null)
    expect(json === null || json.status >= 400).toBe(true)
  } finally {
    await server.close()
    await backend.close()
  }
}, 60_000)

it('says which cloud settings are missing, and stops on wrong ones', async () => {
  expect(() => s3StorageFromEnv({ S3_BUCKET: 'b' })).toThrow('S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY')
  expect(s3StorageFromEnv({ AWS_BUCKET: 'b', AWS_ACCESS_KEY_ID: 'i', S3_SECRET_ACCESS_KEY: 's' }).bucket).toBe('b')
  if (!provider) return
  const wrong = new S3StorageDriver({ bucket: 'cloud', endpoint: `${provider.server.url}/storage/v1/s3`, accessKeyId: 'x', secretAccessKey: 'y' })
  await expect(wrong.check()).rejects.toThrow()
})
