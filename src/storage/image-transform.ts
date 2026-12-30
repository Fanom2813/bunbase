/**
 * Supabase-compatible image transformations on Bun's native
 * image codec (`Bun.Image`).
 *
 * Sizing, cropping and validation follow supabase/storage and the imgproxy
 * version-3 rules it relies on: sizes are clamped to 2000px and images are
 * never enlarged. Differences: AVIF output is served as WebP, "smart" gravity
 * is centred, and GIF, animated WebP, HEIC/AVIF and TIFF sources are served
 * unchanged.
 */
import { sha256Hex } from '../crypto.js'

const GRAVITIES = ['no', 'so', 'ea', 'we', 'noea', 'nowe', 'soea', 'sowe', 'ce', 'sm', 'fp'] as const

/** Transform options as supabase-js sends them (query string or sign body). */
export interface ImageTransform {
  width?: number
  height?: number
  resize?: 'cover' | 'contain' | 'fill'
  format?: 'origin' | 'avif' | 'webp'
  quality?: number
  gravity?: (typeof GRAVITIES)[number]
  x_offset?: number
  y_offset?: number
}

/** A request that cannot be transformed; `status` is the HTTP status to answer with. */
export class ImageTransformError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

const MAX_DIMENSION = 2000
const MAX_SOURCE_BYTES = 25 * 1024 * 1024
const MAX_SOURCE_PIXELS = 50_000_000
const DEFAULT_QUALITY = 80
const CACHE_BYTES = 64 * 1024 * 1024
const MAX_QUEUED = 256

/** Validate options from a query string or a JSON body, with Supabase's limits. */
export function parseTransform(input: URLSearchParams | Record<string, unknown>): ImageTransform {
  const get = (name: string): unknown => (input instanceof URLSearchParams ? (input.get(name) ?? undefined) : input[name])
  const num = (name: string, min: number, max: number, integer: boolean): number | undefined => {
    const raw = get(name)
    if (raw === undefined) return undefined
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
    if (!Number.isFinite(n) || (integer && !Number.isInteger(n))) {
      throw new ImageTransformError(400, `${name} must be ${integer ? 'an integer' : 'a number'}`)
    }
    if (n < min) throw new ImageTransformError(400, `${name} must be >= ${min}`)
    if (n > max) throw new ImageTransformError(400, `${name} must be <= ${max}`)
    return n
  }
  const oneOf = <T extends string>(name: string, allowed: readonly T[]): T | undefined => {
    const raw = get(name)
    if (raw === undefined) return undefined
    if (!allowed.includes(raw as T)) {
      throw new ImageTransformError(400, `${name} must be equal to one of the allowed values: ${allowed.join(', ')}`)
    }
    return raw as T
  }
  const gravity = oneOf('gravity', GRAVITIES)
  const [lo, hi] = gravity === 'fp' ? [0, 1] : [-Infinity, Infinity]
  const out: ImageTransform = {
    width: num('width', 0, Infinity, true),
    height: num('height', 0, Infinity, true),
    resize: oneOf('resize', ['cover', 'contain', 'fill']),
    format: oneOf('format', ['origin', 'avif', 'webp']),
    quality: num('quality', 20, 100, true),
    gravity,
    x_offset: num('x_offset', lo, hi, false),
    y_offset: num('y_offset', lo, hi, false),
  }
  if (gravity === 'fp' && (out.x_offset === undefined || out.y_offset === undefined)) {
    throw new ImageTransformError(400, 'Focal point requires x and y coordinates within 0-1 range')
  }
  for (const k of Object.keys(out) as (keyof ImageTransform)[]) if (out[k] === undefined) delete out[k]
  return out
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n))

/** Clamp the requested box to 1..2000, keeping its shape when both sides must match it. */
function clampBox(t: ImageTransform): { width?: number; height?: number } {
  const width = t.width || undefined
  const height = t.height || undefined
  if (width && height && t.resize !== 'contain' && (width > MAX_DIMENSION || height > MAX_DIMENSION)) {
    const k = MAX_DIMENSION / Math.max(width, height)
    return {
      width: clamp(Math.round(width * k), 1, MAX_DIMENSION),
      height: clamp(Math.round(height * k), 1, MAX_DIMENSION),
    }
  }
  return {
    width: width && Math.min(width, MAX_DIMENSION),
    height: height && Math.min(height, MAX_DIMENSION),
  }
}

