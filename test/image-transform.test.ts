/**
 * Image transformations need Bun's codec, so these run under Bun:
 *   bun test ./test/image-transform.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { crc32, deflateSync } from 'node:zlib'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { cropPng, planResize } from '../src/storage/image-transform.js'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { MemoryStorageDriver } from '../src/storage/driver.js'

type Pixel = (x: number, y: number) => [number, number, number, number]

/** Uncompressed 32-bit BMP, so tests control every pixel. */
function bmp(w: number, h: number, px: Pixel): Uint8Array {
  const b = Buffer.alloc(122 + w * h * 4)
  b.write('BM')
  b.writeUInt32LE(b.length, 2)
  b.writeUInt32LE(122, 10)
  b.writeUInt32LE(108, 14)
  b.writeInt32LE(w, 18)
  b.writeInt32LE(-h, 22)
  b.writeUInt16LE(1, 26)
  b.writeUInt16LE(32, 28)
  b.writeUInt32LE(3, 30)
  ;[0xff, 0xff00, 0xff0000, 0xff000000].forEach((m, i) => b.writeUInt32LE(m, 54 + i * 4))
  b.writeUInt32LE(0x73524742, 70)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) b.set(px(x, y), 122 + (y * w + x) * 4)
  return b
}
const Image = (globalThis as any).Bun.Image
Image.backend = 'bun'
const png = (w: number, h: number, px: Pixel): Promise<Uint8Array> => new Image(bmp(w, h, px)).png().bytes()
const jpeg = (w: number, h: number, px: Pixel): Promise<Uint8Array> => new Image(bmp(w, h, px)).jpeg({ quality: 90 }).bytes()
const meta = async (r: Response | Blob) => {
  const m = await new Image(new Uint8Array(await r.arrayBuffer())).metadata()
  return [m.width, m.height, m.format]
}
// noisy enough that the PNG encoder uses every row filter; includes transparency
const noise: Pixel = (x, y) => [(x * 7 + y * 3) & 255, (x * y) & 255, (x ^ (y * 5)) & 255, 128 + ((x * 11 + y) & 127)]

const driver = new MemoryStorageDriver()
let backend: BunbaseBackend
let admin: SupabaseClient
let anon: SupabaseClient
const call = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
  backend.fetch(new Request(`http://localhost:54321/storage/v1${path}`, { method, headers }))
const pub = (key: string, query: string, headers?: Record<string, string>) =>
  call(`/render/image/public/pics/${key}?${query}`, headers)

beforeAll(async () => {
  backend = await createBackend({ storageDriver: driver })
  const opts = {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: ((i: any, init: any) => backend.fetch(new Request(i, init))) as typeof fetch },
  }
  admin = createClient('http://localhost:54321', backend.serviceRoleKey, opts)
  anon = createClient('http://localhost:54321', backend.anonKey, opts)
  await admin.storage.createBucket('pics', { public: true })
  await admin.storage.createBucket('private', { public: false })
  const put = async (bucket: string, key: string, body: Uint8Array | string, contentType: string) => {
    const { error } = await admin.storage.from(bucket).upload(key, body, { contentType, upsert: true })
    if (error) throw error
  }
  await put('pics', 'photo.jpg', await jpeg(120, 80, (x, y) => [x, y, 100, 255]), 'image/jpeg')
  await put('pics', 'noise.png', await png(60, 40, noise), 'image/png')
  await put('private', 'photo.jpg', await jpeg(120, 80, () => [9, 9, 9, 255]), 'image/jpeg')
  await put('pics', 'junk.png', 'not an image', 'image/png')
  await put('pics', 'a.gif', Buffer.from('R0lGODlhAQABAIAAAP///wAAACwAAAAAAQABAAACAkQBADs=', 'base64'), 'image/gif')
  await put('pics', 'a.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>', 'image/svg+xml')
}, 60_000)
afterAll(() => backend.close())

