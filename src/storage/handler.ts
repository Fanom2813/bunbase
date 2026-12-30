/**
 * storage-api-compatible endpoints (/storage/v1/*) for supabase-js's
 * StorageClient. Object metadata lives in storage.objects (RLS enforced
 * through the request role); bytes live behind a StorageDriver.
 */
import {
  ImageTransformError,
  parseTransform,
  renderImage,
  transformationsHeader,
  type ImageTransform,
} from './image-transform.js'
import type { Database } from '../db/database.js'
import { jsonResponse as json, requestToken } from '../http.js'
import { IntervalLoop } from '../loop.js'
import { asObject } from '../object.js'
import { jwtFault, signJwt, verifyJwt } from '../jwt.js'
import { ApiError, type BucketSeed, type RequestContext, type StorageDriver } from '../types.js'
import { normalizeContentType, readUploadForm } from './multipart.js'
import { Cdn, type Purge } from './cdn.js'
import { expiries, type LifecycleConfiguration, LifecycleError, lifecycleFromJson } from './lifecycle.js'
import { LIVE, objectPath, type ObjectRow, ObjectRows, type ObjectWrite, ownerColumns, startsWith, type Versioning, UUID } from './objects.js'
import { UploadStore } from './uploads.js'
import { type ByteTotals, concatBytes, copyObject, counted, Held, iterateStream, moveObject, openRead, putFromIterable, STAGING } from './stream-io.js'

/** Construction options for {@link StorageHandler}. */
export interface StorageConfig {
  /** secret used to sign and verify signed download/upload URL tokens */
  jwtSecret: string
  /** default per-bucket byte limit applied when a bucket sets none (config.toml storage.file_size_limit) */
  defaultFileSizeLimit?: number
  /**
   * Initial project-wide storage quota in bytes (config.toml storage.quota or
   * BUNBASE_STORAGE_QUOTA_BYTES). A quota set through the admin API is
   * persisted and wins over this. Unset or null means unlimited.
   */
  quotaBytes?: number | null
  /** sink for progress/warning lines (e.g. image-transform no-op); no-op when omitted */
  log?: (message: string) => void
}

/** Storage quota state reported by the admin API (`GET /admin/v1/storage`). */
export interface StorageQuotaStatus {
  /** total bytes of every stored object, old versions included (sum of storage.objects metadata.size) */
  used_bytes: number
  /** project-wide quota in bytes, or null when unlimited */
  quota_bytes: number | null
  /** number of stored objects */
  objects: number
  /** when a write was last refused for exceeding the quota (ISO 8601), or null */
  last_refused_at: string | null
}

/**
 * Slack allowed for multipart framing when pre-checking a request's
 * Content-Length against a limit before reading the body. The exact file size
 * is checked again once the body is parsed, so this only has to be generous
 * enough never to refuse a file that would have fit.
 */
const MULTIPART_SLACK = 16 * 1024

/** Uploads larger than this go to storage as they arrive instead of through memory. */
export const STREAM_OVER = 4 * 1024 * 1024

/** An upload whose bytes are in: in memory, or in storage under a staging key. */
interface Received {
  size: number
  md5Hex: string
  source: Uint8Array | string
  /** what it counts for against the quota until it is committed */
  held?: Held
}

/** Format a byte count for a human-readable message (1024-based, like file_size_limit). */
export function formatBytes(n: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  if (i === 0) return `${n} bytes`
  const rounded = v >= 100 ? Math.round(v) : Math.round(v * 10) / 10
  return `${rounded} ${units[i]}`
}

/** Upper bound on signed-URL lifetime (seconds) - 7 days, matching Supabase's practical max. */
const MAX_SIGNED_URL_EXPIRY = 7 * 24 * 60 * 60

/** Clamp a client-supplied `expiresIn` to a positive value within the allowed maximum. */
function clampExpiry(expiresIn: number): number {
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) return 3600
  return Math.min(Math.floor(expiresIn), MAX_SIGNED_URL_EXPIRY)
}

/**
 * Reject object keys that could escape their bucket namespace or diverge between
 * the metadata row and the on-disk path. Returns an error string, or null when
 * the key is safe.
 */
export function invalidObjectKey(key: string): string | null {
  return unsafeObjectKey(key) ?? (VALID_KEY.test(key) ? null : `Invalid key: ${key}`)
}

/** The safety half of that check: an object stored under a name no longer accepted can still be copied or moved away. */
function unsafeObjectKey(key: string): string | null {
  if (!key) return 'object key is required'
  if (key.length > 1024) return 'object key too long'
  if (key.includes('\0')) return 'object key contains a null byte'
  if (key.startsWith('/') || key.startsWith('\\')) return 'object key must be relative'
  if (key.includes('\\')) return 'object key must not contain backslashes'
  const segments = key.split('/')
  if (segments.some((s) => s === '..' || s === '.')) return 'object key must not contain . or .. segments'
  return null
}

/** The characters Supabase Storage takes in an object key; a bucket name takes the same without the slash. */
const VALID_KEY = /^[A-Za-z0-9_/!.*'() &$=@;:+,?-]+$/

export function validBucketName(name: string): boolean {
  // (a leading dot would reach the staging area, or out of the storage directory)
  return !name.startsWith('.') && name.length <= 100 && !name.includes('/') && VALID_KEY.test(name)
}

/** Bucket names that end like this belong to Iceberg catalogs. */
const ICEBERG_SUFFIX = '--table-s3'

const RLS_DENIED = 'new row violates row-level security policy'

/** What to say about a 42501: Supabase does not name the table that a policy protects. */
export function deniedMessage(e: unknown): string {
  const message = (e as { message?: string }).message ?? RLS_DENIED
  return message.includes('row-level security') ? RLS_DENIED : message
}

/** A storage.buckets row. */
export interface BucketRow {
  id: string
  name: string
  owner?: string | null
  public: boolean
  file_size_limit: number | string | null
  allowed_mime_types: string[] | null
  type?: string
  versioning_status?: Versioning
  lifecycle_configuration?: LifecycleConfiguration | null
  created_at: Date | string | null
  updated_at: Date | string | null
}

/** How often versions are checked against the lifecycle rules. */
const EXPIRY_INTERVAL_MS = 60 * 60 * 1000

/** The Storage release this behaves as, answered on /version. */
const STORAGE_VERSION = '1.112.8'

/** Supabase's error code where it differs from the `error` field. */
const ERROR_CODES: Record<string, string> = {
  'Bucket not found': 'NoSuchBucket',
  not_found: 'NoSuchKey',
  Duplicate: 'KeyAlreadyExists',
  Unauthorized: 'AccessDenied',
  'Payload too large': 'EntityTooLarge',
  'Invalid Input': 'InvalidBucketName',
  invalid_mime_type: 'InvalidMimeType',
  storage_quota_exceeded: 'QuotaExceeded',
  Error: 'InvalidRequest', // what a request that fails validation is called
}

/** An error as Supabase Storage sends it: HTTP 400 (only a 500 stays one), with the real status in `statusCode`. */
function storageError(status: number, error: string, message: string, code = ERROR_CODES[error] ?? error): Response {
  return json(status === 500 ? 500 : 400, { statusCode: String(status), error, message, code })
}

const noBucket = () => storageError(404, 'Bucket not found', 'Bucket not found')
const noObject = () => storageError(404, 'not_found', 'Object not found')

export function noRoute(req: Request, url: URL): Response {
  const message = `Route ${req.method}:${url.pathname.replace(/^\/storage\/v1/, '') || '/'} not found`
  return json(404, { statusCode: '404', error: 'Not Found', message, code: 'InvalidRequest' })
}

/** Why a token was refused, in the words of the library Supabase checks it with. */
export async function jwtRefusal(token: string, secret: string): Promise<string> {
  const fault = await jwtFault(token, secret)
  if (fault === 'malformed') return 'Invalid Compact JWS'
  return fault === 'expired' ? '"exp" claim timestamp check failed' : 'signature verification failed'
}

const NOBODY: RequestContext = { role: 'anon', claims: null }

/** Path segments after /storage/v1, decoded. */
function pathParts(url: URL): string[] {
  return url.pathname.replace(/^\/storage\/v1\/?/, '').replace(/\/+$/, '').split('/').map(dec)
}

/** ISO timestamp; null when there is none (S3 substitutes the epoch). */
export function isoOrNull(v: Date | string | null): string | null {
  if (v === null || v === undefined) return null
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString()
}

/** Headers every object download carries: no sniffing, and any document the browser opens is sandboxed. */
export const OBJECT_DOWNLOAD_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'x-content-type-options': 'nosniff',
  'content-security-policy': "sandbox; default-src 'none'",
})

/** The content type's base when the bucket's allow-list rejects it, else null. */
export function rejectedMime(bucket: BucketRow, contentType: string): string | null {
  if (!bucket.allowed_mime_types || bucket.allowed_mime_types.length === 0) return null
  const base = contentType.split(';')[0].trim()
  if (bucket.allowed_mime_types.some((m) => m === base || (m.endsWith('/*') && base.startsWith(m.slice(0, -1))))) return null
  return base
}

/** Open an object for a download response, applying a byte range when there is one. */
export async function streamObject(
  driver: StorageDriver,
  path: string,
  size: number,
  headers: Record<string, string>,
  head: boolean,
  span: [number, number] | null,
  missing: () => Response
): Promise<Response> {
  if (span) {
    const [start, end] = span
    headers['content-length'] = String(end - start + 1)
    headers['content-range'] = `bytes ${start}-${end}/${size}`
    const body = head ? null : await openRead(driver, path, start, end)
    if (!head && body === null) return missing()
    return new Response(body, { status: 206, headers })
  }
  const body = head ? null : await openRead(driver, path)
  if (!head && body === null) return missing()
  return new Response(body, { status: 200, headers })
}

const INERT_IMAGES = new Set(['png', 'jpeg', 'jpg', 'gif', 'webp', 'avif', 'bmp', 'x-icon', 'vnd.microsoft.icon'])
const INERT_EXACT = new Set(['text/plain', 'application/pdf', 'application/json', 'application/octet-stream'])

/**
 * Whether a download must be forced to `content-disposition: attachment` (the stored-XSS guard). Only an allow-list of
 * inert types may be shown inline: raster images, audio, video, plain text, PDF, JSON and octet-stream. Everything else
 * (html, any xml or +xml type, svg, javascript, multipart, unknown or malformed values) is downloaded instead of rendered.
 */
