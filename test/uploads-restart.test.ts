import { existsSync, mkdtempSync, readdirSync, rmSync, truncateSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CompleteMultipartUploadCommand, CreateMultipartUploadCommand, ListMultipartUploadsCommand, ListPartsCommand, S3Client, UploadPartCommand } from '@aws-sdk/client-s3'
import { afterAll, describe, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { FsStorageDriver } from '../src/node/fs-driver.js'
import { serve, type RunningServer } from '../src/node/server.js'

/** Uploads in pieces go on where they were after the server has been stopped and started again. */
const MB = 1024 * 1024
const dir = mkdtempSync(join(tmpdir(), 'uploads-restart-'))
const files = new FsStorageDriver(join(dir, 'files'))
const staging = join(dir, 'files', '.bunbase-s3-staging')
let backend: BunbaseBackend
let server: RunningServer

async function start(): Promise<void> {
  const o = { storageDriver: files, log: () => {}, buckets: [{ id: 'b', public: false }] }
  if (process.env.BUNBASE_TEST_ENGINE === 'native') {
    const { createNativeEngine } = await import('../src/node/native/engine.js')
    backend = await createBackend({ ...o, engine: await createNativeEngine({ dataDir: join(dir, 'pg') }) })
  } else backend = await createBackend({ ...o, dataDir: join(dir, 'pg') })
  server = await serve(backend, { port: 0 })
  await files.clearStaging((key) => backend.keepsPiece(key)) // as the CLI does
}
async function stop(): Promise<void> {
  await server.close()
  await backend.close()
}
const staged = (kind: string) => (existsSync(join(staging, kind)) ? readdirSync(join(staging, kind), { recursive: true, withFileTypes: true }).filter((f) => f.isFile()) : [])
const pieces = async () => (await backend.db.query<{ n: number }>('select count(*)::int as n from bunbase.uploads')).rows[0].n

const headers = (more: Record<string, string> = {}) => ({ authorization: `Bearer ${backend.serviceRoleKey}`, 'tus-resumable': '1.0.0', ...more })
const b64 = (s: string) => Buffer.from(s).toString('base64')
async function begin(name: string, length: number): Promise<string> {
  const res = await fetch(`${server.url}/storage/v1/upload/resumable`, { method: 'POST', headers: headers({ 'upload-length': String(length), 'upload-metadata': `bucketName ${b64('b')},objectName ${b64(name)},contentType ${b64('text/plain')}` }) })
  expect(res.status).toBe(201)
  return new URL(res.headers.get('location')!).pathname
}
const send = (path: string, offset: number, body: string) =>
  fetch(server.url + path, { method: 'PATCH', headers: headers({ 'upload-offset': String(offset), 'content-type': 'application/offset+octet-stream' }), body })
const offset = async (path: string) => (await fetch(server.url + path, { method: 'HEAD', headers: headers() })).headers.get('upload-offset')
const read = async (name: string) => {
  const res = await fetch(`${server.url}/storage/v1/object/authenticated/b/${name}`, { headers: headers() })
  return { text: await res.text(), etag: res.headers.get('etag') }
}
const md5 = (s: string | Uint8Array) => new Bun.CryptoHasher('md5').update(s).digest('hex')

afterAll(async () => {
  await stop()
  rmSync(dir, { recursive: true, force: true })
})

describe('uploads across a restart', () => {
  it('goes on with a resumable upload, and removes only what nothing needs', async () => {
    await start()
    const [path, cancelled, cut] = [await begin('a.txt', 9), await begin('gone.txt', 9), await begin('cut.txt', 9)]
    expect((await send(path, 0, 'one')).status).toBe(204)
    expect((await send(path, 3, 'two')).status).toBe(204)
    for (const [at, text] of [[0, 'aaa'], [3, 'bbb']] as const) expect((await send(cut, at, text)).status).toBe(204)
    expect((await fetch(server.url + cancelled, { method: 'DELETE', headers: headers() })).status).toBe(204)
    await stop()
    mkdirSync(join(staging, 'tus', 'orphan'), { recursive: true })
    writeFileSync(join(staging, 'tus', 'orphan', '0'), 'left behind')
    // a power cut took the end of the second upload's first piece: that piece, and what follows it, has to be sent again
    const version = Buffer.from(cut.split('/').at(-1)!, 'base64url').toString().split('/').at(-1)!
    truncateSync(join(staging, 'tus', version, '0'), 1)

    await start()
    expect(existsSync(join(staging, 'tus', 'orphan'))).toBe(false)
    expect(await offset(path)).toBe('6')
    expect((await fetch(server.url + cancelled, { method: 'HEAD', headers: headers() })).status).toBe(404)
    const done = await send(path, 6, 'six')
    expect([done.status, done.headers.get('tus-complete')]).toEqual([204, '1'])
    expect(await read('a.txt')).toEqual({ text: 'onetwosix', etag: `"${md5('onetwosix')}"` })

    expect(await offset(cut)).toBe('0')
    expect((await send(cut, 0, 'AAAA')).status).toBe(204)
    await stop()
    await start()
    expect(await offset(cut)).toBe('4')
    expect((await send(cut, 4, 'BBBBB')).status).toBe(204)
    expect((await read('cut.txt')).text).toBe('AAAABBBBB')
    expect([staged('tus').length, await pieces()]).toEqual([0, 0])
  }, 60_000)

  it('goes on with an S3 multipart upload', async () => {
    const s3 = () => new S3Client({ endpoint: `${server.url}/storage/v1/s3`, region: 'local', forcePathStyle: true, credentials: backend.s3! })
    const at = { Bucket: 'b', Key: 'big.bin' }
    const [one, two] = [new Uint8Array(5 * MB).fill(1), new Uint8Array(10).fill(2)]
    const { UploadId } = await s3().send(new CreateMultipartUploadCommand({ ...at, ContentType: 'text/x-big', Metadata: { by: 'me' } }))
    const first = await s3().send(new UploadPartCommand({ ...at, UploadId, PartNumber: 1, Body: one }))
    await stop()
    await start()
    expect((await s3().send(new ListMultipartUploadsCommand({ Bucket: 'b' }))).Uploads?.map((u) => u.UploadId)).toEqual([UploadId])
    expect((await s3().send(new ListPartsCommand({ ...at, UploadId }))).Parts).toMatchObject([{ PartNumber: 1, Size: 5 * MB, ETag: first.ETag }])
    const second = await s3().send(new UploadPartCommand({ ...at, UploadId, PartNumber: 2, Body: two }))
    await s3().send(new CompleteMultipartUploadCommand({ ...at, UploadId, MultipartUpload: { Parts: [{ PartNumber: 1, ETag: first.ETag }, { PartNumber: 2, ETag: second.ETag }] } }))
    const res = await fetch(`${server.url}/storage/v1/object/authenticated/b/big.bin`, { headers: headers() })
    expect(res.headers.get('content-type')).toBe('text/x-big')
    expect(md5(await res.bytes())).toBe(md5(Buffer.concat([one, two])))
    expect([staged('mpu').length, await pieces()]).toEqual([0, 0])
  }, 60_000)
})