describe('sizes', () => {
  it.each([
    ['width=60', 60, 40],
    ['height=40', 60, 40],
    ['width=50&height=50', 50, 50], // cover is the default
    ['width=50&height=50&resize=cover', 50, 50],
    ['width=60&height=60&resize=contain', 60, 40],
    ['width=50&height=50&resize=fill', 50, 50],
    ['width=1000', 120, 80], // never enlarged
    ['width=200&height=200', 120, 80],
    ['', 120, 80],
  ])('%s', async (query, w, h) => {
    const res = await pub('photo.jpg', query)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/jpeg')
    expect(await meta(res)).toEqual([w, h, 'jpeg'])
  })

  it('clamps requests to 2000px and keeps the requested shape', () => {
    expect(planResize(8000, 8000, { width: 4000, height: 2000 })).toMatchObject({ crop: { width: 2000, height: 1000 } })
    expect(planResize(8000, 4000, { width: 5000 })).toEqual({ width: 2000, height: 1000, crop: null })
    expect(planResize(3, 5000, { width: 1, height: 1 }).crop).toMatchObject({ width: 1, height: 1 })
  })
})

describe('crop', () => {
  // 60x40 → 20x40 needs no scaling, so the result must be exact source pixels
  it.each([
    ['', 20],
    ['&gravity=we', 0],
    ['&gravity=ea', 40],
    ['&gravity=noea', 40],
    ['&gravity=ea&x_offset=5', 35],
    ['&gravity=fp&x_offset=0&y_offset=0', 0],
    ['&gravity=fp&x_offset=1&y_offset=0.5', 40],
  ])('cuts the exact pixels, transparency included (%s)', async (query, left) => {
    const res = await pub('noise.png', `width=20&height=40${query}`)
    const got = Buffer.from(await res.arrayBuffer())
    expect(got.equals(Buffer.from(await png(20, 40, (x, y) => noise(x + left, y))))).toBe(true)
  })

  it('decodes all five PNG row filters', async () => {
    // hand-filtered PNG: row y uses filter y % 5
    const [w, h] = [31, 20]
    const px = (x: number, y: number, c: number) => (x < 0 || y < 0 ? 0 : noise(x, y)[c])
    const rows = Buffer.alloc((w * 4 + 1) * h)
    for (let y = 0, o = 0; y < h; y++) {
      rows[o++] = y % 5
      for (let x = 0; x < w; x++) {
        for (let c = 0; c < 4; c++) {
          const [a, b, d] = [px(x - 1, y, c), px(x, y - 1, c), px(x - 1, y - 1, c)]
          const p = a + b - d
          const [pa, pb, pd] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - d)]
          const paeth = pa <= pb && pa <= pd ? a : pb <= pd ? b : d
          rows[o++] = px(x, y, c) - [0, a, b, (a + b) >> 1, paeth][y % 5]
        }
      }
    }
    const chunk = (type: string, data: Uint8Array) => {
      const b = Buffer.alloc(12 + data.length)
      b.writeUInt32BE(data.length, 0)
      b.write(type, 4)
      b.set(data, 8)
      b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length)
      return b
    }
    const ihdr = Buffer.from([0, 0, 0, w, 0, 0, 0, h, 8, 6, 0, 0, 0])
    const file = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(rows)),
      chunk('IEND', new Uint8Array(0)),
    ])
    const got = await cropPng(file, { left: 3, top: 4, width: 20, height: 15 })
    expect(Buffer.from(got).equals(Buffer.from(bmp(20, 15, (x, y) => noise(x + 3, y + 4))))).toBe(true)
  })

  it('cuts rows exactly', async () => {
    const res = await pub('noise.png', 'width=60&height=10&gravity=so')
    const got = Buffer.from(await res.arrayBuffer())
    expect(got.equals(Buffer.from(await png(60, 10, (x, y) => noise(x, y + 30))))).toBe(true)
  })
})