const ATTACHMENT = /^attachment[ \t]*(?:;[ \t]*[!#$%&'*+.^_`|~0-9a-z-]+[ \t]*=[ \t]*(?:"(?:[^"\\\r\n]|\\.)*"|[^\s";,]+)[ \t]*)*$/i

/** The disposition to send: an active type is only ever downloaded (a well-formed `attachment` keeps its filename). */
export function safeDisposition(contentType: string, disposition: string | undefined): string | undefined {
  return isRenderableActiveType(contentType) && !(disposition && ATTACHMENT.test(disposition)) ? 'attachment' : disposition
}

export function isRenderableActiveType(contentType: string): boolean {
  const normalized = normalizeContentType(contentType)
  const t = normalized.split(';')[0].trim().toLowerCase()
  const [type, sub] = t.split('/')
  if (INERT_EXACT.has(t)) return false
  if (type === 'image' && INERT_IMAGES.has(sub)) return false
  if ((type === 'audio' || type === 'video') && !sub.endsWith('+xml') && !sub.includes('xml') && !sub.includes('html') && !sub.includes('javascript')) return false
  return true
}

/** What a resumable (TUS) upload is of. */
interface TusTarget {
  /** names its staged chunks, and the object's version once it is stored */
  version: string
  /** the Upload-Metadata header, handed back on HEAD */
  rawMetadata: string
  userMetadata: Record<string, unknown> | null
  contentEncoding: string | null
  bucketId: string
  key: string
  contentType: string
  cacheControl: string
  upsert: boolean
  length: number
  ctx: RequestContext
}
/** One that is under way. Its chunks are in storage. */
interface TusUpload extends TusTarget {
  offset: number
  chunkKeys: string[]
  held: Held
  /** of the chunks so far; null after a restart, until the next one comes */
  md5: Bun.CryptoHasher | null
  /** a chunk is being received */
  busy: boolean
  touched: number
}

/** Resumable uploads untouched this long are dropped, as on Supabase. */
const TUS_TTL_MS = 24 * 60 * 60 * 1000

const TUS_VERSION = '1.0.0'

/** Response headers a browser may read from a resumable upload. */
const TUS_EXPOSE_HEADERS =
  'location, tus-complete, tus-extension, tus-max-size, tus-resumable, tus-version, upload-expires, upload-length, upload-metadata, upload-offset, supabase-object-id, supabase-object-version-id'

/** What a finished resumable upload became. */
const tusDone = (id: string, version: string): Record<string, string> => ({
  'tus-complete': '1',
  'supabase-object-version-id': version,
  'supabase-object-id': id,
})

export const ownerOf = (ctx: RequestContext): string => `${ctx.role}:${ctx.claims?.sub ?? ''}`

/** Routes /storage/v1/* requests to bucket and object operations. */
export class StorageHandler {
  private tusUploads = new Map<string, TusUpload>()
  private warnedTransform = false
  private quotaBytes: number | null
  private lastRefusedAt: string | null = null
  /** Tail of the chain that serializes quota-checked writes (check + persist). */
  private quotaChain: Promise<unknown> = Promise.resolve()
  /** objects and their versions; the S3 endpoint uses it too */
  readonly rows: ObjectRows
  /** uploads in pieces, kept for after a restart; the S3 endpoint uses it too */
  readonly unfinished: UploadStore
  /** set when there is a CDN in front */
  cdn: Cdn | undefined

  constructor(
    private db: Database,
    private driver: StorageDriver,
    private config: StorageConfig
  ) {
    this.quotaBytes = config.quotaBytes ?? null
    this.rows = new ObjectRows(db, driver)
    this.unfinished = new UploadStore(db, driver.durable === true && !db.engine.minimalBootstrap)
  }

  // ── quota ───────────────────────────────────────────────────────────────

  /**
   * Load the persisted quota settings (storage.config). A quota set through the
   * admin API wins over the configured initial value, including an explicit
   * null (unlimited). Call once at boot, before serving.
   */
  async loadQuota(): Promise<void> {
    try {
      const res = await this.db.query(`select key, value from storage.config where key in ('quota', 'quota_refused')`)
      for (const row of res.rows as { key: string; value: Record<string, unknown> }[]) {
        if (row.key === 'quota') {
          const q = row.value?.quota_bytes
          this.quotaBytes = typeof q === 'number' && Number.isFinite(q) && q >= 0 ? q : null
        } else if (row.key === 'quota_refused') {
          const at = row.value?.at
          this.lastRefusedAt = typeof at === 'string' ? at : null
        }
      }
    } catch {
      // older data directory without storage.config: keep the configured value
    }
  }

  /** Current usage and quota, for the admin API. */
  async quotaStatus(): Promise<StorageQuotaStatus> {
    const res = await this.db.query(
      `select coalesce(sum(((metadata->>'size'))::bigint), 0)::text as used, count(*)::int as objects
       from storage.objects where not is_delete_marker`
    )
    const row = res.rows[0] as { used: string | number; objects: number | string }
    return {
      used_bytes: Number(row.used),
      quota_bytes: this.quotaBytes,
      objects: Number(row.objects),
      last_refused_at: this.lastRefusedAt,
    }
  }

  /** Set (or clear, with null) the project-wide quota. Applies immediately and persists across restarts. */
  async setQuota(bytes: number | null): Promise<void> {
    await this.saveConfig('quota', { quota_bytes: bytes })
    this.quotaBytes = bytes
  }

  private async saveConfig(key: string, value: Record<string, unknown>): Promise<void> {
    await this.db.query(
      `insert into storage.config (key, value, updated_at) values ($1, $2::jsonb, now())
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [key, JSON.stringify(value)]
    )
  }

  private async usedBytes(): Promise<number> {
    const res = await this.db.query(
      `select coalesce(sum(((metadata->>'size'))::bigint), 0)::text as used from storage.objects`
    )
    return Number((res.rows[0] as { used: string | number }).used)
  }

  /**
   * Refuse a write that would take the project over its storage quota.
   * `adding` is the size of the object being written; `replaces` names an
   * existing object it overwrites (upsert), whose size is freed. A write that
   * doesn't grow usage is always allowed, so an over-quota project can still
   * shrink or replace files.
   *
   * @returns a 413 response to send, or null when the write fits
   */
  private async checkQuota(adding: number, replaces?: { bucketId: string; key: string }): Promise<Response | null> {
    const quota = this.quotaBytes
    if (quota === null) return null
    const replaced = replaces ? await this.objectSize(replaces) : 0
    if (adding <= replaced) return null
    const used = await this.usedBytes()
    if (used - replaced + adding <= quota) return null
    return this.refuseQuota(used, quota)
  }

  private async refuseQuota(used: number, quota: number): Promise<Response> {
    return storageError(413, 'storage_quota_exceeded', await this.recordQuotaRefusal(used, quota))
  }

  /** Record a quota refusal (admin API's last_refused_at) and return the message to show. */
  private async recordQuotaRefusal(used: number, quota: number): Promise<string> {
    this.lastRefusedAt = new Date().toISOString()
    await this.saveConfig('quota_refused', { at: this.lastRefusedAt }).catch(() => {})
    this.config.log?.(`[storage] write refused: storage quota reached (${formatBytes(used)} of ${formatBytes(quota)})`)
    return (
      `This app has reached its storage limit (${formatBytes(used)} of ${formatBytes(quota)}). ` +
      'The project owner can free up space or upgrade their plan.'
    )
  }

  // ── shared with the S3 endpoint ─────────────────────────────────────────

  /**
   * Quota check for a write of `adding` bytes (replacing `replaces`, if set),
   * for callers outside this handler: the refusal message, or null when it fits.
   * Run it inside {@link serializeWrite} together with the write it guards.
   */
  async quotaRefusal(adding: number, replaces?: { bucketId: string; key: string }): Promise<string | null> {
    const res = await this.checkQuota(adding, replaces)
    if (!res) return null
    const body = (await res.json().catch(() => ({}))) as { message?: string }
    return body.message ?? 'storage quota exceeded'
  }

  /**
   * Record an object as the caller's role (so RLS decides), then run `store` to
   * put its bytes at the path it is given. When that fails the rows go back to what
   * they were, so a failed overwrite keeps the old file.
   *
   * @param locked the caller already holds this name ({@link ObjectRows.exclusive})
   * @returns the row, or the message to show when the quota refuses it
   */
  async commitObject(
    ctx: RequestContext,
    o: ObjectWrite & { size: number; version?: string },
    store: (path: string, row: ObjectRow) => Promise<void>,
    locked = false
  ): Promise<{ row: ObjectRow; refused?: undefined } | { refused: string }> {
    const keyErr = invalidObjectKey(o.key) // every caller checks first; a bad key here would leave its bucket
    if (keyErr) throw new ApiError(400, { statusCode: '400', error: 'InvalidKey', message: keyErr })
    if (!locked) return this.rows.exclusive(o.bucketId, [o.key], () => this.commitObject(ctx, o, store, true))
    const versioning = o.versioning ?? (await this.rows.versioning(o.bucketId))
    const written = await this.serializeQuota(async () => {
      const refused = await this.quotaRefusal(o.size, o.upsert ? o : undefined)
      return refused ? { refused } : this.rows.write(ctx, { ...o, versioning }, o.version ?? crypto.randomUUID())
    })
    if ('refused' in written) return written
    try {
      await store(objectPath(written.row), written.row)
    } catch (e) {
      await written.undo().catch(() => {})
      throw e
    }
    return { row: written.row }
  }

  /** A bucket row, or null. */
  bucketRow(id: string): Promise<BucketRow | null> {
    return this.loadBucket(id)
  }

  /**
   * A check to run as an upload's bytes arrive: counts them as held and stops
   * once the quota can't take them on top of every other unfinished upload.
   *
   * @returns a function that throws ApiError 413 when `size` for `piece` is too much
   */
  async quotaGuard(
    held: Held,
    piece: string,
    replaces?: { bucketId: string; key: string }
  ): Promise<(size: number) => void | Promise<void>> {
    const quota = this.quotaBytes
    const replaced = quota !== null && replaces ? await this.objectSize(replaces) : 0
    const left = quota === null ? Infinity : quota - (await this.usedBytes()) + replaced
    return async (size) => {
      this.hold(held, piece, size)
      if (quota === null || this.heldBytes <= left) return
      // replacing a file with one no larger is always allowed, also over quota
      if (held.size <= replaced && this.heldBytes - held.size <= quota) return
      const message = await this.recordQuotaRefusal((await this.usedBytes()) + this.heldBytes - held.size, quota)
      throw new ApiError(413, { statusCode: '413', error: 'storage_quota_exceeded', message })
    }
  }

  /** Bytes in staging for uploads that are not finished yet. */
  private heldBytes = 0

  hold(held: Held, piece: string, size: number): void {
    this.heldBytes += held.set(piece, size)
  }

  release(held: Held): void {
    this.heldBytes += held.clear()
  }

  /** Fail now if the caller may not write this object, before any of an upload in pieces is stored. */
  checkWrite(ctx: RequestContext, o: ObjectWrite): Promise<void> {
    return this.rows.mayWrite(ctx, o)
  }

  /** Size of the file that a write to this name takes the place of; a bucket that keeps versions keeps it. */
  private async objectSize(o: { bucketId: string; key: string }): Promise<number> {
    const res = await this.db.query(
      `select ((o.metadata->>'size'))::bigint as size from storage.objects o join storage.buckets b on b.id = o.bucket_id
        where o.bucket_id = $1 and o.name = $2 and not o.is_versioned and b.versioning_status <> 'ENABLED'`,
      [o.bucketId, o.key]
    )
    return Number((res.rows[0] as { size: string | number | null } | undefined)?.size ?? 0)
  }

  /** Effective per-object byte limit for a bucket, or undefined for none. */
  objectSizeLimit(bucket: BucketRow): number | undefined {
    return this.sizeLimitFor(bucket)
  }

  /**
   * Run a quota-checked write so that two concurrent writes can't both pass the
   * check and together exceed the quota. Writes are only serialized while a
   * quota is set; without one they run as before.
   */
  private serializeQuota<T>(fn: () => Promise<T>): Promise<T> {
    if (this.quotaBytes === null) return fn()
    const run = this.quotaChain.then(fn, fn)
    this.quotaChain = run.catch(() => {})
    return run
  }

  /** Effective per-object size limit for a bucket (its own, else the project default). */
  private sizeLimitFor(bucket: BucketRow): number | undefined {
    return bucket.file_size_limit != null ? Number(bucket.file_size_limit) : this.config.defaultFileSizeLimit
  }

  /** Create the given buckets if they don't already exist (config.toml storage.buckets.*). */
  async ensureBuckets(buckets: BucketSeed[]): Promise<void> {
    for (const b of buckets) {
      await this.db.query(
        `insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
         values ($1, $1, $2, $3, $4) on conflict (id) do nothing`,
        [b.id, b.public, b.fileSizeLimit ?? this.config.defaultFileSizeLimit ?? null, b.allowedMimeTypes]
      )
    }
  }

  /** Entry point: work out who is calling, by the rules of the route, and answer. */
  async fetch(req: Request, url: URL): Promise<Response> {
    let res: Response
    try {
      const ctx = await this.authenticate(req, url)
      res = ctx instanceof Response ? ctx : await this.handle(req, ctx, url)
    } catch (e) {
      res = this.errorResponse(e)
    }
    this.cdn?.label(req, url, pathParts(url), res)
    // a HEAD that fails says so without a body
    return req.method === 'HEAD' && res.status >= 400 ? new Response(null, { status: res.status, headers: res.headers }) : res
  }

  /**
   * The caller, or the refusal to send. Public and signed routes need no key. A plain `/object/:bucket/*` read is open
   * too: without a usable token it is nobody's ({@link NOBODY}) and only a public bucket answers it.
   */
  private async authenticate(req: Request, url: URL): Promise<RequestContext | Response> {
    const [a, b, c] = pathParts(url)
    const read = req.method === 'GET' || req.method === 'HEAD'
    const tus = a === 'upload' && b === 'resumable'
    if (a === 'status' || a === 'version' || (tus && (c === 'sign' || req.method === 'OPTIONS'))) return NOBODY
    if (a === 'object' && read && (b === 'public' || b === 'sign' || (b === 'info' && c === 'public'))) return NOBODY
    if (a === 'render' && read && (c === 'public' || c === 'sign')) return NOBODY
    if (a === 'object' && b === 'upload' && c === 'sign' && req.method === 'PUT') return NOBODY
    const optional = a === 'object' && read && b !== 'authenticated' && !(b === 'info' && c === 'authenticated')

    const token = requestToken(req, url)
    // the gateway passes a keyless call on with an empty authorization header, which Storage reads as a broken token
    if (!token) return optional ? NOBODY : storageError(403, 'Unauthorized', 'Invalid Compact JWS')
    const claims = await verifyJwt(token, this.config.jwtSecret)
    if (!claims) return optional ? NOBODY : storageError(403, 'Unauthorized', await jwtRefusal(token, this.config.jwtSecret))
    const role = typeof claims.role === 'string' ? claims.role : 'anon'
    if (!['anon', 'authenticated', 'service_role'].includes(role)) return storageError(403, 'Unauthorized', `Invalid role: ${role}`)
    return { role, claims }
  }

  /** Match the path to a bucket/object endpoint and map thrown errors to storage-api responses. */
  async handle(req: Request, ctx: RequestContext, url: URL): Promise<Response> {
    const rest = url.pathname.replace(/^\/storage\/v1\/?/, '').replace(/\/+$/, '')
    const method = req.method.toUpperCase()
    const range = req.headers.get('range')

    try {
      if (rest === 'status' && method === 'GET') return new Response(null, { status: 200 })
      if (rest === 'version' && method === 'GET') return new Response(STORAGE_VERSION, { headers: { 'content-type': 'text/plain; charset=utf-8' } })

      // ── buckets ──
      if (rest === 'bucket' && method === 'POST') return await this.createBucket(req, ctx)
      if (rest === 'bucket' && method === 'GET') return await this.listBuckets(req, ctx, url.searchParams)
      const bucketMatch = rest.match(/^bucket\/([^/]+)$/)
      if (bucketMatch && method === 'GET') return await this.getBucket(ctx, dec(bucketMatch[1]), url.searchParams.get('include') === 'lifecycle')
      if (bucketMatch && method === 'PUT') return await this.updateBucket(req, ctx, dec(bucketMatch[1]))
      if (bucketMatch && method === 'DELETE') return await this.deleteBucket(ctx, dec(bucketMatch[1]))
      const lifecycleMatch = rest.match(/^bucket\/([^/]+)\/lifecycle$/)
      if (lifecycleMatch) {
        if (method === 'GET') return json(200, await this.lifecycle(ctx, dec(lifecycleMatch[1])))
        if (method === 'PUT') return await this.putLifecycle(req, ctx, dec(lifecycleMatch[1]))
        if (method === 'DELETE') return await this.deleteLifecycle(ctx, dec(lifecycleMatch[1]))
      }
      const emptyMatch = rest.match(/^bucket\/([^/]+)\/empty$/)
      if (emptyMatch && method === 'POST') return await this.emptyBucket(ctx, dec(emptyMatch[1]))

      // ── objects ──
      const parts = pathParts(url)
      const saveAs = url.searchParams.get('download')
      const versionId = url.searchParams.get('versionId') ?? undefined

      // ── resumable (TUS) uploads: /upload/resumable[/:id] ──
      if (parts[0] === 'upload' && parts[1] === 'resumable') {
        return await this.handleTus(req, ctx, url, parts.slice(2))
      }

      // ── image transforms: /render/image/{authenticated,public,sign}/:bucket/:path ──
      // (see image-transform.ts)
      if (parts[0] === 'render' && parts[1] === 'image' && parts.length >= 5 && (method === 'GET' || method === 'HEAD')) {
        return await this.renderTransformed(req, ctx, url, parts[2], parts[3], parts.slice(4).join('/'))
      }

      if (parts[0] === 'cdn' && method === 'DELETE') return await this.purgeCache(ctx, url)

      if (parts[0] !== 'object') return noRoute(req, url)

      if (parts[1] === 'move' && method === 'POST') return await this.moveOrCopy(req, ctx, 'move')
      if (parts[1] === 'copy' && method === 'POST') return await this.moveOrCopy(req, ctx, 'copy')

      if (parts[1] === 'list-v2' && parts.length === 3 && method === 'POST') {
        return await this.listObjectsV2(req, ctx, decodeURIComponent(parts[2]))
      }
      if (parts[1] === 'list' && parts.length === 3 && method === 'POST') {
        return await this.listObjects(req, ctx, parts[2])
      }
      if (parts[1] === 'public' && parts.length >= 4 && (method === 'GET' || method === 'HEAD')) {
        return await this.download(NOBODY, parts[2], parts.slice(3).join('/'), { head: method === 'HEAD', range, saveAs, versionId })
      }
      if (parts[1] === 'authenticated' && parts.length >= 4 && (method === 'GET' || method === 'HEAD')) {
        return await this.download(ctx, parts[2], parts.slice(3).join('/'), { head: method === 'HEAD', range, saveAs, versionId })
      }
      if (parts[1] === 'sign' && parts.length === 3 && method === 'POST') {
        return await this.signUrls(req, ctx, parts[2])
      }
      if (parts[1] === 'sign' && parts.length >= 4 && method === 'POST') {
        return await this.signUrl(req, ctx, parts[2], parts.slice(3).join('/'))
      }
      if (parts[1] === 'sign' && parts.length >= 4 && (method === 'GET' || method === 'HEAD')) {
        return await this.redeemSignedUrl(url, parts[2], parts.slice(3).join('/'), { head: method === 'HEAD', range, saveAs })
      }
      if (parts[1] === 'upload' && parts[2] === 'sign' && parts.length >= 5) {
        const bucket = parts[3]
        const key = parts.slice(4).join('/')
        if (method === 'POST') return await this.signUploadUrl(req, ctx, bucket, key)
        if (method === 'PUT') return await this.redeemSignedUpload(req, url, bucket, key)
      }
      if (parts[1] === 'info' && parts.length >= 4 && (method === 'GET' || method === 'HEAD')) {
        // /object/info/[public|authenticated/]:bucket/:key
        const scoped = (parts[2] === 'public' || parts[2] === 'authenticated') && parts.length >= 5
        const res = await this.objectInfo(scoped && parts[2] === 'public' ? NOBODY : ctx, scoped ? parts[3] : parts[2], parts.slice(scoped ? 4 : 3).join('/'), versionId)
        return method === 'HEAD' ? new Response(null, { status: res.status, headers: res.headers }) : res
      }

      // plain /object/:bucket[/:path...]
      const bucket = parts[1]
      const key = parts.slice(2).join('/')
      if (key === '' && method === 'DELETE') return await this.removeObjects(req, ctx, bucket)
      if (key !== '') {
        if (method === 'POST' || method === 'PUT') return await this.upload(req, ctx, bucket, key)
        if (method === 'GET' || method === 'HEAD') return await this.download(ctx, bucket, key, { head: method === 'HEAD', range, saveAs, versionId })
        if (method === 'DELETE') return await this.removeOne(ctx, bucket, key, versionId)
      }
      return noRoute(req, url)
    } catch (e) {
      return this.errorResponse(e)
    }
  }

  /** `DELETE /cdn[/:bucket[/:path]]`: make the CDN drop its copies. Only for service_role. */
  private async purgeCache(ctx: RequestContext, url: URL): Promise<Response> {
    if (ctx.role !== 'service_role') {
      return json(403, { statusCode: '403', error: 'Unauthorized', message: 'Access denied: Invalid role', code: 'AccessDenied' })
    }
    const [, bucket = '', path] = /^\/storage\/v1\/cdn(?:\/([^/]*)(?:\/(.*))?)?$/.exec(url.pathname) ?? []
    const flag = url.searchParams.get('transformations')
    if (flag !== null && flag !== 'true' && flag !== 'false') return storageError(400, 'Error', 'querystring/transformations must be boolean')
    const only = flag === 'true'
    let purge: Purge
    if (bucket === '' && path === undefined) purge = { type: only ? 'tenant-transforms' : 'tenant' }
    else {
      const name = dec(bucket)
      if (name === '' || !validBucketName(name)) return storageError(400, 'InvalidBucketName', 'Bucket name invalid')
      if (path === undefined) purge = { type: only ? 'bucket-transforms' : 'bucket', bucket: name }
      else {
        const objectName = dec(path)
        const bad = invalidObjectKey(objectName)
        if (bad) return storageError(400, 'InvalidKey', bad)
        const versionId = url.searchParams.get('versionId')
        if (versionId !== null && !UUID.test(versionId)) return storageError(400, 'InvalidParameter', 'versionId must be a UUID')
        if (versionId !== null && only) return storageError(400, 'InvalidParameter', 'versionId cannot be combined with transformations')
        const of = { bucket: name, objectName }
        purge = only ? { type: 'object-transforms', ...of } : versionId !== null ? { type: 'object-version', ...of, versionId } : { type: 'object', ...of }
      }
    }
    if (!this.cdn) return storageError(400, 'MissingParameter', 'Missing Required Parameter CDN_PURGE_ENDPOINT_URL is not set')
    try {
      await this.cdn.purge([purge])
    } catch (e) {
      this.config.log?.(`[cdn] ${(e as Error).message}`)
      return storageError(500, 'internal', 'Error purging cache', 'InternalError')
    }
    return json(200, { message: 'success' })
  }

  private errorResponse(e: unknown): Response {
    if (e instanceof ImageTransformError) {
      return e.status === 429
        ? json(429, { statusCode: '429', error: 'too_many_requests', message: e.message, code: 'SlowDown' })
        : storageError(e.status, 'InvalidRequest', e.message)
    }
    if (e instanceof StorageValidationError) return storageError(400, 'InvalidRequest', e.message)
    if (e instanceof ApiError) return storageError(e.status, String(e.body.error), e.message, typeof e.body.code === 'string' ? e.body.code : undefined)
    if (e instanceof URIError) return storageError(400, 'InvalidRequest', 'the path is not valid percent-encoding')
    const pg = e as { code?: string; message?: string }
    if (pg.code === '23505') return storageError(409, 'Duplicate', 'The resource already exists')
    if (pg.code === 'ENOENT' || pg.message?.startsWith('storage object missing')) return noObject()
    if (pg.code === '42501') {
      return storageError(403, 'Unauthorized', deniedMessage(e))
    }
    if (pg.code === 'P0001' && pg.message?.startsWith('Cannot transition bucket versioning')) return storageError(400, 'InvalidParameter', pg.message)
    return storageError(500, 'internal', e instanceof Error ? e.message : String(e), 'InternalError')
  }

  // ── buckets ─────────────────────────────────────────────────────────────

  // Each of these runs as the caller, so the policies on storage.buckets decide. The S3 protocol uses them too.

  /** A bucket the caller may see. @throws ApiError 404 */
  async findBucket(ctx: RequestContext, id: string): Promise<BucketRow> {
    const res = await this.db.queryAs<BucketRow>(ctx, `select * from storage.buckets where id = $1`, [id])
    if (!res.rows[0]) throw new ApiError(404, { error: 'Bucket not found', message: 'Bucket not found' })
    return res.rows[0]
  }

  /** The buckets the caller may see. `tail` follows the table name: a filter, an order, a page. */
  async findBuckets(ctx: RequestContext, tail: string, params: unknown[] = []): Promise<BucketRow[]> {
    return (await this.db.queryAs<BucketRow>(ctx, `select * from storage.buckets ${tail}`, params)).rows
  }

  /** @throws ApiError 400 for a bad name, 409 when it is taken */
  async insertBucket(ctx: RequestContext, b: { id: string; name: string; public: boolean; fileSizeLimit?: number | null; allowedMimeTypes?: string[] | null; versioning?: Versioning }): Promise<void> {
    if (![b.id, b.name].every((n) => n === n.trim() && validBucketName(n) && !n.endsWith(ICEBERG_SUFFIX))) {
      throw new ApiError(400, { error: 'Invalid Input', message: 'Bucket name invalid' })
    }
    this.checkVersioning(b.versioning)
    try {
      // nothing is returned: the caller may be allowed to make a bucket and not to see it
      await this.db.queryAs(
        ctx,
        `insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types, versioning_status, owner, owner_id)
         values ($1, $2, $3, $4, $5, $6, $7::text::uuid, $8::text)`,
        [b.id, b.name, b.public, b.fileSizeLimit ?? null, b.allowedMimeTypes ?? null, b.versioning ?? 'DISABLED', ...ownerColumns(ctx)]
      )
    } catch (e) {
      if ((e as { code?: string }).code !== '23505') throw e
      throw new ApiError(409, { error: 'Duplicate', message: 'The resource already exists', code: 'BucketAlreadyExists' })
    }
  }

  /** @throws ApiError 409 when the bucket holds anything, also what the caller can't see; 404 when it isn't there for them */
  async removeBucket(ctx: RequestContext, id: string): Promise<void> {
    const notEmpty = () => new ApiError(409, { error: 'ResourceNotEmpty', message: 'The bucket you tried to delete is not empty' })
    const missing = () => new ApiError(404, { error: 'Bucket not found', message: 'Bucket not found' })
    if (!(await this.loadBucket(id))) throw missing()
    if ((await this.db.query(`select 1 from storage.objects where bucket_id = $1 limit 1`, [id])).rows.length > 0) throw notEmpty()
    const res = await this.db.queryAs(ctx, `delete from storage.buckets where id = $1 returning id`, [id]).catch((e) => {
      throw (e as { code?: string }).code === '23503' ? notEmpty() : e // an upload got in between
    })
    if (res.rows.length === 0) throw missing()
  }

  private async createBucket(req: Request, ctx: RequestContext): Promise<Response> {
    const body = await bucketBody(req, ['DISABLED', 'ENABLED'])
    const { name, id } = body as { name?: string; id?: string }
    if (name === undefined) return storageError(400, 'Error', "body must have required property 'name'")
    await this.insertBucket(ctx, {
      id: id || name,
      name,
      public: body.public ?? false,
      fileSizeLimit: this.bucketSizeLimit(body.file_size_limit),
      allowedMimeTypes: mimeList(body.allowed_mime_types),
      versioning: body.versioning_status,
    })
    return json(200, { name })
  }

  /** The size limit a bucket is given; it can't be above the project's. */
  private bucketSizeLimit(v: number | string | null | undefined): number | null {
    const limit = parseSizeLimit(v)
    const max = this.config.defaultFileSizeLimit
    if (limit !== null && max !== undefined && limit > max) {
      throw new ApiError(413, { error: 'Payload too large', message: 'The object exceeded the maximum allowed size' })
    }
    return limit
  }

  private async listBuckets(req: Request, ctx: RequestContext, query: URLSearchParams): Promise<Response> {
    const params: unknown[] = []
    const search = query.get('search')
    let tail = search ? `where name ilike $${params.push(`%${likeEscape(search)}%`)}` : ''
    const column = query.get('sortColumn') ?? 'created_at'
    const order = query.get('sortOrder') ?? 'asc'
    if (!['id', 'name', 'created_at', 'updated_at'].includes(column) || !['asc', 'desc'].includes(order)) {
      return storageError(400, 'Error', 'querystring/sortColumn or sortOrder must be equal to one of the allowed values')
    }
    tail += ` order by ${column} ${order}`
    for (const name of ['limit', 'offset']) {
      const raw = query.get(name)
      if (!raw) continue
      const n = Number(raw)
      if (!Number.isSafeInteger(n) || n < 0) return storageError(400, 'Error', `querystring/${name} must be a non-negative integer`)
      tail += ` ${name} $${params.push(n)}`
    }
    const rows = await this.findBuckets(ctx, tail, params)
    if (refusesBucketType(req.headers)) {
      return json(200, rows.map((b) => ({ ...bucketJson(b), versioning_status: undefined })))
    }
    return json(200, rows.map((b) => ({ ...bucketJson(b), type: b.type ?? 'STANDARD' })))
  }

  private async getBucket(ctx: RequestContext, id: string, includeLifecycle = false): Promise<Response> {
    const bucket = await this.findBucket(ctx, id)
    return json(200, { ...bucketJson(bucket), ...(includeLifecycle ? { lifecycle: bucket.lifecycle_configuration ?? null } : {}) })
  }

  // ── bucket lifecycle ──

  /** The rules for a bucket the caller may see. @throws ApiError 404 without a bucket, or without rules */
  async lifecycle(ctx: RequestContext, id: string): Promise<LifecycleConfiguration> {
    const { lifecycle_configuration: config } = await this.findBucket(ctx, id)
    if (!config) throw new ApiError(404, { error: 'NoSuchLifecycleConfiguration', message: 'The lifecycle configuration does not exist' })
    return config
  }

  /** Set the rules for a bucket, or take them away, if the caller may change it; the columns are the server's to write. */
  async setLifecycle(ctx: RequestContext, id: string, config: LifecycleConfiguration | null): Promise<void> {
    await this.findBucket(ctx, id)
    const may = await this.db.queryAs(ctx, `update storage.buckets set public = public where id = $1 returning id`, [id])
    if (may.rows.length === 0) throw new ApiError(403, { error: 'Unauthorized', message: RLS_DENIED })
    await this.db.query(`update storage.buckets set lifecycle_configuration = $2::jsonb, lifecycle_configuration_generation = $3::uuid where id = $1`, [
      id, config && JSON.stringify(config), config && crypto.randomUUID(),
    ])
    if (config) void this.expireVersions()
  }

  private async putLifecycle(req: Request, ctx: RequestContext, bucketId: string): Promise<Response> {
    let config: LifecycleConfiguration
    try {
      config = lifecycleFromJson(await req.json().catch(() => null))
    } catch (e) {
      if (e instanceof LifecycleError) return storageError(400, 'InvalidParameter', e.message)
      throw e
    }
    await this.setLifecycle(ctx, bucketId, config)
    return json(200, config)
  }

  private async deleteLifecycle(ctx: RequestContext, bucketId: string): Promise<Response> {
    await this.setLifecycle(ctx, bucketId, null)
    return json(200, { message: 'Successfully deleted' })
  }

  private expiryLoop = new IntervalLoop()
  private expiring: Promise<void> | null = null

  /** Delete versions as they fall due. The rules count in days, so now and then is often enough. */
  startLifecycle(): void {
    if (this.expiryLoop.running) return
    this.expiryLoop.start(EXPIRY_INTERVAL_MS, () => this.expireVersions(), true)
  }

  /** Stop that, once the round under way is done. */
  async stopLifecycle(): Promise<void> {
    await this.expiryLoop.stop()
    await this.expiring
  }

  /** One round over every bucket that has rules, as of `now`. Rounds never overlap. */
  expireVersions(now?: Date): Promise<void> {
    if (this.db.engine.minimalBootstrap) return Promise.resolve()
    const round = async () => {
      try {
        const { rows } = await this.db.query<{ id: string; config: LifecycleConfiguration }>(
          `select id, lifecycle_configuration as config from storage.buckets where lifecycle_configuration is not null and versioning_status <> 'DISABLED'`
        )
        for (const { id, config } of rows) {
          const count = await this.rows.expire(id, expiries(config, now))
          if (count > 0) this.config.log?.(`[storage] ${id}: ${count} old version(s) deleted by its lifecycle rules`)
        }
      } catch (e) {
        this.config.log?.(`[storage] lifecycle round failed, will try again: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    const run = (this.expiring ?? Promise.resolve()).then(round)
    this.expiring = run
    return run
  }

  private async updateBucket(req: Request, ctx: RequestContext, id: string): Promise<Response> {
    const body = await bucketBody(req, ['ENABLED', 'SUSPENDED'])
    if (!validBucketName(id)) return storageError(400, 'Invalid Input', 'Bucket name invalid')
    if (['public', 'file_size_limit', 'allowed_mime_types', 'versioning_status'].every((k) => (body as Record<string, unknown>)[k] === undefined)) {
      return storageError(400, 'Error', "body must have required property 'public'")
    }
    this.checkVersioning(body.versioning_status)
    // only what the body names changes (null clears a limit or a mime list); the rest stays as it was
    const changed = await this.changeBucket(
      ctx,
      `set public = coalesce($2, public),
           file_size_limit = case when $3::boolean then $4 else file_size_limit end,
           allowed_mime_types = case when $5::boolean then $6 else allowed_mime_types end,
           versioning_status = coalesce($7, versioning_status)`,
      [
        id, body.public ?? null,
        body.file_size_limit !== undefined, this.bucketSizeLimit(body.file_size_limit),
        body.allowed_mime_types !== undefined, mimeList(body.allowed_mime_types), body.versioning_status ?? null,
      ]
    )
    return changed ? json(200, { message: 'Successfully updated' }) : noBucket()
  }

  /** Update a bucket (`$1` is its id) as the caller. False when it isn't there for them. */
  private async changeBucket(ctx: RequestContext, set: string, params: unknown[]): Promise<boolean> {
    return (await this.db.queryAs(ctx, `update storage.buckets ${set}, updated_at = now() where id = $1 returning id`, params)).rows.length > 0
  }

  /** @throws ApiError 400 for versions on the reduced engine, which can't keep them */
  private checkVersioning(status: Versioning | undefined): void {
    if (!this.db.engine.minimalBootstrap || !status || status === 'DISABLED') return
    throw new ApiError(400, { error: 'FeatureNotEnabled', message: 'Object versioning needs a full PostgreSQL engine' })
  }

  /** Turn versioning on, or suspend it, as the caller. @throws ApiError 404 */
  async setVersioning(ctx: RequestContext, id: string, status: Versioning): Promise<void> {
    this.checkVersioning(status)
    if (await this.changeBucket(ctx, `set versioning_status = $2`, [id, status])) return
    await this.findBucket(ctx, id)
    throw new ApiError(403, { error: 'Unauthorized', message: RLS_DENIED })
  }

  private async deleteBucket(ctx: RequestContext, id: string): Promise<Response> {
    await this.removeBucket(ctx, id)
    return json(200, { message: 'Successfully deleted' })
  }

  private async emptyBucket(ctx: RequestContext, id: string): Promise<Response> {
    // it takes every object, whatever the policies say, so it is for the service role alone, as on Supabase
    if (ctx.role !== 'service_role') throw new ApiError(403, { error: 'Unauthorized', message: 'Access denied: Invalid role' })
    await this.findBucket(ctx, id)
    await this.rows.clear(id)
    return json(200, { message: 'Empty bucket has been queued. Completion may take up to an hour.' })
  }

  // ── objects ─────────────────────────────────────────────────────────────

  private async loadBucket(id: string): Promise<BucketRow | null> {
    const res = await this.db.query(`select * from storage.buckets where id = $1`, [id])
    return (res.rows[0] as BucketRow) ?? null
  }

  private async upload(req: Request, ctx: RequestContext, bucketId: string, key: string, signed = false, tokenUpsert = false): Promise<Response> {
    const keyErr = invalidObjectKey(key)
    if (keyErr) return storageError(400, 'InvalidKey', keyErr)
    const bucket = await this.loadBucket(bucketId)
    if (!bucket) return noBucket()

    // PUT is an update (upsert) of an object path; a signed upload is a PUT too but, as in Supabase, only x-upsert allows replacing
    const upsert = signed ? tokenUpsert : (req.headers.get('x-upsert') ?? 'false').toLowerCase() === 'true' || req.method === 'PUT'
    let contentType = req.headers.get('content-type') ?? 'application/octet-stream'
    let cacheControl = req.headers.get('cache-control') ?? 'no-cache'
    let contentEncoding = req.headers.get('content-encoding') || null
    let userMetadata: Record<string, unknown> | null = parseUserMetadata(req.headers.get('x-metadata'), true)
    const sizeLimit = this.sizeLimitFor(bucket)
    const replaces = upsert ? { bucketId, key } : undefined

    // Refuse an oversized body from its declared length, before buffering it.
    const declared = Number(req.headers.get('content-length') ?? NaN)
    if (Number.isFinite(declared) && declared > 0) {
      const payload = contentType.startsWith('multipart/form-data') ? Math.max(0, declared - MULTIPART_SLACK) : declared
      if (sizeLimit != null && payload > sizeLimit) {
        return storageError(413, 'Payload too large', 'The object exceeded the maximum allowed size')
      }
      const refused = await this.checkQuota(payload, replaces)
      if (refused) return refused
    }

    const large = !(declared <= STREAM_OVER)
    // before a large file takes up any space; a small one is checked as it is written
    const mayWrite = async () => {
      const size = declared || 0
      if (large) await this.checkWrite(ctx, { bucketId, key, metadata: { size, contentLength: size, mimetype: contentType }, upsert })
    }
    const body = large && req.body ? iterateStream(req.body) : once(await req.bytes())
    let received: Received
    if (contentType.startsWith('multipart/form-data')) {
      const boundary = contentType.match(/boundary="?([^";]+)"?/)?.[1]
      if (!boundary) return storageError(400, 'InvalidRequest', 'multipart body without boundary')
      let staged: Received | undefined
      try {
        const form = await readUploadForm(body, boundary, async (file) => {
          contentType = normalizeContentType(file.contentType)
          this.checkMime(bucket, contentType)
          await mayWrite()
          staged = await this.receive(file.chunks, large, sizeLimit, replaces)
          return staged
        })
        received = form.file
        cacheControl = form.fields.get('cacheControl') ?? cacheControl
        contentEncoding = form.fields.get('contentEncoding') || contentEncoding
        userMetadata = parseUserMetadata(form.fields.get('metadata') ?? null, false) ?? userMetadata
      } catch (e) {
        if (staged) await this.discard(staged)
        throw e
      }
    } else {
      contentType = normalizeContentType(contentType)
      this.checkMime(bucket, contentType)
      await mayWrite()
      received = await this.receive(body, large, sizeLimit, replaces)
    }

    const done = await this.persistObject(ctx, bucketId, key, received, contentType, cacheControl, upsert, {
      contentEncoding,
      userMetadata: userMetadata ?? {},
      versioning: large ? undefined : bucket.versioning_status, // a large one took long enough to look again
    })
    return done instanceof Response ? done : json(200, { Key: `${bucketId}/${key}`, Id: done })
  }

  private checkMime(bucket: BucketRow, contentType: string): void {
    const base = rejectedMime(bucket, contentType)
    if (base !== null) throw new ApiError(415, { statusCode: '415', error: 'invalid_mime_type', message: `mime type ${base} is not supported` })
  }

  /** Take in a file's bytes: into memory, or into storage as they arrive when it is large. */
  private async receive(
    chunks: AsyncIterable<Uint8Array>,
    large: boolean,
    limit?: number,
    replaces?: { bucketId: string; key: string }
  ): Promise<Received> {
    const totals: ByteTotals = { size: 0, md5: new Bun.CryptoHasher('md5') }
    const held = new Held()
    const quotaGuard = large ? await this.quotaGuard(held, '', replaces) : undefined
    const body = counted(chunks, totals, (size) => {
      if (limit != null && size > limit) {
        throw new ApiError(413, {
          statusCode: '413',
          error: 'Payload too large',
          message: 'The object exceeded the maximum allowed size',
        })
      }
      return quotaGuard?.(size)
    })
    let source: Received['source']
    if (large) {
      source = `${STAGING}/put/${crypto.randomUUID()}`
      try {
        await putFromIterable(this.driver, source, body)
      } catch (e) {
        this.release(held)
        await this.driver.delete(source).catch(() => {})
        throw e
      }
    } else {
      const parts: Uint8Array[] = []
      for await (const c of body) parts.push(c)
      source = concatBytes(parts)
    }
    return { size: totals.size, md5Hex: totals.md5.digest('hex'), source, held }
  }

  private async discard(received: Received): Promise<void> {
    if (received.held) this.release(received.held)
    if (typeof received.source === 'string') await this.driver.delete(received.source).catch(() => {})
  }

  /** Serve /render/image/*: authorise and load like a plain download, then transform. */
  private async renderTransformed(
    req: Request,
    ctx: RequestContext,
    url: URL,
    kind: string,
    bucketId: string,
    key: string
  ): Promise<Response> {
    let row: ObjectRow | Response
    let transform: ImageTransform
    if (kind === 'sign') {
      // the token fixes the transform; query parameters must not change it
      const signed = await this.signedObject(url, bucketId, key)
      row = signed.row
      transform = parseTransform((signed.claims.transform ?? {}) as Record<string, unknown>)
    } else if (kind === 'public' || kind === 'authenticated') {
      transform = parseTransform(url.searchParams)
      row = await this.readable(kind === 'public' ? NOBODY : ctx, bucketId, key, url.searchParams.get('versionId') ?? undefined)
    } else {
      return noRoute(req, url)
    }
    if (row instanceof Response) return row
    const path = objectPath(row)
    const source = await this.serveObject(row, { saveAs: url.searchParams.get('download') })
    if (source.status === 200 && (await this.unreadableHeif(source, path))) {
      await source.body?.cancel()
      return storageError(400, 'InvalidRequest', 'The source image is invalid or unsupported for rendering')
    }
    const out = await renderImage(req, source, path, transform, () => {
      if (this.warnedTransform) return
      this.warnedTransform = true
      this.config.log?.(
        '[storage] GIF, animated WebP, HEIC/AVIF and TIFF images cannot be transformed — serving the ' +
          'original object unchanged (this warning is shown once per process).'
      )
    })
    const applied = [transformationsHeader(transform), gravityHeader(transform)].filter(Boolean).join(',')
    if (applied) out.headers.set('x-transformations', applied)
    return out
  }

  /** Whether a HEIC/AVIF object names no brand that is one, which imgproxy refuses to render. */
  private async unreadableHeif(source: Response, path: string): Promise<boolean> {
    if (!/^image\/(hei[cf]|avif)/i.test(source.headers.get('content-type') ?? '')) return false
    const size = Number(source.headers.get('content-length'))
    const stream = size > 0 ? await openRead(this.driver, path, 0, Math.min(size, 256) - 1) : null
    if (!stream) return true
    const head = Buffer.from(await new Response(stream).arrayBuffer()).toString('latin1')
    if (head.slice(4, 8) !== 'ftyp') return true
    const box = head.slice(8, Buffer.from(head.slice(0, 4), 'latin1').readUInt32BE())
    // the major brand, a version number, then the compatible brands
    return !(box.match(/[^]{4}/g) ?? []).some((brand, i) => i !== 1 && /^(hei[cxms]|hev[cxms]|avi[fs])$/.test(brand))
  }

  /** Make received bytes an object. Returns its id, or the response to send when the quota refuses it. */
  private async persistObject(
    ctx: RequestContext,
    bucketId: string,
    key: string,
    received: Received,
    contentType: string,
    cacheControl: string,
    upsert: boolean,
    extra: { contentEncoding?: string | null; userMetadata?: Record<string, unknown> | null; version?: string; versioning?: Versioning } = {}
  ): Promise<string | Response> {
    const { size, md5Hex, source } = received
    const metadata = {
      eTag: `"${md5Hex}"`,
      size,
      mimetype: contentType,
      cacheControl: normalizeCacheControl(cacheControl),
      ...(extra.contentEncoding ? { contentEncoding: extra.contentEncoding } : {}),
      lastModified: new Date().toISOString(),
      contentLength: size,
      httpStatusCode: 200,
    }
    if (received.held) this.release(received.held) // from here the check at commit covers it
    try {
      const { userMetadata, version, versioning } = extra
      const done = await this.commitObject(ctx, { bucketId, key, metadata, userMetadata, size, upsert, version, versioning }, (path) =>
        typeof source === 'string' ? moveObject(this.driver, source, path) : this.driver.put(path, source)
      )
      if (done.refused === undefined) return done.row.id
      await this.discard(received)
      return storageError(413, 'storage_quota_exceeded', done.refused)
    } catch (e) {
      await this.discard(received)
      throw e
    }
  }

  // ── resumable (TUS) uploads ───────────────────────────────────────────────
  // A minimal TUS 1.0.0 server (creation, creation-with-upload, core PATCH,
  // termination) for supabase-js's resumable uploads.

  /** Take up the resumable uploads that were under way when the server stopped. Call once at boot, before serving. */
  async loadUploads(): Promise<void> {
    for (const { id, state, startedAt, pieces } of await this.unfinished.all<TusTarget>('tus')) {
      const upload: TusUpload = { ...state, offset: 0, chunkKeys: [], held: new Held(), md5: null, busy: false, touched: (pieces.at(-1)?.storedAt ?? startedAt).getTime() }
      const { rows } = await this.db.query('select 1 from storage.objects where bucket_id = $1 and name = $2 and version = $3', [state.bucketId, state.key, state.version])
      for (const p of pieces) {
        // (what a power cut took away is sent again)
        if (p.n !== upload.chunkKeys.length || (this.driver.size && (await this.driver.size(p.staged)) !== p.size)) break
        upload.chunkKeys.push(p.staged)
        upload.offset += p.size
      }
      if (upload.chunkKeys.length < pieces.length) await this.unfinished.trim(id, upload.chunkKeys.length)
      this.hold(upload.held, '', upload.offset)
      this.tusUploads.set(id, upload)
      if (rows.length > 0) await this.dropTus(id, upload) // it was finished after all
    }
    await this.sweepTus()
  }

  /** Whether these staged bytes belong to a resumable upload that is under way. */
  keepsPiece(key: string): boolean {
    const version = key.startsWith(`${STAGING}/tus/`) ? key.split('/')[2] : ''
    return version !== '' && [...this.tusUploads.values()].some((u) => u.version === version)
  }

  /** Answer a resumable-upload request. Errors keep their real status and are plain text, as Supabase's TUS server sends them. */
  private async handleTus(req: Request, ctx: RequestContext, url: URL, segments: string[]): Promise<Response> {
    let res: Response
    try {
      res = await this.tusRequest(req, ctx, url, segments)
    } catch (e) {
      res = this.errorResponse(e)
    }
    if (res.status >= 400 && res.headers.get('content-type')?.startsWith('application/json')) {
      const { statusCode, message } = (await res.json()) as { statusCode: string; message: string }
      res = new Response(message, { status: Number(statusCode) })
    }
    res.headers.set('tus-resumable', TUS_VERSION)
    res.headers.set('access-control-expose-headers', TUS_EXPOSE_HEADERS)
    if (req.method !== 'OPTIONS' && !res.headers.has('cache-control')) res.headers.set('cache-control', 'no-store')
    return res
  }

  private async tusRequest(req: Request, ctx: RequestContext, url: URL, segments: string[]): Promise<Response> {
    const { method, headers } = req
    const refuse = (status: number, message: string) => new Response(`${message}\n`, { status })
    if (method === 'OPTIONS') {
      const max = this.config.defaultFileSizeLimit
      return new Response(null, {
        status: 204,
        headers: {
          'tus-version': TUS_VERSION,
          'tus-extension': 'creation,creation-with-upload,termination,expiration',
          ...(max ? { 'tus-max-size': String(max) } : {}),
          'access-control-allow-methods': 'POST, GET, HEAD, PATCH, DELETE, OPTIONS',
          'access-control-allow-headers':
            headers.get('access-control-request-headers') ??
            'Authorization, ApiKey, Content-Type, Tus-Resumable, Upload-Length, Upload-Metadata, Upload-Offset, X-Upsert, X-Signature',
          'access-control-max-age': '86400',
        },
      })
    }
    if (headers.get('tus-resumable') === null) return refuse(412, 'Tus-Resumable Required')
    const signed = segments[0] === 'sign'
    const id = segments[signed ? 1 : 0] ?? ''
    // /sign: the token of a signed upload URL stands in for a key, on every request and for its own object only
    const signedFor = async (bucketId: string, key: string): Promise<boolean | undefined> => {
      if (!signed) return undefined
      const token = headers.get('x-signature')
      if (!token) throw new ApiError(400, { error: 'InvalidSignature', message: 'Missing x-signature header' })
      const claims = await this.signedClaims(token, 'upload', bucketId, key)
      ctx = signedUploader(claims)
      return claims.upsert === true
    }

    // POST /upload/resumable — create a new upload
    if (id === '' && method === 'POST') {
      const rawLength = headers.get('upload-length')
      if (rawLength === null) return refuse(400, 'Upload-Length or Upload-Defer-Length header required')
      const length = Number(rawLength)
      if (!/^\d+$/.test(rawLength) || !Number.isSafeInteger(length)) return refuse(400, 'Invalid upload-length')
      const rawMetadata = headers.get('upload-metadata')
      if (!rawMetadata) return storageError(400, 'InvalidRequest', 'Metadata header is required')
      const meta = parseTusMetadata(rawMetadata)
      const bucketId = meta.bucketName ?? ''
      const key = meta.objectName ?? ''
      if (!validBucketName(bucketId)) return storageError(400, 'Invalid Input', 'Bucket name invalid')
      const keyErr = invalidObjectKey(key)
      if (keyErr) return storageError(400, 'InvalidKey', keyErr)
      const upsert = (await signedFor(bucketId, key)) ?? headers.get('x-upsert')?.toLowerCase() === 'true'
      const bucket = await this.loadBucket(bucketId)
      if (!bucket) return noBucket()
      const sizeLimit = this.sizeLimitFor(bucket)
      if (sizeLimit != null && length > sizeLimit) return refuse(413, 'Maximum size exceeded')
      // Refuse before taking any bytes; re-checked when it completes.
      const refused = await this.checkQuota(length, upsert ? { bucketId, key } : undefined)
      if (refused) return refused
      const mimetype = normalizeContentType(meta.contentType)
      this.checkMime(bucket, mimetype)
      const userMetadata = parseTusUserMetadata(meta.metadata)
      await this.checkWrite(ctx, { bucketId, key, metadata: { size: length, contentLength: length, mimetype }, userMetadata, upsert })
      await this.sweepTus()
      const version = crypto.randomUUID()
      const uploadId = Buffer.from(`${bucketId}/${key}/${version}`).toString('base64url')
      const target: TusTarget = {
        version,
        rawMetadata,
        userMetadata,
        contentEncoding: meta.contentEncoding || null,
        bucketId,
        key,
        contentType: mimetype,
        cacheControl: /^\d+$/.test(meta.cacheControl ?? '') ? meta.cacheControl : 'no-cache',
        upsert,
        length,
        ctx,
      }
      const upload: TusUpload = { ...target, offset: 0, chunkKeys: [], held: new Held(), md5: new Bun.CryptoHasher('md5'), busy: false, touched: Date.now() }
      await this.unfinished.add('tus', uploadId, target)
      this.tusUploads.set(uploadId, upload)

      // creation-with-upload: an initial chunk may ride along on the POST
      let done: Response | Record<string, string> = {}
      if (length === 0 || (headers.get('content-type') ?? '').includes('application/offset+octet-stream')) {
        done = await this.appendTus(uploadId, upload, req)
        if (done instanceof Response) return done
      }
      return new Response(null, {
        status: 201,
        headers: {
          location: `${url.origin}/storage/v1/upload/resumable/${signed ? 'sign/' : ''}${uploadId}`,
          'upload-offset': String(upload.offset),
          'upload-expires': tusExpiry(upload),
          ...done,
        },
      })
    }
    if (!['HEAD', 'PATCH', 'DELETE'].includes(method)) return refuse(404, 'Not found')

    const target = /^([^/]+)\/(.+)\/([^/]+)$/s.exec(Buffer.from(id, 'base64url').toString())
    if (!target) return storageError(400, 'InvalidUploadId', 'Invalid upload id')
    const [, bucketId, key, version] = target
    await signedFor(bucketId, key)
    let upload = this.tusUploads.get(id)
    // someone else's upload is as good as absent
    if (upload && ctx.role !== 'service_role' && ownerOf(upload.ctx) !== ownerOf(ctx)) upload = undefined
    // one that is finished is the object it became, if the caller may see that
    const stored = upload ? undefined : await this.storedUpload(ctx, bucketId, key, version)
    if (!upload && !stored) return refuse(404, 'The file for this url was not found')

    if (method === 'HEAD') {
      if (stored) {
        const size = String(stored.metadata?.size ?? 0)
        return new Response(null, { status: 200, headers: { 'upload-offset': size, 'upload-length': size, ...tusDone(stored.id, version) } })
      }
      return new Response(null, {
        status: 200,
        headers: {
          'upload-offset': String(upload!.offset),
          'upload-length': String(upload!.length),
          'upload-metadata': upload!.rawMetadata,
          'upload-expires': tusExpiry(upload!),
        },
      })
    }

    if (method === 'DELETE') {
      if (stored) return refuse(400, 'Cannot terminate an already completed upload')
      await this.dropTus(id, upload!)
      return new Response(null, { status: 204 })
    }

    const rawOffset = headers.get('upload-offset')
    if (rawOffset === null) return refuse(403, 'Upload-Offset header required')
    const type = headers.get('content-type')
    if (type === null) return refuse(403, 'Content-Type header required')
    if (type !== 'application/offset+octet-stream') return refuse(400, 'Invalid content-type')
    if (!/^\d+$/.test(rawOffset)) return refuse(400, 'Invalid upload-offset')
    const offset = upload ? upload.offset : Number(stored!.metadata?.size ?? 0)
    if (Number(rawOffset) !== offset) return refuse(409, 'Upload-Offset conflict')
    if (!upload) return new Response(null, { status: 204, headers: { 'upload-offset': rawOffset, ...tusDone(stored!.id, version) } })
    if (upload.busy) return storageError(423, 'ResourceLocked', 'The resource is locked')
    const done = await this.appendTus(id, upload, req)
    if (done instanceof Response) return done
    return new Response(null, {
      status: 204,
      headers: { 'upload-offset': String(upload.offset), 'upload-expires': tusExpiry(upload), ...done },
    })
  }

  /** The object a finished upload became, unless it has been replaced since. */
  private async storedUpload(ctx: RequestContext, bucketId: string, key: string, version: string): Promise<ObjectRow | undefined> {
    const sql = `select id, metadata from storage.objects where bucket_id = $1 and name = $2 and version = $3`
    return (await this.db.queryAs(ctx, sql, [bucketId, key, version])).rows[0] as ObjectRow | undefined
  }

  /**
   * Store the next chunk; make the object once all of it is in.
   *
   * @returns the headers to add to the answer, or the error to send
   */
  private async appendTus(id: string, upload: TusUpload, req: Request): Promise<Response | Record<string, string>> {
    upload.busy = true
    upload.touched = Date.now()
    try {
      const chunkKey = `${STAGING}/tus/${upload.version}/${upload.chunkKeys.length}`
      if (!upload.md5) {
        upload.md5 = new Bun.CryptoHasher('md5')
        for await (const bytes of this.joined(upload.chunkKeys)) upload.md5.update(bytes)
      }
      // counted on a copy: a chunk that breaks off is sent again
      const totals: ByteTotals = { size: upload.offset, md5: upload.md5.copy() }
      const quotaGuard = await this.quotaGuard(upload.held, '', upload.upsert ? upload : undefined)
      let tooLong = false
      const chunks = counted(req.body ? iterateStream(req.body) : once(new Uint8Array(0)), totals, (size) => {
        tooLong = size > upload.length
        if (tooLong) throw new Error('chunk exceeds the declared Upload-Length')
        return quotaGuard(size)
      })
      try {
        await putFromIterable(this.driver, chunkKey, chunks)
      } catch (e) {
        await this.driver.delete(chunkKey).catch(() => {})
        const live = this.tusUploads.get(id) === upload
        this.hold(upload.held, '', live ? upload.offset : 0)
        if (!tooLong) {
          if (e instanceof ApiError) await this.dropTus(id, upload) // over quota: give the space back
          throw e
        }
        await this.dropTus(id, upload)
        return new Response("upload's size exceeded\n", { status: 413 })
      }
      if (this.tusUploads.get(id) !== upload) {
        this.release(upload.held)
        await this.driver.delete(chunkKey).catch(() => {}) // cancelled meanwhile
        return new Response('The file for this url was not found\n', { status: 404 })
      }
      upload.chunkKeys.push(chunkKey)
      upload.md5 = totals.md5
      const size = totals.size - upload.offset
      upload.offset = totals.size
      if (upload.offset < upload.length) {
        await this.unfinished.piece(id, { n: upload.chunkKeys.length - 1, staged: chunkKey, size, etag: '' })
        return {}
      }

      try {
        let source = upload.chunkKeys[0]
        if (upload.chunkKeys.length > 1) {
          source = `${STAGING}/put/${upload.version}`
          await putFromIterable(this.driver, source, this.joined(upload.chunkKeys))
        }
        const received: Received = { size: upload.length, md5Hex: upload.md5.digest('hex'), source }
        const { version, userMetadata, contentEncoding } = upload
        const done = await this.persistObject(
          upload.ctx,
          upload.bucketId,
          upload.key,
          received,
          upload.contentType,
          upload.cacheControl,
          upload.upsert,
          { version, userMetadata, contentEncoding }
        )
        return done instanceof Response ? done : tusDone(done, version)
      } finally {
        await this.dropTus(id, upload)
      }
    } finally {
      upload.busy = false
    }
  }

  private async *joined(keys: string[]): AsyncGenerator<Uint8Array> {
    for (const key of keys) {
      const stream = await openRead(this.driver, key)
      if (!stream) throw new Error('a chunk of the upload is missing from storage')
      yield* iterateStream(stream)
    }
  }

  private async dropTus(id: string, upload: TusUpload): Promise<void> {
    this.tusUploads.delete(id)
    this.release(upload.held)
    await this.driver.deleteMany(upload.chunkKeys).catch(() => {})
    await this.unfinished.drop(id).catch(() => {}) // (left behind, it is found to be finished or empty at the next start)
  }

  private async sweepTus(): Promise<void> {
    const cutoff = Date.now() - TUS_TTL_MS
    for (const [id, upload] of [...this.tusUploads]) {
      if (upload.touched < cutoff && !upload.busy) await this.dropTus(id, upload)
    }
  }

  /**
   * The object a caller asks to read, or the refusal to send. As on Supabase a public bucket is open to anyone; for the
   * rest the caller's policies decide, and without a token the bucket does not even exist.
   */
  private async readable(ctx: RequestContext, bucketId: string, key: string, versionId?: string): Promise<ObjectRow | Response> {
    if (ctx.claims) {
      const own = await this.visible(ctx, bucketId, key, versionId)
      if (own) return own
    }
    const res = await this.db.query(
      `select b.public as bucket_public, o.* from storage.buckets b
       left join storage.objects o on o.bucket_id = b.id and o.name = $2 and ${which('o.', versionId)} where b.id = $1`,
      versionId ? [bucketId, key, versionId] : [bucketId, key]
    )
    const row = res.rows[0] as (ObjectRow & { bucket_public: boolean }) | undefined
    if (!row || (!ctx.claims && !row.bucket_public)) return noBucket()
    return row.bucket_public && row.id ? row : noObject()
  }

  /** An object, or one version of it, if the caller's policies show it to them. */
  async visible(ctx: RequestContext, bucketId: string, key: string, versionId?: string): Promise<ObjectRow | undefined> {
    const sql = `select * from storage.objects where bucket_id = $1 and name = $2 and ${which('', versionId)}`
    return (await this.db.queryAs<ObjectRow>(ctx, sql, versionId ? [bucketId, key, versionId] : [bucketId, key])).rows[0]
  }

  private async download(ctx: RequestContext, bucketId: string, key: string, o: Serve & { versionId?: string }): Promise<Response> {
    const row = await this.readable(ctx, bucketId, key, o.versionId)
    return row instanceof Response ? row : this.serveObject(row, o)
  }

  /**
   * Answer a download. Honours a single `Range: bytes=…` (206 with only those
   * bytes, or 416 when it starts past the end), which Safari requires before it
   * will play <audio>/<video>; anything else gets the whole object (200).
   */
  private async serveObject(row: ObjectRow, { head = false, range = null, saveAs = null }: Serve): Promise<Response> {
    const path = objectPath(row)
    const meta = row.metadata ?? {}
    // The driver knows whether the bytes are really there; asking a remote one would double the wait.
    const known = Number(meta.size ?? NaN)
    const size = this.driver.size && !(this.driver.isRemote?.(path) && known >= 0) ? await this.driver.size(path) : known
    if (size === null || Number.isNaN(size)) return noObject()
    const contentType = normalizeContentType(String(meta.mimetype ?? 'application/octet-stream'))
    const headers: Record<string, string> = {
      'content-type': contentType,
      'content-length': String(size),
      'accept-ranges': 'bytes',
      'cache-control': String(meta.cacheControl ?? 'no-cache'),
      etag: String(meta.eTag ?? '""'),
      'last-modified': new Date(String(meta.lastModified ?? Date.now())).toUTCString(),
      // never let the browser sniff a different (executable) type
      ...OBJECT_DOWNLOAD_HEADERS,
    }
    // bytes stored encoded go out as stored; the client decodes them
    if (typeof meta.contentEncoding === 'string' && meta.contentEncoding) headers['content-encoding'] = meta.contentEncoding
    // The content-type is attacker-controlled at upload time; force active
    // content to download instead of rendering same-origin (stored-XSS guard).
    if (typeof meta.contentDisposition === 'string' && meta.contentDisposition) {
      headers['content-disposition'] = meta.contentDisposition
    }
    if (saveAs !== null) headers['content-disposition'] = attachment(saveAs)
    const disposition = safeDisposition(contentType, headers['content-disposition'])
    if (disposition) headers['content-disposition'] = disposition

    const span = range === null ? null : parseByteRange(range, size)
    if (span === 'unsatisfiable') {
      return new Response(null, {
        status: 416,
        headers: { ...headers, 'content-length': '0', 'content-range': `bytes */${size}` },
      })
    }
    return streamObject(this.driver, path, size, headers, head, span, noObject)
  }

  private async removeObjects(req: Request, ctx: RequestContext, bucketId: string): Promise<Response> {
    const { prefixes = [] } = (await req.json().catch(() => ({}))) as { prefixes?: (string | { path: string; versionId: string })[] }
    const names: string[] = []
    const versions: { name: string; version: string }[] = []
    if (!Array.isArray(prefixes)) return storageError(400, 'Error', 'body/prefixes must be array')
    for (const p of prefixes) {
      if (typeof p === 'string') names.push(p)
      else if (p && typeof p.path === 'string' && typeof p.versionId === 'string' && Object.keys(p).length === 2) versions.push({ name: p.path, version: p.versionId })
      else return storageError(400, 'Error', 'body/prefixes must be an array of strings or { path, versionId } objects')
    }
    if (prefixes.length === 0) return json(200, [])
    const gone = await this.rows.remove(ctx, bucketId, names, versions)
    return json(200, [...gone.names, ...gone.versions].map((r) => ({ ...objectJson(r), ...versionJson(r) })))
  }

  private async removeOne(ctx: RequestContext, bucketId: string, key: string, versionId?: string): Promise<Response> {
    const gone = await this.rows.remove(ctx, bucketId, versionId ? [] : [key], versionId ? [{ name: key, version: versionId }] : [])
    if (gone.names.length + gone.versions.length > 0) return json(200, { message: 'Successfully deleted' })
    const sql = `select 1 from storage.objects where bucket_id = $1 and name = $2 and ${versionId ? 'version = $3' : 'archived_at is null'}`
    const kept = await this.db.query(sql, versionId ? [bucketId, key, versionId] : [bucketId, key])
    return kept.rows.length > 0 ? storageError(403, 'Unauthorized', 'Access denied') : noObject()
  }

  private async moveOrCopy(req: Request, ctx: RequestContext, mode: 'move' | 'copy'): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as {
      bucketId?: string
      sourceKey?: string
      sourceVersionId?: string
      destinationKey?: string
      destinationBucket?: string
      copyMetadata?: boolean
      metadata?: Record<string, unknown>
    }
    if (!body.bucketId || !body.sourceKey || !body.destinationKey) {
      return storageError(400, 'InvalidRequest', 'bucketId, sourceKey and destinationKey are required')
    }
    if (body.sourceVersionId !== undefined && typeof body.sourceVersionId !== 'string') return storageError(400, 'Error', 'body/sourceVersionId must be string')
    const srcErr = unsafeObjectKey(body.sourceKey)
    if (srcErr) return storageError(400, 'InvalidKey', srcErr)
    const dstErr = invalidObjectKey(body.destinationKey)
    if (dstErr) return storageError(400, 'InvalidKey', dstErr)
    const dstBucket = body.destinationBucket ?? body.bucketId
    const from = { bucketId: body.bucketId, key: body.sourceKey, versionId: body.sourceVersionId }
    const to = { bucketId: dstBucket, key: body.destinationKey }
    const run = mode === 'move' ? () => this.move(ctx, from, to) : () => this.copy(req, ctx, from, to, body)
    // nothing may take the source away, or its place, halfway
    return this.rows.exclusive(to.bucketId, [to.key], run, [{ bucketId: from.bucketId, name: from.key }])
  }

  private async move(ctx: RequestContext, from: Source, to: Source): Promise<Response> {
    const destination = await this.loadBucket(to.bucketId)
    if (!destination) return noBucket()
    const row = await this.visible(ctx, from.bucketId, from.key, from.versionId)
    if (!row) return noObject()
    const size = Number(row.metadata?.size ?? 0)
    const limit = this.sizeLimitFor(destination)
    if (to.bucketId !== from.bucketId) {
      if (limit != null && size > limit) return storageError(413, 'Payload too large', 'The object exceeded the maximum allowed size')
      this.checkMime(destination, String(row.metadata?.mimetype ?? 'application/octet-stream'))
    }
    const moved = (r: { id: string; version: string | null }) => json(200, { message: 'Successfully moved', Id: r.id, Key: to.key, version: r.version })
    const same = to.bucketId === from.bucketId && to.key === from.key
    const keeps = await this.rows.versioning(from.bucketId)

    if ((keeps === 'DISABLED' && (destination.versioning_status ?? 'DISABLED') === 'DISABLED') || (same && !from.versionId)) {
      // The row changes first: only once the database has allowed it (RLS, and nothing at the destination yet) may any
      // bytes be touched. Onto itself, all there is to find out is whether they may.
      const version = same ? row.version : crypto.randomUUID()
      const rename = `update storage.objects set bucket_id = $2, name = $3, version = $4${same ? '' : ', updated_at = now()'} where id = $1 returning id, version`
      const res = await this.db.queryAs<ObjectRow>(ctx, rename, [row.id, to.bucketId, to.key, version])
      if (res.rows.length === 0) return noObject()
      try {
        if (!same) await moveObject(this.driver, objectPath(row), `${to.bucketId}/${to.key}`)
      } catch (e) {
        await this.db.query(rename, [row.id, from.bucketId, from.key, row.version]).catch(() => {})
        throw e
      }
      return moved(res.rows[0])
    }

    // Where versions are kept a move is a copy, then a delete like any other: a marker, or that version for good.
    const frees = keeps === 'DISABLED' || !!from.versionId
    const object = { ...to, metadata: row.metadata ?? {}, userMetadata: row.user_metadata, size: frees ? 0 : size, upsert: same, removes: row.id }
    const done = await this.commitObject(ctx, object, (path) => this.copyBytes(objectPath(row), path), true)
    if (done.refused !== undefined) return storageError(413, 'storage_quota_exceeded', done.refused)
    await this.rows.remove(ctx, from.bucketId, from.versionId ? [] : [from.key], from.versionId ? [{ name: from.key, version: from.versionId }] : [], true)
    return moved(done.row)
  }

  /** Copy a file in one step, so that a copy that breaks off leaves what was there. */
  private async copyBytes(from: string, to: string): Promise<void> {
    if (from === to) return // the bytes are already there
    const staged = `${STAGING}/put/${crypto.randomUUID()}`
    try {
      await copyObject(this.driver, from, staged)
      await moveObject(this.driver, staged, to)
    } catch (e) {
      await this.driver.delete(staged).catch(() => {})
      throw e
    }
  }

  private async copy(
    req: Request,
    ctx: RequestContext,
    from: Source,
    to: Source,
    body: { copyMetadata?: boolean; metadata?: Record<string, unknown> }
  ): Promise<Response> {
    // A copy stores a second object, so it is subject to the destination
    // bucket's size limit and to the project quota like any upload.
    const destination = await this.loadBucket(to.bucketId)
    if (!destination) return noBucket()
    const row = await this.visible(ctx, from.bucketId, from.key, from.versionId)
    if (!row) return noObject()
    const size = Number(row.metadata?.size ?? 0)
    const sizeLimit = this.sizeLimitFor(destination)
    if (sizeLimit != null && size > sizeLimit) {
      return storageError(413, 'Payload too large', 'The object exceeded the maximum allowed size')
    }
    // The file metadata always comes with the copy; without copyMetadata, `metadata` may override cacheControl, mimetype
    // and contentEncoding ('' clears it), and the custom metadata is the x-metadata header instead of the source's.
    const system: Record<string, unknown> = { ...(row.metadata ?? {}) }
    if (body.copyMetadata === false) {
      const { cacheControl, mimetype, contentEncoding } = body.metadata ?? {}
      if (typeof cacheControl === 'string') system.cacheControl = normalizeCacheControl(cacheControl)
      if (typeof mimetype === 'string') system.mimetype = normalizeContentType(mimetype)
      if (contentEncoding === '') delete system.contentEncoding
      else if (typeof contentEncoding === 'string') system.contentEncoding = contentEncoding
    }
    // an overridden type must still be one the destination bucket accepts, as for an upload
    this.checkMime(destination, String(system.mimetype ?? 'application/octet-stream'))
    const userMetadata = body.copyMetadata === false ? parseUserMetadata(req.headers.get('x-metadata'), true) : (row.user_metadata ?? null)
    const upsert = req.headers.get('x-upsert') === 'true'
    const object = { ...to, metadata: system, userMetadata, size, upsert, versioning: destination.versioning_status }
    const done = await this.commitObject(ctx, object, (path) => this.copyBytes(objectPath(row), path), true)
    if (done.refused !== undefined) return storageError(413, 'storage_quota_exceeded', done.refused)
    const { owner_id = null, user_metadata = null } = done.row
    return json(200, { ...objectJson(done.row), ...versionJson(done.row), owner_id, user_metadata, Id: done.row.id, Key: `${to.bucketId}/${to.key}` })
  }

  private async listObjects(req: Request, ctx: RequestContext, bucketId: string): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as {
      prefix?: string
      limit?: number
      offset?: number
      search?: string
      sortBy?: { column?: string; order?: string }
    }
    let prefix = body.prefix ?? ''
    if (prefix !== '' && !prefix.endsWith('/')) prefix += '/'
    const sortable = ['name', 'updated_at', 'created_at', 'last_accessed_at']
    const column = sortable.includes(body.sortBy?.column ?? '') ? body.sortBy!.column! : 'name'
    const dir = (body.sortBy?.order ?? 'asc') === 'desc' ? 'desc' : 'asc'
    const offset = Math.max(0, Math.trunc(Number(body.offset ?? 0)) || 0)
    const limit = Math.max(0, Math.trunc(Number(body.limit ?? 100)) || 0)
    // (says the same as the ilike, in a way that finds the folder by index instead of reading the whole bucket)
    const indexed = this.db.engine.minimalBootstrap ? '' : `and ${startsWith('storage.fold_case(o.name)', 'storage.fold_case($6)')}`
    // Like storage.search(): folders (one level below the prefix) first, then the objects at that level, filtered by a
    // case-insensitive prefix match on `search`, ordered and paged in the database.
    const page = `with hits as (
         select o.*, substr(o.name, $3::int + 1) as rel from storage.objects o
          where o.bucket_id = $1 and o.name ilike $2 escape '\\' ${indexed} and ${LIVE}
       ), folders as (
         select split_part(rel, '/', 1) as name from hits where position('/' in rel) > 0 group by 1
       )
       select 0 as kind, f.name as rel, null::uuid as id, null::timestamptz as updated_at, null::timestamptz as created_at,
              null::timestamptz as last_accessed_at, null::jsonb as metadata, null::text as bucket_id, null::uuid as owner
         from folders f
       union all
       select 1, h.rel, h.id, h.updated_at, h.created_at, h.last_accessed_at, h.metadata, h.bucket_id, h.owner
         from hits h where position('/' in h.rel) = 0
       order by kind, ${column === 'name' ? 'rel' : column} ${dir}, rel ${dir}
       limit $4 offset $5`
    const params = [bucketId, `${likeEscape(prefix)}${likeEscape(body.search ?? '')}%`, prefix.length, limit, offset, ...(indexed ? [prefix + (body.search ?? '')] : [])]
    if (!this.db.engine.minimalBootstrap) {
      // All rows as one text, put together here: reading a hundred rows value by value, and dates and objects made only
      // to write JSON, took most of the time. The separators cannot be in a value: JSON escapes control characters.
      const cells = ['p.kind', 'to_json(p.rel)', 'to_json(p.bucket_id)', 'p.owner', 'p.id', ...['updated_at', 'created_at', 'last_accessed_at'].map((c) => `p.${c} at time zone 'utc'`), 'p.metadata']
      const { rows } = await this.db.queryAs<{ list: string | null }>(ctx, `select string_agg(concat(${cells.join(", E'\\x01', ")}), E'\\x02') as list from (${page}) p`, params)
      const items = (rows[0].list?.split('\x02') ?? []).map((row) => {
        const [kind, name, bucket, owner, id, updated, created, accessed, metadata] = row.split('\x01')
        if (kind === '0') return `{"name":${name},"id":null,"updated_at":null,"created_at":null,"last_accessed_at":null,"metadata":null}`
        return `{"name":${name},"bucket_id":${bucket},"owner":"${owner}","id":"${id}","updated_at":${isoJson(updated)},"created_at":${isoJson(created)},"last_accessed_at":${isoJson(accessed)},"metadata":${metadata || '{}'}}`
      })
      return new Response(`[${items.join(',')}]`, { headers: { 'content-type': 'application/json; charset=utf-8' } })
    }
    const res = await this.db.queryAs(ctx, page, params)
    return json(
      200,
      (res.rows as (ObjectRow & { kind: number; rel: string })[]).map((r) =>
        r.kind === 1
          ? { ...objectJson(r), name: r.rel }
          : { name: r.rel, id: null, updated_at: null, created_at: null, last_accessed_at: null, metadata: null }
      )
    )
  }

  /**
   * POST /object/list-v2/{bucket}: a flat listing by key prefix, or with `with_delimiter` one level of a hierarchy
   * (folders first, named with their trailing slash). Pages by an opaque cursor; sorted by name or created/updated time.
   */
  private async listObjectsV2(req: Request, ctx: RequestContext, bucketId: string): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as {
      prefix?: string
      limit?: number
      cursor?: string
      with_delimiter?: boolean
      sortBy?: { column?: string; order?: string }
      noncurrentVersions?: ListMode
      deleteMarkers?: ListMode
      exactMatch?: boolean
    }
    for (const name of ['noncurrentVersions', 'deleteMarkers'] as const) {
      if (body[name] !== undefined && !['exclude', 'include', 'only'].includes(body[name])) {
        return storageError(400, 'Error', `body/${name} must be equal to one of the allowed values`)
      }
    }
    if (body.exactMatch !== undefined && typeof body.exactMatch !== 'boolean') return storageError(400, 'Error', 'body/exactMatch must be boolean')
    const prefix = body.prefix ?? ''
    const limit = Math.min(Math.max(Math.trunc(Number(body.limit ?? 1000)) || 1000, 1), 1000)
    const column = ['name', 'updated_at', 'created_at'].includes(body.sortBy?.column ?? '') ? body.sortBy!.column! : 'name'
    const desc = body.sortBy?.order === 'desc'
    // `s` is what the first page asked to see (the defaults when absent); the pages after it can't ask for something else
    const show = { noncurrentVersions: 'exclude' as ListMode, deleteMarkers: 'exclude' as ListMode, exactMatch: false }
    let cursor: { o?: number; s?: Partial<typeof show> } | undefined
    if (body.cursor) {
      try {
        cursor = JSON.parse(new TextDecoder().decode(Uint8Array.fromBase64(body.cursor, { alphabet: 'base64url' }))) as object
      } catch {
        return storageError(400, 'InvalidRequest', 'invalid cursor')
      }
    }
    const offset = Math.max(0, Number(cursor?.o) || 0)
    for (const name of ['noncurrentVersions', 'deleteMarkers', 'exactMatch'] as const) {
      const first = cursor?.s?.[name] ?? show[name]
      if (cursor && body[name] !== undefined && body[name] !== first) {
        return storageError(400, 'InvalidParameter', `${name} must match the value used to obtain this continuation token (expected "${first}")`)
      }
      Object.assign(show, { [name]: cursor ? first : (body[name] ?? first) })
    }
    const filter = (mode: ListMode, yes: string, no: string) => (mode === 'include' ? '' : ` and ${mode === 'only' ? yes : no}`)
    if (!(await this.loadBucket(bucketId))) return noBucket()
    const indexed = !show.exactMatch && !this.db.engine.minimalBootstrap
    const res = await this.db.queryAs(
      ctx,
      `select * from storage.objects where bucket_id = $1 and name ${show.exactMatch ? '=' : 'like'} $2 ${indexed ? `and ${startsWith('name', '$3')}` : ''}
       ${filter(show.noncurrentVersions, 'archived_at is not null', 'archived_at is null')}${filter(show.deleteMarkers, 'is_delete_marker', 'not is_delete_marker')}
       order by ${column} ${desc ? 'desc' : 'asc'}, name ${desc ? 'desc' : 'asc'}${show.noncurrentVersions === 'exclude' ? '' : ', archived_at desc nulls first, version desc'}`,
      [bucketId, show.exactMatch ? prefix : `${likeEscape(prefix)}%`, ...(indexed ? [prefix] : [])]
    )
    type Entry = { folder: string | null; row: ObjectRow | null }
    const seen = new Set<string>()
    const entries: Entry[] = []
    for (const row of res.rows as ObjectRow[]) {
      const slash = body.with_delimiter && !show.exactMatch ? row.name.indexOf('/', prefix.length) : -1
      if (slash === -1) entries.push({ folder: null, row })
      else {
        const folder = row.name.slice(0, slash + 1)
        if (!seen.has(folder)) (seen.add(folder), entries.push({ folder, row }))
      }
    }
    // folders lead, each group keeps the requested order
    entries.sort((a, b) => Number(b.folder !== null) - Number(a.folder !== null))
    const page = entries.slice(offset, offset + limit)
    const hasNext = entries.length > offset + limit
    const last = (name: string) => name.slice(name.lastIndexOf('/', name.length - 2) + 1)
    const folders = page.filter((e) => e.folder !== null).map((e) => ({ name: e.folder!, key: last(e.folder!), id: null, updated_at: isoOrNull(e.row!.updated_at), created_at: isoOrNull(e.row!.created_at), metadata: null, last_accessed_at: isoOrNull(e.row!.last_accessed_at) }))
    const objects = page.filter((e) => e.folder === null).map((e) => ({
      id: e.row!.id, name: e.row!.name, key: last(e.row!.name), ...versionJson(e.row!),
      updated_at: isoOrNull(e.row!.updated_at), created_at: isoOrNull(e.row!.created_at), last_accessed_at: isoOrNull(e.row!.last_accessed_at),
      metadata: e.row!.metadata ?? {},
    }))
    const nextCursor = hasNext ? new TextEncoder().encode(JSON.stringify({ o: offset + limit, s: show })).toBase64({ alphabet: 'base64url', omitPadding: true }) : undefined
    return json(200, { folders, objects, hasNext, ...(nextCursor ? { nextCursor } : {}) })
  }

  private async objectInfo(ctx: RequestContext, bucketId: string, key: string, versionId?: string): Promise<Response> {
    const row = await this.readable(ctx, bucketId, key, versionId)
    if (row instanceof Response) return row
    const meta = row.metadata ?? {}
    const res = json(200, {
      id: row.id,
      name: row.name,
      ...versionJson(row),
      bucket_id: row.bucket_id,
      size: meta.size ?? null,
      content_type: meta.mimetype ?? null,
      cache_control: meta.cacheControl ?? null,
      content_encoding: meta.contentEncoding ?? null,
      etag: meta.eTag ?? null,
      metadata: row.user_metadata ?? null,
      last_modified: isoOrNull(row.updated_at),
      created_at: isoOrNull(row.created_at),
    })
    res.headers.set('etag', String(meta.eTag ?? '""'))
    res.headers.set('cache-control', String(meta.cacheControl ?? 'no-cache'))
    res.headers.set('last-modified', new Date(String(meta.lastModified ?? isoOrNull(row.updated_at))).toUTCString())
    return res
  }

  // ── signed URLs ─────────────────────────────────────────────────────────

  private async signUrl(req: Request, ctx: RequestContext, bucketId: string, key: string): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as { expiresIn?: number; transform?: Record<string, unknown>; versionId?: string }
    const transform = parseTransform(body.transform ?? {})
    const transformed = Object.keys(transform).length > 0
    // visibility check under the caller's role
    const { versionId } = body
    if (versionId !== undefined && typeof versionId !== 'string') return storageError(400, 'Error', 'body/versionId must be string')
    if (!(await this.visible(ctx, bucketId, key, versionId))) return noObject()
    const token = await this.makeSignToken('download', bucketId, key, body.expiresIn ?? 3600, {
      ...(transformed ? { transform } : {}),
      ...(versionId ? { versionId } : {}),
    })
    return json(200, { signedURL: `/${transformed ? 'render/image' : 'object'}/sign/${bucketId}/${encPath(key)}?token=${token}` })
  }

  private async signUrls(req: Request, ctx: RequestContext, bucketId: string): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as { expiresIn?: number; paths?: string[] }
    const out: unknown[] = []
    for (const path of body.paths ?? []) {
      if (!(await this.visible(ctx, bucketId, path))) {
        out.push({ path, error: 'Object not found', signedURL: null })
      } else {
        const token = await this.makeSignToken('download', bucketId, path, body.expiresIn ?? 3600)
        out.push({ path, error: null, signedURL: `/object/sign/${bucketId}/${encPath(path)}?token=${token}` })
      }
    }
    return json(200, out)
  }

  private async redeemSignedUrl(url: URL, bucketId: string, key: string, o: Serve): Promise<Response> {
    const { row, claims } = await this.signedObject(url, bucketId, key)
    // a token signed for a transformed image must not open the original
    if (claims.transform) return storageError(400, 'InvalidSignature', 'Invalid signature')
    return row instanceof Response ? row : this.serveObject(row, o)
  }

  /** The object a signed URL opens: the version it was signed for, or whatever is current. */
  private async signedObject(url: URL, bucketId: string, key: string): Promise<{ row: ObjectRow | Response; claims: Record<string, unknown> }> {
    const claims = await this.signedClaims(url.searchParams.get('token') ?? '', 'download', bucketId, key)
    const versionId = typeof claims.versionId === 'string' ? claims.versionId : undefined
    const row = await this.visible({ role: 'service_role', claims: { role: 'service_role' } }, bucketId, key, versionId)
    return { row: row ?? noObject(), claims }
  }

  private async signUploadUrl(req: Request, ctx: RequestContext, bucketId: string, key: string): Promise<Response> {
    const keyErr = invalidObjectKey(key)
    if (keyErr) return storageError(400, 'InvalidKey', keyErr)
    const bucket = await this.loadBucket(bucketId)
    if (!bucket) return noBucket()
    const owner = typeof ctx.claims?.sub === 'string' ? ctx.claims.sub : undefined
    // A URL minted with the service_role key uploads with that key's rights, as on hosted
    // Supabase: server code mints it and hands the URL to a client or script that has no key.
    // `x-upsert: true` on the signing call lets the URL replace an object that is already there
    const upsert = (req.headers.get('x-upsert') ?? '').toLowerCase() === 'true'
    const token = await this.makeSignToken('upload', bucketId, key, 7200, {
      owner,
      ...(ctx.role === 'service_role' ? { service: true } : {}),
      ...(upsert ? { upsert } : {}),
    })
    return json(200, {
      url: `/object/upload/sign/${bucketId}/${encPath(key)}?token=${token}`,
      token,
    })
  }

  private async redeemSignedUpload(req: Request, url: URL, bucketId: string, key: string): Promise<Response> {
    const claims = await this.signedClaims(url.searchParams.get('token') ?? '', 'upload', bucketId, key)
    return this.upload(req, signedUploader(claims), bucketId, key, true, claims.upsert === true)
  }

  /** Check a signed-URL token: signed here, not expired, and for this purpose and object. */
  private async signedClaims(token: string, type: 'download' | 'upload', bucketId: string, key: string): Promise<Record<string, unknown>> {
    const refuse = (error: string, message: string) => new ApiError(400, { error, message })
    const claims = await verifyJwt(token, this.config.jwtSecret)
    if (!claims) throw refuse('InvalidJWT', await jwtRefusal(token, this.config.jwtSecret))
    if (claims.type !== type) throw refuse('InvalidSignature', `Token is not scoped for ${type}`)
    if (claims.url !== `${bucketId}/${key}`) throw refuse('InvalidSignature', 'Invalid signature')
    return claims
  }

  private makeSignToken(type: 'download' | 'upload', bucketId: string, key: string, expiresIn: number, extra: Record<string, unknown> = {}): Promise<string> {
    const now = Math.floor(Date.now() / 1000)
    return signJwt({ ...extra, type, url: `${bucketId}/${key}`, iat: now, exp: now + clampExpiry(expiresIn) }, this.config.jwtSecret)
  }
}

/** Where a copy or a move starts, or ends. */
interface Source {
  bucketId: string
  key: string
  versionId?: string
}

/** How a download is asked for. */
interface Serve {
  head?: boolean
  range?: string | null
  /** `?download=`: the name to save it under */
  saveAs?: string | null
}

type ListMode = 'exclude' | 'include' | 'only'

/** The condition for what a name shows now, or for one version of it (`$3`). A delete marker is never an object. */
const which = (alias: string, versionId: string | undefined): string =>
  `${versionId ? `${alias}version = $3` : `${alias}archived_at is null`} and not ${alias}is_delete_marker`

/** Who a signed upload writes as: whoever signed the URL, so that RLS still governs the write, never more than that. */
function signedUploader(claims: Record<string, unknown>): RequestContext {
  if (claims.service === true) return { role: 'service_role', claims: { role: 'service_role' } }
  if (typeof claims.owner === 'string') return { role: 'authenticated', claims: { role: 'authenticated', sub: claims.owner } }
  return { role: 'anon', claims: { role: 'anon' } }
}

/** The disposition `?download=<name>` asks for (an empty name keeps the object's own). */
function attachment(name: string): string {
  if (name === '') return 'attachment;'
  const plain = name.replace(/[^\x20-\x7e]|["\\]/gu, '_')
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename=${/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(plain) ? plain : `"${plain}"`}; filename*=UTF-8''${encoded}`
}

/** The gravity part of `x-transformations`, as imgproxy is told it. */
function gravityHeader(t: ImageTransform): string {
  if (!t.gravity) return ''
  if (t.gravity === 'sm' || (t.x_offset === undefined && t.y_offset === undefined)) return `gravity:${t.gravity}`
  return `gravity:${t.gravity}:${t.x_offset ?? 0}:${t.y_offset ?? 0}`
}

/**
 * Resolve a `Range` header against an object of `size` bytes to an inclusive
 * [start, end], as RFC 9110 §14 reads it: `bytes=a-b`, `bytes=a-` or the suffix
 * `bytes=-n`. Returns null when the header should be ignored (another unit,
 * malformed, or several ranges, which are answered with the whole object) and
 * 'unsatisfiable' when it is well formed but selects no byte.
 */
export function parseByteRange(header: string, size: number): [number, number] | 'unsatisfiable' | null {
  const m = header.trim().match(/^bytes\s*=\s*(\d*)\s*-\s*(\d*)$/i)
  if (!m || (m[1] === '' && m[2] === '')) return null
  if (m[1] === '') {
    const suffix = Number(m[2])
    if (suffix === 0 || size === 0) return 'unsatisfiable'
    return [Math.max(0, size - suffix), size - 1]
  }
  const start = Number(m[1])
  if (m[2] !== '' && Number(m[2]) < start) return null
  if (start >= size) return 'unsatisfiable'
  return [start, m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)]
}

interface BucketBody {
  name?: string
  id?: string
  public?: boolean
  file_size_limit?: number | string | null
  allowed_mime_types?: string[] | null
  versioning_status?: Versioning
}

/** The body of a call that makes or changes a bucket, checked. */
async function bucketBody(req: Request, versioning: Versioning[]): Promise<BucketBody> {
  const bad = (message: string) => new ApiError(400, { error: 'Error', message })
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('body must be object')
  for (const k of ['name', 'id']) if (body[k] !== undefined && typeof body[k] !== 'string') throw bad(`body/${k} must be string`)
  if (body.public === null) delete body.public
  if (body.public !== undefined && typeof body.public !== 'boolean') throw bad('body/public must be boolean')
  const mimes = body.allowed_mime_types
  if (mimes != null && !(Array.isArray(mimes) && mimes.every((m) => m === null || typeof m === 'string'))) throw bad('body/allowed_mime_types must be array')
  if (body.versioning_status !== undefined && !versioning.includes(body.versioning_status as Versioning)) {
    throw bad('body/versioning_status must be equal to one of the allowed values')
  }
  return body
}

/** The media types a bucket is limited to, as `type/subtype` in lower case, or null for any. */
function mimeList(types: string[] | null | undefined): string[] | null {
  if (!types) return null
  const token = "[!#$%&'+.^_`|~0-9a-z-]+"
  const shape = new RegExp(`^[\\t ]*(${token}/(?:${token}|\\*))[\\t ]*(?:;|$)`)
  return [...new Set(types.filter(Boolean).map((type) => {
    const base = shape.exec(type.toLowerCase())?.[1]
    if (!base) throw new ApiError(415, { error: 'invalid_mime_type', message: `mime type ${type} is not supported` })
    return base
  }))]
}

/** Python clients from before `type` was added to the list of buckets fail on a field they don't know. */
function refusesBucketType(headers: Headers): boolean {
  const before = (header: string, client: RegExp, version: string) => {
    const found = client.exec(headers.get(header) ?? '')?.[1]
    return found !== undefined && Bun.semver.order(found, version) < 0
  }
  return before('x-client-info', /supabase-py\/(\d+\.\d+\.\d+)/i, '2.18.0') || before('user-agent', /supabase-py\/storage3 v(\d+\.\d+\.\d+)/i, '0.12.1')
}

function bucketJson(b: BucketRow): Record<string, unknown> {
  return {
    id: b.id,
    name: b.name,
    owner: b.owner ?? '',
    public: b.public,
    file_size_limit: b.file_size_limit === null ? null : Number(b.file_size_limit),
    allowed_mime_types: b.allowed_mime_types,
    created_at: isoOrNull(b.created_at),
    updated_at: isoOrNull(b.updated_at),
    versioning_status: b.versioning_status ?? 'DISABLED',
  }
}

/** JSON for a UTC time as Postgres writes it (`2026-12-30 09:15:00.12`), the same as {@link isoOrNull} gives. */
export function isoJson(t: string): string {
  if (t === '') return 'null'
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?$/.test(t)) return JSON.stringify(new Date(`${t.replace(' ', 'T')}Z`))
  return `"${t.slice(0, 10)}T${t.slice(11, 19)}.${t.slice(20, 23).padEnd(3, '0')}Z"`
}

function objectJson(r: ObjectRow): Record<string, unknown> {
  return {
    name: r.name,
    bucket_id: r.bucket_id,
    owner: r.owner ?? '',
    id: r.id,
    updated_at: isoOrNull(r.updated_at),
    created_at: isoOrNull(r.created_at),
    last_accessed_at: isoOrNull(r.last_accessed_at),
    metadata: r.metadata ?? {},
  }
}

function versionJson(r: ObjectRow): Record<string, unknown> {
  return { version: r.version, archived_at: isoOrNull(r.archived_at ?? null), is_delete_marker: r.is_delete_marker ?? false, is_versioned: r.is_versioned ?? false }
}

/** `max-age=N` for a bare number of seconds, which is how clients send cacheControl in a form field. */
function normalizeCacheControl(v: string): string {
  return /^\d+$/.test(v) ? `max-age=${v}` : v
}

/** The custom metadata of an upload: a JSON object, sent as a form field or as a base64 `x-metadata` header. */
function parseUserMetadata(raw: string | null, base64: boolean): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const v = JSON.parse(base64 ? new TextDecoder().decode(Uint8Array.fromBase64(raw)) : raw)
    return asObject(v)
  } catch {
    throw new ApiError(400, { statusCode: '400', error: 'InvalidRequest', message: 'invalid metadata' })
  }
}

class StorageValidationError extends Error {}

function parseSizeLimit(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'number') return v
  const m = v.match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i)
  // a provided-but-unparseable limit must be rejected, not silently treated as
  // unlimited (which would disable the cap on a typo like "10 megabytes")
  if (!m) throw new StorageValidationError(`invalid file_size_limit: ${v}`)
  // decimal units, as Supabase Storage reads them: '20mb' is 20,000,000 bytes
  const mult = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9 }[(m[2] ?? 'b').toLowerCase()]!
  return Math.round(parseFloat(m[1]) * mult)
}

async function* once(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  if (bytes.length > 0) yield bytes
}


export function likeEscape(s: string): string {
  return s.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
}

function encPath(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/')
}

function dec(s: string): string {
  return decodeURIComponent(s)
}

const tusExpiry = (upload: TusUpload): string => new Date(upload.touched + TUS_TTL_MS).toUTCString()

/** The custom metadata of a resumable upload: JSON under the `metadata` key, ignored when it is not an object. */
function parseTusUserMetadata(raw: string | undefined): Record<string, unknown> | null {
  try {
    const v = JSON.parse(raw || 'null')
    return asObject(v)
  } catch {
    return null
  }
}

/** Parse a TUS `Upload-Metadata` header (`key <base64>,flag,...`) to a map. */
function parseTusMetadata(header: string | null): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const pair of header.split(',')) {
    const trimmed = pair.trim()
    if (trimmed === '') continue
    const sp = trimmed.indexOf(' ')
    const k = sp === -1 ? trimmed : trimmed.slice(0, sp)
    const v = sp === -1 ? '' : trimmed.slice(sp + 1)
    try {
      out[k] = v === '' ? '' : new TextDecoder().decode(Uint8Array.fromBase64(v))
    } catch {
      throw new ApiError(400, { error: 'InvalidParameter', message: 'Invalid Upload-Metadata header' })
    }
  }
  return out
}