/** The size to scale to, and the window to cut out of it (null when nothing is cut). */
export function planResize(
  srcW: number,
  srcH: number,
  t: ImageTransform
): { width: number; height: number; crop: { left: number; top: number; width: number; height: number } | null } {
  const box = clampBox(t)
  let sx = box.width ? srcW / box.width : 1
  let sy = box.height ? srcH / box.height : 1
  const cover = !!box.width && !!box.height && (t.resize ?? 'cover') === 'cover'
  if (!box.width) sx = sy
  else if (!box.height) sy = sx
  else if (cover) sx = sy = Math.min(sx, sy)
  else if (t.resize === 'contain') sx = sy = Math.max(sx, sy)
  // never enlarge, but keep the requested shape
  if (sx < 1) {
    sy /= sx
    sx = 1
  }
  if (sy < 1) {
    sx /= sy
    sy = 1
  }
  const width = Math.max(1, Math.round(srcW / sx))
  const height = Math.max(1, Math.round(srcH / sy))
  if (!cover) return { width, height, crop: null }
  const w = Math.min(box.width!, width)
  const h = Math.min(box.height!, height)
  if (w === width && h === height) return { width, height, crop: null }

  const g = t.gravity ?? 'ce'
  let left: number
  let top: number
  if (g === 'fp') {
    left = Math.round(width * t.x_offset!) - Math.floor(w / 2)
    top = Math.round(height * t.y_offset!) - Math.floor(h / 2)
  } else {
    // offsets below 1 are a fraction of the image, larger ones are pixels
    const offset = (v: number, side: number) => (g === 'sm' ? 0 : Math.round(Math.abs(v) < 1 ? v * side : v))
    const dx = offset(t.x_offset ?? 0, width)
    const dy = offset(t.y_offset ?? 0, height)
    left = g.endsWith('ea') ? width - w - dx : g.endsWith('we') ? dx : Math.floor((width - w + 1) / 2) + dx
    top = g.startsWith('no') ? dy : g.startsWith('so') ? height - h - dy : Math.floor((height - h + 1) / 2) + dy
  }
  return {
    width,
    height,
    crop: { left: clamp(left, 0, width - w), top: clamp(top, 0, height - h), width: w, height: h },
  }
}

/**
 * Cut a window out of a PNG and return it as a 32-bit BMP. Bun.Image has no
 * crop, so the pixels are unpacked here; BMP is what it reads back cheapest.
 */
export async function cropPng(
  png: Uint8Array,
  crop: { left: number; top: number; width: number; height: number }
): Promise<Uint8Array> {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  const srcW = view.getUint32(16)
  const channels = png[25] === 6 ? 4 : png[25] === 2 ? 3 : 0
  if (png[24] !== 8 || !channels || png[28] !== 0) throw new Error('unexpected PNG layout from the image codec')
  const idat: Uint8Array<ArrayBuffer>[] = []
  for (let o = 8; o + 12 <= png.length; ) {
    const len = view.getUint32(o)
    // "IDAT"
    if (view.getUint32(o + 4) === 0x49444154) idat.push(png.slice(o + 8, o + 8 + len))
    o += 12 + len
  }
  const inflated = new Blob(idat).stream().pipeThrough(new DecompressionStream('deflate'))
  const raw = new Uint8Array(await new Response(inflated).arrayBuffer())

  const { left, top, width, height } = crop
  const HEADER = 122
  const out = new Uint8Array(HEADER + width * height * 4)
  const h = new DataView(out.buffer)
  h.setUint16(0, 0x424d) // "BM"
  h.setUint32(2, out.length, true)
  h.setUint32(10, HEADER, true)
  h.setUint32(14, 108, true) // BITMAPV4HEADER
  h.setInt32(18, width, true)
  h.setInt32(22, -height, true) // rows top to bottom
  h.setUint16(26, 1, true)
  h.setUint16(28, 32, true)
  h.setUint32(30, 3, true) // BI_BITFIELDS: the masks below give RGBA byte order
  h.setUint32(54, 0x000000ff, true)
  h.setUint32(58, 0x0000ff00, true)
  h.setUint32(62, 0x00ff0000, true)
  h.setUint32(66, 0xff000000, true)
  h.setUint32(70, 0x73524742, true) // sRGB

  const stride = srcW * channels
  let prev = new Uint8Array(stride)
  let pos = 0
  let to = HEADER
  for (let y = 0; y < top + height; y++) {
    const filter = raw[pos++]
    const row = raw.subarray(pos, pos + stride)
    pos += stride
    for (let i = 0; filter !== 0 && i < stride; i++) {
      const a = i >= channels ? row[i - channels] : 0
      const b = prev[i]
      if (filter === 1) row[i] += a
      else if (filter === 2) row[i] += b
      else if (filter === 3) row[i] += (a + b) >> 1
      else {
        const c = i >= channels ? prev[i - channels] : 0
        const pa = Math.abs(b - c)
        const pb = Math.abs(a - c)
        const pc = Math.abs(a + b - 2 * c)
        row[i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
    }
    if (y >= top) {
      for (let x = left * channels; x < (left + width) * channels; x += channels) {
        out[to++] = row[x]
        out[to++] = row[x + 1]
        out[to++] = row[x + 2]
        out[to++] = channels === 4 ? row[x + 3] : 255
      }
    }
    prev = row
  }
  return out
}

/** Real image formats the codec cannot re-encode faithfully; they are served unchanged. */
function mustPassThrough(b: Uint8Array): boolean {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to))
  return (
    ascii(0, 4) === 'GIF8' ||
    /^(II\*\0|MM\0\*)$/.test(ascii(0, 4)) ||
    (ascii(4, 8) === 'ftyp' && /^(avi|hei|hev|mif|msf)/.test(ascii(8, 12))) ||
    (ascii(8, 16) === 'WEBPVP8X' && (b[20] & 2) !== 0) // animated WebP
  )
}