describe('format and headers', () => {
  it('sends WebP when the client accepts it, unless format=origin', async () => {
    const accept = { accept: 'image/avif,image/webp,*/*' }
    const auto = await pub('photo.jpg', 'width=60', accept)
    expect(auto.headers.get('vary')).toBe('Accept')
    expect(auto.headers.get('content-type')).toBe('image/webp')
    expect(await meta(auto)).toEqual([60, 40, 'webp'])
    const origin = await pub('photo.jpg', 'width=60&format=origin', accept)
    expect(origin.headers.get('vary')).toBeNull()
    expect(await meta(origin)).toEqual([60, 40, 'jpeg'])
  })

  it('serves AVIF requests as WebP', async () => {
    expect(await meta(await pub('photo.jpg', 'width=60&format=avif'))).toEqual([60, 40, 'webp'])
  })

  it('honours quality', async () => {
    const size = async (q: number) => (await (await pub('photo.jpg', `quality=${q}`)).arrayBuffer()).byteLength
    expect(await size(20)).toBeLessThan(await size(100))
  })

  it('answers 304 for a matching ETag and gives each variant its own', async () => {
    const a = await pub('photo.jpg', 'width=60')
    const b = await pub('photo.jpg', 'width=61')
    const etag = a.headers.get('etag')!
    expect(etag).not.toBe(b.headers.get('etag'))
    expect((await pub('photo.jpg', 'width=60', { 'if-none-match': etag })).status).toBe(304)
  })

  it('answers HEAD with the transformed length and no body', async () => {
    const get = await pub('photo.jpg', 'width=33')
    const head = await call('/render/image/public/pics/photo.jpg?width=33', {}, 'HEAD')
    expect(head.headers.get('content-length')).toBe(String((await get.arrayBuffer()).byteLength))
    expect((await head.arrayBuffer()).byteLength).toBe(0)
  })

  it('never serves a cached result after the object is replaced', async () => {
    const up = async (w: number, h: number) =>
      admin.storage.from('pics').upload('swap.png', await png(w, h, noise), { contentType: 'image/png', upsert: true })
    await up(60, 40)
    expect(await meta(await pub('swap.png', 'width=30'))).toEqual([30, 20, 'png'])
    await up(60, 60)
    expect(await meta(await pub('swap.png', 'width=30'))).toEqual([30, 30, 'png'])
  })

  it('gives identical results to simultaneous requests', async () => {
    const all = await Promise.all(Array.from({ length: 40 }, () => pub('photo.jpg', 'width=77')))
    for (const r of all) expect(await meta(r)).toEqual([77, 51, 'jpeg'])
  })
})

describe('while an object is being replaced', () => {
  const solid = (v: number) => png(20, 20, () => [v, v, v, 255])
  const upload = async (key: string, bytes: Uint8Array) => {
    const { error } = await admin.storage.from('pics').upload(key, bytes, { contentType: 'image/png', upsert: true })
    if (error) throw error
  }
  const body = async (r: Response) => Buffer.from(await r.arrayBuffer()).toString('hex')

  it('does not keep old bytes under the new ETag', async () => {
    const [before, after] = [await solid(10), await solid(200)]
    await upload('swap.png', before)
    const old = await body(await pub('swap.png', 'width=10'))

    // hold the byte write: the row (and its ETag) is already the new one
    const put = driver.put.bind(driver)
    let reached!: () => void
    let release!: () => void
    const atWrite = new Promise<void>((r) => (reached = r))
    const held = new Promise<void>((r) => (release = r))
    driver.put = async (path, bytes) => {
      if (path !== 'pics/swap.png') return put(path, bytes) // on its way in, before the row changes
      reached()
      await held
      return put(path, bytes)
    }
    let during: Response
    const replacing = upload('swap.png', after)
    try {
      await atWrite
      during = await pub('swap.png', 'width=10')
    } finally {
      release()
      driver.put = put
      await replacing
    }
    expect(await body(during)).toBe(old)
    expect(during.headers.get('etag')).toBeNull()
    expect(during.headers.get('cache-control')).toBe('no-store')

    const res = await pub('swap.png', 'width=10')
    expect(res.headers.get('etag')).not.toBeNull()
    expect(await body(res)).not.toBe(old)
  })

  it('does not cache when the ETag is not a hash of the content (S3 multipart)', async () => {
    await upload('parts.png', await solid(10))
    await backend.db.query(
      `update storage.objects set metadata = metadata || '{"eTag":"\\"0123456789abcdef0123456789abcdef-2\\""}' where name = 'parts.png'`
    )
    const first = await pub('parts.png', 'width=10')
    expect([first.status, first.headers.get('etag')]).toEqual([200, null])
    const old = await body(first)
    await driver.put('pics/parts.png', await solid(200))
    expect(await body(await pub('parts.png', 'width=10'))).not.toBe(old)
  })
})

