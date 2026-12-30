import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { FsStorageDriver } from '../src/node/fs-driver.js'
import { serve } from '../src/node/server.js'

let backend: BunbaseBackend
let server: Awaited<ReturnType<typeof serve>>
beforeAll(async () => {
  backend = await createBackend({
    functions: { slow: async () => (await new Promise((r) => setTimeout(r, 14_500)), new Response('done')) },
  })
  server = await serve(backend, { port: 0 })
}, 60_000)
afterAll(async () => {
  await server.close()
  await backend.close()
})

it('answers a request that takes longer than the 10 s Bun allows by default', async () => {
  const res = await fetch(`http://127.0.0.1:${server.port}/functions/v1/slow`, {
    headers: { Authorization: `Bearer ${backend.anonKey}` },
  })
  expect([res.status, await res.text()]).toEqual([200, 'done'])
}, 30_000)

it('sends the length of a streamed download, whole and in part', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bunbase-files-'))
  const b = await createBackend({ storageDriver: new FsStorageDriver(root) })
  const s = await serve(b, { port: 0 })
  try {
    const admin = createClient(s.url, b.serviceRoleKey, { auth: { persistSession: false } })
    await admin.storage.createBucket('files', { public: true })
    await admin.storage.from('files').upload('a.bin', new Uint8Array(300_000).fill(7))
    const get = async (range?: string) => {
      const r = await fetch(`${s.url}/storage/v1/object/public/files/a.bin`, range ? { headers: { range } } : {})
      return [r.status, r.headers.get('content-length'), (await r.arrayBuffer()).byteLength]
    }
    expect(await get()).toEqual([200, '300000', 300_000])
    expect(await get('bytes=10-1009')).toEqual([206, '1000', 1000])
    expect(await get('bytes=299990-')).toEqual([206, '10', 10])
  } finally {
    await s.close()
    await b.close()
    rmSync(root, { recursive: true })
  }
})

it('counts rate limits by the real address, whatever address the client claims', async () => {
  const b = await createBackend({ authRateLimits: { token: { limit: 3, windowMs: 60_000 } }, functions: { ip: (req) => new Response(req.headers.get('x-bunbase-remote-addr')) } })
  const s = await serve(b, { port: 0 })
  try {
    const signIn = (i: number) =>
      fetch(`${s.url}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: { apikey: b.anonKey, 'content-type': 'application/json', 'x-bunbase-remote-addr': `10.0.0.${i}` },
        body: JSON.stringify({ email: 'a@example.com', password: 'wrong-password' }),
      }).then((r) => r.status)
    const statuses = [await signIn(1), await signIn(2), await signIn(3), await signIn(4)]
    expect(statuses).toEqual([400, 400, 400, 429])
    const seen = await fetch(`${s.url}/functions/v1/ip`, { headers: { Authorization: `Bearer ${b.anonKey}`, 'X-Bunbase-Remote-Addr': '10.0.0.9' } })
    expect(await seen.text()).toBe('127.0.0.1')
  } finally {
    await s.close()
    await b.close()
  }
}, 60_000)

it('keeps an uploaded file byte for byte, however the form arrives', async () => {
  const { readUploadForm } = await import('../src/storage/multipart.js')
  const file = new Uint8Array(70_000).map((_, i) => (i * 31) & 0xff)
  file.set(new TextEncoder().encode('\r\n\r\n--edg'), 500)
  const form = new Uint8Array(
    await new Blob([
      'skipped\r\n--edge\r\nContent-Disposition: form-data; name="cacheControl"\r\n\r\n60\r\n',
      '--edge\r\nContent-Disposition: form-data; name=""; filename="é.png"\r\nContent-Type: image/png\r\n\r\n', file,
      '\r\n--edge\r\nContent-Disposition: form-data; name="after"\r\n\r\n\r\n--edge--\r\n',
    ]).arrayBuffer()
  )
  const read = async (body: Uint8Array, step: number) => {
    async function* chunks() {
      for (let i = 0; i < body.length; i += step) yield body.subarray(i, i + step)
    }
    return readUploadForm(chunks(), 'edge', async (f) => [f.contentType, Bun.hash(await new Response(f.chunks as never).bytes())])
  }
  for (const step of [1, 7, 1000, 65536, 1e9]) {
    const { file: got, fields } = await read(form, step)
    expect(got).toEqual(['image/png', Bun.hash(file)])
    expect([...fields]).toEqual([['cacheControl', '60'], ['after', '']])
  }
  await expect(read(form.subarray(0, 60_000), 1000)).rejects.toThrow('ended early')
  const part = '--edge\r\nContent-Disposition: form-data; name="n"\r\n\r\n'
  for (const flood of [`${part}${'x'.repeat(1000)}\r\n`.repeat(2000), `${part}\r\n`.repeat(20_000)]) {
    await expect(read(new TextEncoder().encode(flood), 65536)).rejects.toThrow('too large')
  }
  await expect(read(form.subarray(0, 0), 1000)).rejects.toThrow('ended early')
})

it('limits the size of a request that only looks like an upload', async () => {
  const send = (path: string) =>
    fetch(`${server.url}/storage/v1/object/${path}`, {
      method: 'POST',
      headers: { apikey: backend.serviceRoleKey, 'content-type': 'application/json' },
      // no content-length, one byte over 128 MB
      body: new ReadableStream({
        start: (c) => void c.enqueue(new TextEncoder().encode('{"bucketId":"listed","sourceKey":"nope","destinationKey":"b"')),
        pull(c) {
          if (sent >= 128) return c.enqueue(new TextEncoder().encode(' }')), c.close()
          sent++
          c.enqueue(new Uint8Array(1024 * 1024).fill(32))
        },
      }),
    }).then((r) => r.text(), () => 'cut off')
  let sent = 0
  await backend.db.query(`insert into storage.buckets (id, name) values ('listed', 'listed') on conflict do nothing`)
  for (const path of ['move', '%6dove', 'mov%65']) {
    sent = 0
    // read whole, it would look for the file; cut off, there is no JSON to go by
    expect([path, await send(path)]).not.toEqual([path, expect.stringContaining('Object not found')])
  }
}, 60_000)