interface Rendered {
  bytes: Uint8Array
  type: string
}

/** Apply a transform. Null means the source should be served unchanged. */
async function transformBytes(src: Uint8Array, t: ImageTransform, webp: boolean): Promise<Rendered | null> {
  const { Image } = Bun
  if (mustPassThrough(src)) return null
  // the OS codecs differ between platforms (and reject some BMPs); always use Bun's own
  if (Image.backend !== 'bun') Image.backend = 'bun'
  const open = (b: Uint8Array) => new Image(b, { maxPixels: MAX_SOURCE_PIXELS })
  try {
    const meta = await open(src).metadata()
    if (meta.width * meta.height > MAX_SOURCE_PIXELS) {
      throw new ImageTransformError(400, 'The source image resolution is too large to process')
    }
    const plan = planResize(meta.width, meta.height, t)
    let img = open(src)
    if (plan.width !== meta.width || plan.height !== meta.height) {
      img = img.resize(plan.width, plan.height, { fit: 'fill' })
    }
    // the PNG is only a way to reach the pixels: compressing it would take most of the time
    if (plan.crop) img = open(await cropPng(await img.png({ compressionLevel: 0 }).bytes(), plan.crop))
    const quality = t.quality ?? DEFAULT_QUALITY
    const format = webp || meta.format === 'webp' ? 'webp' : meta.format === 'jpeg' ? 'jpeg' : 'png'
    const encoded = format === 'webp' ? img.webp({ quality }) : format === 'jpeg' ? img.jpeg({ quality }) : img.png()
    return { bytes: await encoded.bytes(), type: `image/${format}` }
  } catch (e) {
    const code = (e as { code?: string }).code
    if (code === 'ERR_IMAGE_TOO_MANY_PIXELS') {
      throw new ImageTransformError(400, 'The source image resolution is too large to process')
    }
    if (code === 'ERR_IMAGE_UNKNOWN_FORMAT' || code === 'ERR_IMAGE_DECODE_FAILED') {
      throw new ImageTransformError(400, 'The source image is invalid or unsupported for rendering')
    }
    throw e
  }
}

// ── bounded work and memory ───────────────────────────────────────────────

const slots = clamp(Math.floor((globalThis.navigator?.hardwareConcurrency ?? 2) / 2), 1, 4)
let running = 0
const waiting: (() => void)[] = []

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= slots) {
    if (waiting.length >= MAX_QUEUED) throw new ImageTransformError(429, 'Too many requests')
    await new Promise<void>((resolve) => waiting.push(resolve)) // the finishing job hands its slot over
  } else {
    running++
  }
  try {
    return await fn()
  } finally {
    const next = waiting.shift()
    if (next) next()
    else running--
  }
}

/** Least-recently-used results; a Map iterates in insertion order. */
const cache = new Map<string, Rendered>()
let cachedBytes = 0
const inFlight = new Map<string, Promise<{ rendered: Rendered | null; source: SourceMatch }>>()

/**
 * Whether bytes are the ones their ETag describes. An upload commits the row
 * (with the new ETag) before it writes the bytes, so a read in between pairs
 * the new ETag with the old content. S3 multipart ETags are not a hash of the
 * content, so they cannot be checked.
 */
type SourceMatch = 'same' | 'changed' | 'unknown'

function matchSource(bytes: Uint8Array, tag: string): SourceMatch {
  if (!/^[0-9a-f]{32}$/.test(tag)) return 'unknown'
  return new Bun.CryptoHasher('md5').update(bytes).digest('hex') === tag ? 'same' : 'changed'
}

function remember(key: string, r: Rendered): void {
  if (r.bytes.length > CACHE_BYTES / 8 || cache.has(key)) return
  cache.set(key, r)
  cachedBytes += r.bytes.length
  for (const [k, old] of cache) {
    if (cachedBytes <= CACHE_BYTES) break
    cache.delete(k)
    cachedBytes -= old.bytes.length
  }
}