describe('access', () => {
  it('works through download() and keeps private objects private, even when cached', async () => {
    const opts = { transform: { width: 60 } }
    const ok = await admin.storage.from('private').download('photo.jpg', opts)
    expect(await meta(ok.data!)).toEqual([60, 40, 'jpeg'])
    expect((await anon.storage.from('private').download('photo.jpg', opts)).error).not.toBeNull()
    expect((await call('/render/image/public/private/photo.jpg?width=60')).status).toBe(400)
  })

  it('fixes the transform inside a signed URL', async () => {
    const { data } = await admin.storage
      .from('private')
      .createSignedUrl('photo.jpg', 60, { transform: { width: 40, height: 40 } })
    expect(data!.signedUrl).toContain('/render/image/sign/')
    const path = data!.signedUrl.split('/storage/v1')[1]
    expect(await meta(await call(path))).toEqual([40, 40, 'jpeg'])
    expect(await meta(await call(`${path}&width=100&height=10`))).toEqual([40, 40, 'jpeg'])
    expect((await call(path.replace('token=', 'token=x'))).status).toBe(400)
    // the same token must not open the original
    expect((await call(path.replace('/render/image/', '/object/'))).status).toBe(400)
    const plain = await admin.storage.from('private').createSignedUrl('photo.jpg', 60)
    expect(plain.data!.signedUrl).toContain('/object/sign/')
    expect((await call(plain.data!.signedUrl.split('/storage/v1')[1])).status).toBe(200)
  })
})

describe('bad input', () => {
  it('reports the gravity it applied', async () => {
    const applied = async (q: string) => (await pub('photo.jpg', q)).headers.get('x-transformations')
    expect(await applied('width=10&height=10&gravity=fp&x_offset=0&y_offset=1')).toBe('height:10,width:10,resizing_type:fill,gravity:fp:0:1')
    expect(await applied('gravity=no&y_offset=2')).toBe('gravity:no:0:2')
    expect(await applied('gravity=sm&x_offset=2')).toBe('gravity:sm')
  })

  it('refuses a HEIF file that names no brand it can be read as', async () => {
    const heif = (...brands: string[]) => {
      const box = Buffer.from(`\0\0\0\0ftyp${brands[0]}\0\0\0\0${brands.slice(1).join('')}`, 'latin1')
      box.writeUInt32BE(box.length)
      return Buffer.concat([box, Buffer.alloc(16)])
    }
    const render = async (name: string, body: Uint8Array) => {
      await admin.storage.from('pics').upload(name, body, { contentType: 'image/heic', upsert: true })
      const res = await pub(name, 'width=10')
      return [res.status, res.headers.get('content-type')]
    }
    expect(await render('odd.heic', heif('mif1', 'mif1', 'miaf'))).toEqual([400, 'application/json; charset=utf-8'])
    expect(await render('ok.heic', heif('mif1', 'mif1', 'heic'))).toEqual([200, 'image/heic'])
  })

  it.each(['width=abc', 'width=-1', 'width=1.5', 'quality=5', 'quality=101', 'resize=zoom', 'format=bmp', 'gravity=fp', 'gravity=fp&x_offset=2&y_offset=0'])(
    'rejects %s',
    async (query) => {
      expect((await pub('photo.jpg', query)).status).toBe(400)
    }
  )

  it('rejects a file that is not an image, and a missing one', async () => {
    expect((await pub('junk.png', 'width=10')).status).toBe(400)
    expect(await (await pub('missing.png', 'width=10')).json()).toMatchObject({ statusCode: '404', error: 'not_found' })
  })

  it('refuses an image that would unpack to more than 50 megapixels', async () => {
    const bomb = Buffer.from(await png(1, 1, noise))
    bomb.writeUInt32BE(60_000, 16)
    bomb.writeUInt32BE(60_000, 20)
    bomb.writeUInt32BE((globalThis as any).Bun.hash.crc32(bomb.subarray(12, 29)), 29)
    await admin.storage.from('pics').upload('bomb.png', bomb, { contentType: 'image/png', upsert: true })
    const res = await pub('bomb.png', 'width=10')
    expect([res.status, ((await res.json()) as any).message]).toEqual([400, 'The source image resolution is too large to process'])
  })

  it('serves GIF and SVG unchanged', async () => {
    const gif = await pub('a.gif', 'width=10')
    expect(gif.headers.get('content-type')).toBe('image/gif')
    expect((await gif.arrayBuffer()).byteLength).toBe(35)
    const svg = await pub('a.svg', 'width=10')
    expect(await svg.text()).toContain('<svg')
    expect(svg.headers.get('content-disposition')).toBe('attachment')
  })
})