const variantHash = (text: string): string => sha256Hex(text).slice(0, 16)

/**
 * Turn a full (200) download response into the transformed one. The caller has
 * already authorised the read: `source` is what it would have served, and only
 * its ETag decides whether a cached result is reused. Results are cached, and
 * sent with an ETag, only when the bytes were checked against it.
 */
export async function renderImage(
  req: Request,
  source: Response,
  objectPath: string,
  t: ImageTransform,
  onPassThrough: () => void
): Promise<Response> {
  if (source.status !== 200) return source
  const head = req.method === 'HEAD'
  // browsers rasterise SVG at any size, and Supabase serves it untouched too
  if ((source.headers.get('content-type') ?? '').startsWith('image/svg+xml')) {
    if (!head) return source
    await source.body?.cancel()
    return new Response(null, { status: 200, headers: source.headers })
  }

  const followsAccept = t.format !== 'origin'
  const webp =
    t.format === 'webp' || t.format === 'avif' || (followsAccept && (req.headers.get('accept') ?? '').includes('image/webp'))
  const sourceTag = (source.headers.get('etag') ?? '').replace(/^W\//, '').replaceAll('"', '')
  const variant = JSON.stringify([
    t.width, t.height, t.resize, t.quality, t.gravity, t.x_offset, t.y_offset, webp,
  ])
  const etag = sourceTag ? `W/"${sourceTag}-${variantHash(variant)}"` : null
  const headers = new Headers(source.headers)
  headers.delete('accept-ranges')
  headers.delete('content-length')
  if (etag) headers.set('etag', etag)
  if (followsAccept) headers.set('vary', 'Accept')

  const ifNoneMatch = req.headers.get('if-none-match')
  if (etag && ifNoneMatch?.split(',').some((v) => v.trim().replace(/^W\//, '') === etag.slice(2))) {
    await source.body?.cancel()
    headers.delete('content-type')
    return new Response(null, { status: 304, headers })
  }

  const key = etag ? `${objectPath}\0${etag}` : null
  const cached = key ? cache.get(key) : undefined
  if (key && cached) {
    cache.delete(key) // move to the most recently used end
    cache.set(key, cached)
    await source.body?.cancel()
    return respond(cached, 'same')
  }

  if (Number(source.headers.get('content-length') ?? 0) > MAX_SOURCE_BYTES) {
    await source.body?.cancel()
    throw new ImageTransformError(400, 'The source image file is too large to process')
  }
  const shared = key ? inFlight.get(key) : undefined
  let original: Uint8Array | null = null
  const load = async () => (original ??= new Uint8Array(await source.arrayBuffer()))
  let done: { rendered: Rendered | null; source: SourceMatch }
  if (shared) {
    done = await shared
    if (done.rendered) await source.body?.cancel()
  } else {
    const job = withSlot(async () => {
      const bytes = await load()
      return { rendered: await transformBytes(bytes, t, webp), source: matchSource(bytes, sourceTag) }
    })
    if (key) inFlight.set(key, job)
    try {
      done = await job
    } catch (e) {
      if (!original) await source.body?.cancel()
      throw e
    } finally {
      if (key) inFlight.delete(key)
    }
    if (key && done.rendered && done.source === 'same') remember(key, done.rendered)
  }
  if (done.rendered) return respond(done.rendered, done.source)
  onPassThrough()
  const bytes = await load()
  const type = source.headers.get('content-type') ?? 'application/octet-stream'
  return respond({ bytes, type }, matchSource(bytes, sourceTag))

  function respond(r: Rendered, match: SourceMatch): Response {
    if (match !== 'same') headers.delete('etag')
    if (match === 'changed') headers.set('cache-control', 'no-store')
    headers.set('content-type', r.type)
    headers.set('content-length', String(r.bytes.length))
    return new Response(head ? null : (r.bytes as BodyInit), { status: 200, headers })
  }
}

/**
 * The `x-transformations` header Supabase Storage sets on a transformed image: what was asked, in imgproxy terms
 * (`height:200,width:200,resizing_type:fill,quality:60`). Empty when nothing was asked.
 */
export function transformationsHeader(t: ImageTransform): string {
  const parts: string[] = []
  if (t.height !== undefined) parts.push(`height:${t.height}`)
  if (t.width !== undefined) parts.push(`width:${t.width}`)
  if (t.width !== undefined || t.height !== undefined) {
    const type = t.width === undefined || t.height === undefined ? 'fit' : t.resize === 'contain' ? 'fit' : t.resize === 'fill' ? 'force' : 'fill'
    parts.push(`resizing_type:${type}`)
  }
  if (t.quality) parts.push(`quality:${t.quality}`)
  if (t.format && t.format !== 'origin') parts.push(`format:${t.format}`)
  return parts.join(',')
}
