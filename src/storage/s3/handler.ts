/**
 * S3-compatible endpoint at /storage/v1/s3, matching Supabase Storage's S3
 * protocol: path-style addressing (`/storage/v1/s3/<bucket>/<key>`), AWS
 * Signature V4 (header and presigned), and the bucket, object and multipart
 * operations the AWS SDKs and CLI use.
 *
 * It sits on the same storage as the Supabase storage API: an object written
 * here is a row in storage.objects plus bytes behind the StorageDriver, so it
 * shows up in supabase-js, Studio and the public URL, and the other way round.
 * Bodies stream through to the driver, never buffered whole.
 *
 * Auth: the configured access key pair acts with service_role rights (RLS
 * bypassed), as on Supabase. Supabase's session-token mode also works: any
 * access key id, the anon key as the secret, and a user's JWT as the session
 * token; the request then runs as that user and RLS applies.
 */
import { normalizeContentType, readUploadForm } from '../multipart.js'
import { fromBase64Url } from '../../crypto.js'
import type { Database } from '../../db/database.js'
import { verifyJwt } from '../../jwt.js'
import { ApiError, type RequestContext, type StorageDriver } from '../../types.js'
import {
  type BucketRow,
  invalidObjectKey,
  isoOrNull,
  ownerOf,
  rejectedMime,
  safeDisposition,
  OBJECT_DOWNLOAD_HEADERS,
  likeEscape,
  parseByteRange,
  streamObject,
  type StorageHandler,
  deniedMessage,
  STREAM_OVER,
} from '../handler.js'
import { lifecycleFromXml, lifecycleToXml } from '../lifecycle.js'
import { LIVE, objectPath, type ObjectRow, startsWith, textArray, type Versioning } from '../objects.js'
import { type ByteTotals, copyObject, counted, Held, iterateStream, moveObject, openRead, putFromIterable, STAGING } from '../stream-io.js'
import { type BodyTotals, payloadStream, readSmallBody } from './body.js'
import type { S3Credentials } from './credentials.js'
import { S3Error } from './errors.js'
import { verifyPostPolicy } from './policy.js'
import { parseQuery, requireSignedHeaders, type SecretLookup, type SignedRequest, uriEscape, verifyRequest } from './sigv4.js'
import { errorResponse, xmlChildren, xmlDocument, xmlElement, xmlNode, xmlParse, xmlText } from './xml.js'

/** Where the endpoint is mounted. */
export const S3_PATH = '/storage/v1/s3'

/** S3's minimum size for every part but the last. */
const MIN_PART_SIZE = 5 * 1024 * 1024
/** Multipart uploads untouched this long are dropped, with their parts. */
const UPLOAD_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_KEYS = 1000

/** Bucket/object sub-resources S3 has and bunbase does not implement. */
const UNSUPPORTED_SUBRESOURCES = [
  'acl', 'cors', 'policy', 'policyStatus', 'encryption', 'tagging', 'website', 'replication',
  'logging', 'notification', 'object-lock', 'retention', 'legal-hold', 'accelerate', 'requestPayment',
  'ownershipControls', 'publicAccessBlock', 'analytics', 'metrics', 'inventory', 'intelligent-tiering',
  'torrent', 'restore', 'select', 'versions',
]

/** Construction options for {@link S3Handler}. */
export interface S3HandlerConfig {
  credentials: S3Credentials
  /** false answers every request with AccessDenied ([storage.s3_protocol] enabled = false) */
  enabled: boolean
  /** JWT secret, to verify session tokens */
  jwtSecret: string
  /** the anon key: the secret in session-token mode */
  anonKey: string
  log?: (message: string) => void
}

/** What the REST side's refusals are called in S3. */
const API_ERRORS: Record<string, string> = {
  'Bucket not found': 'NoSuchBucket',
  'Invalid Input': 'InvalidBucketName',
  ResourceNotEmpty: 'BucketNotEmpty',
  storage_quota_exceeded: 'QuotaExceeded',
  'Payload too large': 'EntityTooLarge',
  Unauthorized: 'AccessDenied',
  InvalidParameter: 'InvalidParameter',
  NoSuchLifecycleConfiguration: 'NoSuchLifecycleConfiguration',
}

/** System and user metadata carried by an object. */
interface ObjectMeta {
  contentType: string
  cacheControl: string
  contentDisposition?: string
  contentEncoding?: string
  contentLanguage?: string
  expires?: string
  userMetadata?: Record<string, string>
}

interface PartInfo {
  /** where its bytes are staged; each attempt has its own place */
  staged: string
  etag: string
  size: number
  lastModified: Date
}

/** What a multipart upload is of. */
interface UploadTarget {
  /** who started it: the role, and the user if there is one */
  owner: string
  bucketId: string
  key: string
  meta: ObjectMeta
}
interface MultipartUpload extends UploadTarget {
  id: string
  initiated: Date
  touched: number
  parts: Map<number, PartInfo>
  held: Held
  completing: boolean
}

const btoaUtf8 = (s: string): string => Buffer.from(s).toString('base64')

/** Routes /storage/v1/s3/* requests to S3 operations. */
export class S3Handler {
  private uploads = new Map<string, MultipartUpload>()

  constructor(
    private db: Database,
    private driver: StorageDriver,
    private storage: StorageHandler,
    private config: S3HandlerConfig
  ) {}

  /** Entry point: authenticate, dispatch, and render any error as S3 XML. */
  async handle(req: Request, url: URL): Promise<Response> {
    const requestId = crypto.randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase()
    const head = req.method.toUpperCase() === 'HEAD'
    try {
      if (!this.config.enabled) {
        throw new S3Error('AccessDenied', 'The S3 protocol is disabled on this server ([storage.s3_protocol] enabled = false).')
      }
      const lookup: SecretLookup = (accessKeyId, sessionToken) => {
        if (sessionToken) return this.config.anonKey
        return accessKeyId === this.config.credentials.accessKeyId ? this.config.credentials.secretAccessKey : null
      }
      const form = isPostForm(req, url)
      const signed = form ? null : verifyRequest(req, url, lookup)
      const res = signed
        ? await this.route(req, url, signed, await this.contextFor(signed.sessionToken))
        : await this.postObject(req, url, lookup)
      res.headers.set('x-amz-request-id', requestId)
      return res
    } catch (e) {
      if (e instanceof S3Error) return errorResponse(e, url.pathname, requestId, head)
      if (e instanceof ApiError) return errorResponse(new S3Error(API_ERRORS[String(e.body.error)] ?? 'InvalidRequest', e.message), url.pathname, requestId, head)
      const pg = e as { code?: string; message?: string }
      if (pg.code === 'P0001' && pg.message?.startsWith('Cannot transition bucket versioning')) {
        return errorResponse(new S3Error('InvalidParameter', pg.message), url.pathname, requestId, head)
      }
      if (pg.code === '42501') {
        return errorResponse(new S3Error('AccessDenied', deniedMessage(e)), url.pathname, requestId, head)
      }
      const msg = e instanceof Error ? e.message : String(e)
      this.config.log?.(`[s3] ${req.method} ${url.pathname} failed: ${msg}`)
      return errorResponse(new S3Error('InternalError', msg), url.pathname, requestId, head)
    }
  }

  /** Static keys act as service_role; a session token acts as its JWT's role. */
  private async contextFor(sessionToken: string | null): Promise<RequestContext> {
    if (!sessionToken) return { role: 'service_role', claims: { role: 'service_role' } }
    const claims = await verifyJwt(sessionToken, this.config.jwtSecret)
    if (!claims) throw new S3Error('InvalidToken', 'The provided token is malformed, expired or otherwise invalid.')
    const role = typeof claims.role === 'string' ? claims.role : 'anon'
    if (!['anon', 'authenticated', 'service_role'].includes(role)) {
      throw new S3Error('InvalidToken', `The provided token has an unsupported role: ${role}`)
    }
    return { role, claims }
  }

  private async route(req: Request, url: URL, signed: SignedRequest, ctx: RequestContext): Promise<Response> {
    const method = req.method.toUpperCase()
    const { bucket, key } = target(url)
    const query = new Map(parseQuery(url.search))
    const has = (name: string) => query.has(name)

    if (!bucket) {
      if (method === 'GET') return this.listBuckets(query, ctx)
      throw new S3Error('MethodNotAllowed', 'The specified method is not allowed against this resource.')
    }

    if (method === 'GET' && key && has('tagging')) return this.objectTagging(ctx, bucket, key)
    const unsupported = UNSUPPORTED_SUBRESOURCES.find(has)
    if (unsupported) throw new S3Error('NotImplemented', `The ${unsupported} sub-resource is not supported by bunbase.`)

    if (!key) {
      switch (method) {
        case 'HEAD':
          return this.headBucket(ctx, bucket)
        case 'PUT':
          if (has('versioning')) return this.putVersioning(req, signed, ctx, bucket)
          if (has('lifecycle')) return this.putLifecycle(req, signed, ctx, bucket)
          return this.createBucket(req, signed, ctx, bucket)
        case 'DELETE':
          if (has('lifecycle')) {
            await this.storage.setLifecycle(ctx, bucket, null)
            return new Response(null, { status: 204 })
          }
          return this.deleteBucket(ctx, bucket)
        case 'GET':
          if (has('location')) return this.bucketLocation(ctx, bucket)
          if (has('versioning')) return this.bucketVersioning(bucket)
          if (has('lifecycle')) return xml(200, lifecycleToXml(await this.storage.lifecycle(ctx, bucket)))
          if (has('uploads')) return this.listMultipartUploads(query, ctx, bucket)
          return this.listObjects(query, ctx, bucket, query.get('list-type') === '2')
        case 'POST':
          if (has('delete')) return this.deleteObjects(req, signed, ctx, bucket)
          break
      }
      throw new S3Error('MethodNotAllowed', 'The specified method is not allowed against this resource.')
    }

    // Supabase keeps versions for its own API only: here a request for one is refused, not answered with the current one
    if (query.get('versionId')) throw noVersions()
    switch (method) {
      case 'PUT':
        if (has('uploadId') || has('partNumber')) {
          requireSignedHeaders(signed)
          if (signed.headers.has('x-amz-copy-source')) return this.uploadPartCopy(signed, query, ctx, bucket, key)
          return this.uploadPart(req, signed, query, ctx, bucket, key)
        }
        requireSignedHeaders(signed)
        if (signed.headers.has('x-amz-copy-source')) return this.copy(signed.headers, ctx, bucket, key)
        return this.putObject(req, signed, ctx, bucket, key)
      case 'GET':
      case 'HEAD':
        if (has('attributes') && method === 'GET') {
          requireSignedHeaders(signed, (name) => name === 'x-amz-object-attributes')
          return this.objectAttributes(signed.headers, ctx, bucket, key)
        }
        if (has('uploadId') && method === 'GET') return this.listParts(query, ctx, bucket, key)
        return this.getObject(req, query, ctx, bucket, key, method === 'HEAD')
      case 'DELETE':
        if (has('uploadId')) return this.abortMultipartUpload(query, ctx, bucket, key)
        return this.deleteObject(ctx, bucket, key)
      case 'POST':
        if (has('uploads')) {
          requireSignedHeaders(signed)
          return this.createMultipartUpload(signed.headers, ctx, bucket, key)
        }
        if (has('uploadId')) return this.completeMultipartUpload(req, url, signed, query, ctx, bucket, key)
        break
    }
    throw new S3Error('MethodNotAllowed', 'The specified method is not allowed against this resource.')
  }

  // ── buckets ─────────────────────────────────────────────────────────────

  private async requireBucket(id: string): Promise<BucketRow> {
    const bucket = await this.storage.bucketRow(id)
    if (!bucket) throw new S3Error('NoSuchBucket', 'The specified bucket does not exist', { BucketName: id })
    return bucket
  }

  /** Bucket operations run as the caller: the policies on storage.buckets decide for a session token. */
  private async listBuckets(query: Map<string, string>, ctx: RequestContext): Promise<Response> {
    const { region } = this.config.credentials
    const [prefix, token, max, wanted] = ['prefix', 'continuation-token', 'max-buckets', 'bucket-region'].map((k) => query.get(k))
    if (wanted !== undefined && wanted.toLowerCase() !== region.toLowerCase()) {
      throw new S3Error('InvalidArgument', 'Requests with bucket-region specified must be made to the corresponding regional endpoint')
    }
    // any of these parameters asks for the answer in pages, which also names each bucket's region
    const paged = [prefix, token, max, wanted].some((v) => v !== undefined)
    const limit = max === undefined ? 10000 : Number(max)
    if (!Number.isInteger(limit) || limit < 1 || limit > 10000) throw new S3Error('InvalidArgument', 'max-buckets must be between 1 and 10000')
    const after = token ? Buffer.from(token, 'base64').toString() : null
    if (after !== null && (after.includes('\0') || btoaUtf8(after) !== token)) throw new S3Error('InvalidParameter', 'Invalid Parameter continuation token')
    const rows = await this.storage.findBuckets(
      ctx,
      `where name collate "C" like $1 and ($2::text is null or name collate "C" > $2) order by name collate "C"${paged ? ` limit ${limit + 1}` : ''}`,
      [`${likeEscape(prefix ?? '')}%`, after]
    )
    const page = paged ? rows.slice(0, limit) : rows
    const buckets = page.map((b) =>
      xmlNode('Bucket', xmlElement('Name', b.name) + xmlElement('CreationDate', isoDate(b.created_at)) + (paged ? xmlElement('BucketRegion', region) : ''))
    )
    return xml(
      200,
      xmlDocument(
        'ListAllMyBucketsResult',
        xmlNode('Owner', xmlElement('ID', 'bunbase') + xmlElement('DisplayName', 'bunbase')) +
          xmlNode('Buckets', buckets.join('')) +
          (rows.length > page.length ? xmlElement('ContinuationToken', btoaUtf8(page.at(-1)!.name)) : '') +
          (prefix !== undefined ? xmlElement('Prefix', prefix) : '')
      )
    )
  }

  private async headBucket(ctx: RequestContext, id: string): Promise<Response> {
    await this.storage.findBucket(ctx, id)
    return new Response(null, { status: 200, headers: { 'x-amz-bucket-region': this.config.credentials.region } })
  }

  private async createBucket(req: Request, signed: SignedRequest, ctx: RequestContext, id: string): Promise<Response> {
    requireSignedHeaders(signed, (name) => name === 'x-amz-acl') // it decides whether the bucket is public
    await readSmallBody(req, signed) // optional CreateBucketConfiguration; the region is fixed
    const acl = (signed.headers.get('x-amz-acl') ?? '').toLowerCase()
    try {
      await this.storage.insertBucket(ctx, { id, name: id, public: acl === 'public-read' || acl === 'public-read-write' })
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 409) throw e
      throw new S3Error('BucketAlreadyOwnedByYou', 'Your previous request to create the named bucket succeeded and you already own it.', { BucketName: id })
    }
    return new Response(null, { status: 200, headers: { location: `/${id}` } })
  }

  private async deleteBucket(ctx: RequestContext, id: string): Promise<Response> {
    await this.storage.removeBucket(ctx, id)
    for (const upload of [...this.uploads.values()]) {
      if (upload.bucketId === id) await this.dropUpload(upload)
    }
    return new Response(null, { status: 204 })
  }

  private async bucketLocation(ctx: RequestContext, id: string): Promise<Response> {
    await this.storage.findBucket(ctx, id)
    return xml(200, `<?xml version="1.0" encoding="UTF-8"?>\n<LocationConstraint xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${this.config.credentials.region}</LocationConstraint>`)
  }

  private async bucketVersioning(id: string): Promise<Response> {
    const { versioning_status: status = 'DISABLED' } = await this.requireBucket(id)
    return xml(200, xmlDocument('VersioningConfiguration', status === 'DISABLED' ? '' : xmlElement('Status', status === 'ENABLED' ? 'Enabled' : 'Suspended')))
  }

  private async putVersioning(req: Request, signed: SignedRequest, ctx: RequestContext, id: string): Promise<Response> {
    const malformed = () => new S3Error('MalformedXML', 'The XML you provided was not well-formed or did not validate against our published schema')
    const body = xmlParse(await readSmallBody(req, signed), 'VersioningConfiguration')
    if (body.children.some((c) => (typeof c === 'string' ? c.trim() !== '' : 'name' in c && !/^([^:]*:)?(Status|MfaDelete)$/.test(c.name)))) throw malformed()
    const [status, mfa] = [xmlText(body, 'Status'), xmlText(body, 'MfaDelete')]
    if (mfa !== undefined && mfa !== 'Enabled' && mfa !== 'Disabled') throw malformed()
    if (mfa === 'Enabled') throw new S3Error('NotSupported', 'MFA delete is not supported')
    if (status === undefined) throw new S3Error('IllegalVersioningConfigurationException', 'The Versioning element must be specified')
    if (status !== 'Enabled' && status !== 'Suspended') throw malformed()
    await this.storage.setVersioning(ctx, id, status === 'Enabled' ? 'ENABLED' : 'SUSPENDED')
    return new Response(null, { status: 200 })
  }

  private async putLifecycle(req: Request, signed: SignedRequest, ctx: RequestContext, id: string): Promise<Response> {
    await this.storage.setLifecycle(ctx, id, lifecycleFromXml(xmlParse(await readSmallBody(req, signed), 'LifecycleConfiguration')))
    return new Response(null, { status: 200 })
  }

  // ── listing ─────────────────────────────────────────────────────────────

  /** ListObjectsV2 (`list-type=2`) and the original ListObjects. */
  private async listObjects(query: Map<string, string>, ctx: RequestContext, bucketId: string, v2: boolean): Promise<Response> {
    await this.requireBucket(bucketId)
    const prefix = query.get('prefix') ?? ''
    const delimiter = query.get('delimiter') ?? ''
    const encodingType = query.get('encoding-type')
    if (encodingType !== undefined && encodingType !== 'url') {
      throw new S3Error('InvalidArgument', 'Invalid Encoding Method specified in Request')
    }
    const maxKeysRaw = query.get('max-keys')
    const maxKeys = maxKeysRaw === undefined ? MAX_KEYS : Number(maxKeysRaw)
    if (!Number.isInteger(maxKeys) || maxKeys < 0) throw new S3Error('InvalidArgument', 'max-keys must be a non-negative integer')
    const limit = Math.min(maxKeys, MAX_KEYS)

    const token = query.get('continuation-token')
    let after: string
    if (v2 && token !== undefined) {
      try {
        after = new TextDecoder().decode(fromBase64Url(token.replace(/\+/g, '-').replace(/\//g, '_')))
      } catch {
        throw new S3Error('InvalidArgument', 'The continuation token provided is incorrect')
      }
    } else {
      after = (v2 ? query.get('start-after') : query.get('marker')) ?? ''
    }
    // Resuming after a common prefix skips everything under it.
    const skipUnder = delimiter && after.startsWith(prefix) && after.endsWith(delimiter) ? after : null

    const indexed = !this.db.engine.minimalBootstrap
    const res = await this.db.queryAs(
      ctx,
      `select name, owner, metadata, updated_at from storage.objects where bucket_id = $1 and ${LIVE}${prefix ? ` and name like $2${indexed ? ` and ${startsWith('name', '$3')}` : ''}` : ''}`,
      [bucketId, ...(prefix ? [`${likeEscape(prefix)}%`, ...(indexed ? [prefix] : [])] : [])]
    )
    // Byte order, as S3 lists (not the database collation).
    const rows = (res.rows as ObjectRow[]).filter((r) => r.name.startsWith(prefix)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

    const contents: ObjectRow[] = []
    const prefixes: string[] = []
    let last: string | null = null
    let truncated = false
    for (const row of rows) {
      if (row.name <= after) continue
      if (skipUnder && row.name.startsWith(skipUnder)) continue
      let common: string | null = null
      if (delimiter) {
        const i = row.name.indexOf(delimiter, prefix.length)
        if (i !== -1) common = row.name.slice(0, i + delimiter.length)
      }
      if (common !== null && common === prefixes[prefixes.length - 1]) continue
      if (contents.length + prefixes.length >= limit) {
        truncated = limit > 0
        break
      }
      if (common !== null) {
        prefixes.push(common)
        last = common
      } else {
        contents.push(row)
        last = row.name
      }
    }

    const enc = (s: string) => (encodingType === 'url' ? s.split('/').map(encodeURIComponent).join('/') : s)
    const owner = (r: ObjectRow) => xmlNode('Owner', xmlElement('ID', r.owner ?? '') + xmlElement('DisplayName', ''))
    const showOwner = !v2 || query.get('fetch-owner') === 'true'
    const items =
      contents
        .map((r) => {
          const meta = r.metadata ?? {}
          return xmlNode(
            'Contents',
            xmlElement('Key', enc(r.name)) +
              xmlElement('LastModified', isoDate(String(meta.lastModified ?? '') || r.updated_at)) +
              xmlElement('ETag', String(meta.eTag ?? '""')) +
              xmlElement('Size', Number(meta.size ?? 0)) +
              (showOwner ? owner(r) : '') +
              xmlElement('StorageClass', 'STANDARD')
          )
        })
        .join('') + prefixes.map((p) => xmlNode('CommonPrefixes', xmlElement('Prefix', enc(p)))).join('')

    let head = xmlElement('Name', bucketId) + xmlElement('Prefix', enc(prefix))
    if (v2) {
      head +=
        (delimiter ? xmlElement('Delimiter', enc(delimiter)) : '') +
        xmlElement('MaxKeys', maxKeys) +
        xmlElement('KeyCount', contents.length + prefixes.length) +
        xmlElement('IsTruncated', truncated) +
        (token !== undefined ? xmlElement('ContinuationToken', token) : '') +
        (truncated && last !== null ? xmlElement('NextContinuationToken', Buffer.from(last).toString('base64')) : '') +
        (query.has('start-after') ? xmlElement('StartAfter', enc(query.get('start-after')!)) : '')
    } else {
      head +=
        xmlElement('Marker', enc(query.get('marker') ?? '')) +
        (delimiter ? xmlElement('Delimiter', enc(delimiter)) : '') +
        xmlElement('MaxKeys', maxKeys) +
        xmlElement('IsTruncated', truncated) +
        (truncated && last !== null ? xmlElement('NextMarker', enc(last)) : '')
    }
    if (encodingType) head += xmlElement('EncodingType', encodingType)
    return xml(200, xmlDocument('ListBucketResult', head + items))
  }

  // ── objects ─────────────────────────────────────────────────────────────

  private validateKey(key: string): void {
    const err = invalidObjectKey(key)
    if (err) throw new S3Error('InvalidKey', err, { Key: key })
    if (key.endsWith('/')) {
      throw new S3Error('InvalidArgument', 'Object keys ending in "/" (folder markers) are not supported by bunbase.', { Key: key })
    }
  }

  private checkMime(bucket: BucketRow, contentType: string): void {
    const base = rejectedMime(bucket, contentType)
    if (base !== null) throw new S3Error('InvalidMimeType', `mime type ${base} is not supported by bucket ${bucket.id}`)
  }

  private stagingKey(): string {
    return `${STAGING}/put/${crypto.randomUUID()}`
  }

  /** Stream the request body into a staging key. */
  private async receive(
    req: Request,
    signed: SignedRequest,
    staging: string,
    held: Held,
    replaces: { bucketId: string; key: string },
    maxBytes?: number,
    replacedPart = 0
  ): Promise<BodyTotals> {
    const { chunks, totals } = payloadStream(req, signed, { maxBytes })
    await this.stage(chunks, staging, held, replaces, maxBytes, replacedPart)
    return totals()
  }

  /** Put bytes in staging, within the bucket's limit and the quota for the whole upload `held` stands for. */
  private async stage(
    chunks: AsyncIterable<Uint8Array>,
    staging: string,
    held: Held,
    replaces: { bucketId: string; key: string },
    maxBytes?: number,
    replacedPart = 0
  ): Promise<void> {
    const guard = await this.storage.quotaGuard(held, staging, replaces)
    async function* within(): AsyncGenerator<Uint8Array> {
      let size = 0
      await guard(0)
      for await (const chunk of chunks) {
        await guard((size += chunk.length))
        if (maxBytes !== undefined && held.size - replacedPart > maxBytes) {
          throw new S3Error('EntityTooLarge', 'Your proposed upload exceeds the maximum allowed size', { MaxSizeAllowed: String(maxBytes) })
        }
        yield chunk
      }
    }
    try {
      await putFromIterable(this.driver, staging, within())
    } catch (e) {
      this.storage.hold(held, staging, 0)
      await this.driver.delete(staging).catch(() => {})
      if (e instanceof ApiError) throw new S3Error('QuotaExceeded', e.message)
      throw e
    }
  }

  /**
   * Make staged bytes the object `bucketId/key`: quota check, the RLS-checked
   * storage.objects upsert, then the rename into place. The staged bytes are removed on any failure.
   */
  private async commit(
    ctx: RequestContext,
    bucketId: string,
    key: string,
    staging: string,
    meta: ObjectMeta,
    size: number,
    etag: string,
    createOnly = false,
    versioning?: Versioning
  ): Promise<string> {
    const lastModified = new Date().toISOString()
    const metadata: Record<string, unknown> = {
      eTag: `"${etag}"`,
      size,
      mimetype: meta.contentType,
      cacheControl: meta.cacheControl,
      lastModified,
      contentLength: size,
      httpStatusCode: 200,
    }
    if (meta.contentDisposition) metadata.contentDisposition = meta.contentDisposition
    if (meta.contentEncoding) metadata.contentEncoding = meta.contentEncoding
    if (meta.contentLanguage) metadata.contentLanguage = meta.contentLanguage
    if (meta.expires) metadata.expires = meta.expires
    if (meta.userMetadata && Object.keys(meta.userMetadata).length > 0) metadata.userMetadata = meta.userMetadata
    try {
      const done = await this.storage.commitObject(ctx, { bucketId, key, metadata, size, upsert: !createOnly, versioning }, (path) => moveObject(this.driver, staging, path))
      if (done.refused !== undefined) throw new S3Error('QuotaExceeded', done.refused)
    } catch (e) {
      await this.driver.delete(staging).catch(() => {})
      throw createOnly ? asPreconditionFailed(e) : e
    }
    return lastModified
  }

  private async putObject(req: Request, signed: SignedRequest, ctx: RequestContext, bucketId: string, key: string): Promise<Response> {
    const declared = declaredLength(req, signed)
    if (key.endsWith('/') && declared === 0) key += '.emptyFolderPlaceholder' // how Supabase keeps an empty folder
    this.validateKey(key)
    const bucket = await this.requireBucket(bucketId)
    const meta = metaFromHeaders(signed.headers)
    this.checkMime(bucket, meta.contentType)
    const createOnly = isCreateOnly(signed.headers)
    const limit = this.storage.objectSizeLimit(bucket)
    if (declared !== undefined) {
      if (limit !== undefined && declared > limit) {
        throw new S3Error('EntityTooLarge', 'Your proposed upload exceeds the maximum allowed size', { MaxSizeAllowed: String(limit) })
      }
      const refusal = await this.storage.quotaRefusal(declared, { bucketId, key })
      if (refusal) throw new S3Error('QuotaExceeded', refusal)
    }
    const staging = this.stagingKey()
    await this.storage.checkWrite(ctx, { bucketId, key, metadata: { size: declared ?? 0, contentLength: declared ?? 0, mimetype: meta.contentType }, upsert: !createOnly }).catch((e) => {
      throw createOnly ? asPreconditionFailed(e) : e
    })
    const held = new Held()
    const totals = await this.receive(req, signed, staging, held, { bucketId, key }, limit)
    this.storage.release(held) // from here the check at commit covers it
    // (a large one took long enough to look again)
    const versioning = declared !== undefined && declared <= STREAM_OVER ? bucket.versioning_status : undefined
    await this.commit(ctx, bucketId, key, staging, meta, totals.size, totals.md5Hex, createOnly, versioning)
    return new Response(null, { status: 200, headers: { etag: `"${totals.md5Hex}"` } })
  }

  /** A browser's form upload: its signed policy decides what may be stored, then it is an upload like any other. */
  private async postObject(req: Request, url: URL, lookup: SecretLookup): Promise<Response> {
    const { bucket: bucketId } = target(url)
    const boundary = /boundary="?([^";]+)"?/i.exec(req.headers.get('content-type')!)?.[1]
    if (!boundary || !req.body) throw new S3Error('InvalidRequest', 'The form has no boundary or no body')
    const staging = this.stagingKey()
    const held = new Held()
    const totals: ByteTotals = { size: 0, md5: new Bun.CryptoHasher('md5') }
    try {
      const { file } = await readUploadForm(iterateStream(req.body), boundary, async ({ chunks }, before) => {
        // what follows the file is never looked at: the policy was not checked against it
        const { fields, sessionToken, range } = verifyPostPolicy(before, bucketId, lookup)
        const ctx = await this.contextFor(sessionToken)
        const key = fields.get('key') ?? ''
        this.validateKey(key)
        const bucket = await this.requireBucket(bucketId)
        const meta = metaFromHeaders({ get: (name) => fields.get(name) ?? null, forEach: (fn) => fields.forEach(fn) })
        this.checkMime(bucket, meta.contentType)
        await this.storage.checkWrite(ctx, { bucketId, key, metadata: { size: 0, contentLength: 0, mimetype: meta.contentType }, upsert: true })
        const limit = Math.min(this.storage.objectSizeLimit(bucket) ?? Infinity, range?.max ?? Infinity)
        await this.stage(counted(chunks, totals), staging, held, { bucketId, key }, limit)
        if (range && totals.size < range.min) {
          throw new S3Error('EntityTooSmall', 'Your proposed upload is smaller than the minimum allowed size', { MinSizeAllowed: String(range.min) })
        }
        return { ctx, key, meta }
      })
      this.storage.release(held)
      const etag = totals.md5.digest('hex')
      await this.commit(file.ctx, bucketId, file.key, staging, file.meta, totals.size, etag)
      return new Response(null, { status: 200, headers: { etag: `"${etag}"` } })
    } catch (e) {
      this.storage.release(held)
      await this.driver.delete(staging).catch(() => {})
      throw e
    }
  }

  /** Tags are not stored, so every object has none, as on Supabase. */
  private async objectTagging(ctx: RequestContext, bucketId: string, key: string): Promise<Response> {
    await this.loadObject(ctx, bucketId, key)
    return xml(200, xmlDocument('Tagging', xmlNode('TagSet', '')))
  }

  private async loadObject(ctx: RequestContext, bucketId: string, key: string): Promise<ObjectRow> {
    await this.requireBucket(bucketId)
    const row = await this.storage.visible(ctx, bucketId, key)
    if (!row) throw new S3Error('NoSuchKey', 'The specified key does not exist.', { Key: key })
    return row
  }

  private async getObject(req: Request, query: Map<string, string>, ctx: RequestContext, bucketId: string, key: string, head: boolean): Promise<Response> {
    const row = await this.loadObject(ctx, bucketId, key)
    const meta = row.metadata ?? {}
    const path = objectPath(row)
    const etag = String(meta.eTag ?? '""')
    const lastModified = new Date(String(meta.lastModified ?? '') || iso(row.updated_at))

    const cond = evaluateConditions(req.headers, '', etag, lastModified)
    if (cond === 412) throw new S3Error('PreconditionFailed', 'At least one of the pre-conditions you specified did not hold')
    if (cond === 304) {
      return new Response(null, { status: 304, headers: { etag, 'last-modified': lastModified.toUTCString() } })
    }

    const known = Number(meta.size ?? NaN)
    const size = this.driver.size && !(this.driver.isRemote?.(path) && known >= 0) ? await this.driver.size(path) : known
    if (size === null || Number.isNaN(size)) throw new S3Error('NoSuchKey', 'The specified key does not exist.', { Key: key })

    const headers: Record<string, string> = {
      'content-type': normalizeContentType(String(meta.mimetype ?? 'application/octet-stream')),
      'content-length': String(size),
      'accept-ranges': 'bytes',
      etag,
      'last-modified': lastModified.toUTCString(),
      ...OBJECT_DOWNLOAD_HEADERS,
    }
    if (meta.cacheControl) headers['cache-control'] = String(meta.cacheControl)
    if (meta.contentDisposition) headers['content-disposition'] = String(meta.contentDisposition)
    if (meta.contentEncoding) headers['content-encoding'] = String(meta.contentEncoding)
    if (meta.contentLanguage) headers['content-language'] = String(meta.contentLanguage)
    if (meta.expires) headers.expires = String(meta.expires)
    const userMeta = (meta.userMetadata ?? {}) as Record<string, string>
    for (const [k, v] of Object.entries(userMeta)) headers[`x-amz-meta-${k}`] = String(v)
    // response-* query parameters override the stored headers (signed requests only, which these all are)
    for (const name of ['content-type', 'content-language', 'expires', 'cache-control', 'content-disposition', 'content-encoding']) {
      const v = query.get(`response-${name}`)
      if (v !== undefined) headers[name] = v
    }
    // The overrides may name any type: normalize what is actually sent, then apply the stored-XSS guard to that value.
    headers['content-type'] = normalizeContentType(headers['content-type'])
    const disposition = safeDisposition(headers['content-type'], headers['content-disposition'])
    if (disposition) headers['content-disposition'] = disposition

    const partNumber = query.get('partNumber')
    if (partNumber !== undefined && partNumber !== '1') {
      throw new S3Error('InvalidArgument', 'Only partNumber=1 (the whole object) is supported by bunbase.')
    }

    const range = req.headers.get('range')
    const span = range === null ? null : parseByteRange(range, size)
    if (span === 'unsatisfiable') {
      throw new S3Error('InvalidRange', 'The requested range is not satisfiable', { ActualObjectSize: String(size) })
    }
    return streamObject(this.driver, path, size, headers, head || size === 0, span, () => {
      throw new S3Error('NoSuchKey', 'The specified key does not exist.', { Key: key })
    })
  }

  /** GetObjectAttributes: what the row says, without the parts and checksums, which are not kept. */
  private async objectAttributes(headers: Headers, ctx: RequestContext, bucketId: string, key: string): Promise<Response> {
    const wanted = (headers.get('x-amz-object-attributes') ?? '').split(',').map((v) => v.trim()).filter(Boolean)
    if (wanted.length === 0) throw new S3Error('InvalidRequest', 'Missing Required Parameter x-amz-object-attributes')
    if (wanted.some((v) => !['ETag', 'ObjectSize', 'StorageClass', 'Checksum', 'ObjectParts'].includes(v))) throw new S3Error('InvalidArgument', 'Invalid object attribute')
    const row = await this.loadObject(ctx, bucketId, key)
    const { eTag, size } = row.metadata ?? {}
    const res = xml(
      200,
      xmlDocument(
        'GetObjectAttributesResponse',
        (wanted.includes('ETag') && typeof eTag === 'string' ? xmlElement('ETag', eTag.replace(/^"|"$/g, '')) : '') +
          (wanted.includes('StorageClass') ? xmlElement('StorageClass', 'STANDARD') : '') +
          (wanted.includes('ObjectSize') && size !== undefined ? xmlElement('ObjectSize', Number(size)) : '')
      )
    )
    res.headers.set('last-modified', new Date(iso(row.updated_at)).toUTCString())
    if (row.is_versioned && row.version) res.headers.set('x-amz-version-id', row.version)
    return res
  }

  private async deleteObject(ctx: RequestContext, bucketId: string, key: string): Promise<Response> {
    await this.requireBucket(bucketId)
    const { names } = await this.storage.rows.remove(ctx, bucketId, [key])
    if (names.length === 0 && (await this.present(bucketId, [key])).size > 0) throw new S3Error('AccessDenied', 'Access denied')
    return new Response(null, { status: 204 })
  }

  /** Which of these names have a row, whoever may see it. */
  private async present(bucketId: string, names: string[]): Promise<Set<string>> {
    if (names.length === 0) return new Set()
    const sql = `select name from storage.objects where bucket_id = $1 and name = any($2::text[]) and archived_at is null`
    return new Set((await this.db.query<{ name: string }>(sql, [bucketId, textArray(names)])).rows.map((r) => r.name))
  }

  private async deleteObjects(req: Request, signed: SignedRequest, ctx: RequestContext, bucketId: string): Promise<Response> {
    await this.requireBucket(bucketId)
    const body = xmlParse(await readSmallBody(req, signed), 'Delete')
    const quiet = xmlText(body, 'Quiet')?.trim().toLowerCase() === 'true'
    const objects = xmlChildren(body, 'Object')
    if (objects.some((o) => xmlText(o, 'VersionId'))) throw noVersions()
    const keys = objects.map((o) => xmlText(o, 'Key') ?? '')
    if (keys.length === 0 || keys.length > MAX_KEYS) {
      throw new S3Error('MalformedXML', `A Delete request names between 1 and ${MAX_KEYS} objects`)
    }
    const gone = new Set((await this.storage.rows.remove(ctx, bucketId, keys)).names.map((r) => r.name))
    const kept = await this.present(bucketId, keys.filter((k) => !gone.has(k)))
    // S3 reports a key that did not exist as deleted too.
    const out = keys
      .map((k) => {
        if (kept.has(k)) return xmlNode('Error', xmlElement('Key', k) + xmlElement('Code', 'AccessDenied') + xmlElement('Message', 'Access Denied'))
        return quiet ? '' : xmlNode('Deleted', xmlElement('Key', k))
      })
      .join('')
    return xml(200, xmlDocument('DeleteResult', out))
  }

  /** CopyObject: `x-amz-copy-source` onto `bucketId/key`, with COPY or REPLACE metadata. */
  private async copy(headers: Headers, ctx: RequestContext, bucketId: string, key: string): Promise<Response> {
    this.validateKey(key)
    const source = parseCopySource(headers.get('x-amz-copy-source')!)
    const srcRow = await this.loadObject(ctx, source.bucket, source.key)
    const srcMeta = srcRow.metadata ?? {}
    const etag = String(srcMeta.eTag ?? '""').replace(/"/g, '')
    const srcModified = new Date(String(srcMeta.lastModified ?? '') || iso(srcRow.updated_at))
    if (evaluateConditions(headers, 'x-amz-copy-source-', `"${etag}"`, srcModified) !== null) {
      throw new S3Error('PreconditionFailed', 'At least one of the pre-conditions you specified did not hold')
    }
    const bucket = await this.requireBucket(bucketId)
    const directive = (headers.get('x-amz-metadata-directive') ?? 'COPY').toUpperCase()
    if (directive !== 'COPY' && directive !== 'REPLACE') {
      throw new S3Error('InvalidArgument', 'Unknown metadata directive.')
    }
    const meta: ObjectMeta = directive === 'REPLACE' ? metaFromHeaders(headers) : metaFromStored(srcMeta)
    this.checkMime(bucket, meta.contentType)
    if (source.bucket === bucketId && source.key === key) {
      if (directive !== 'REPLACE') {
        throw new S3Error(
          'InvalidRequest',
          "This copy request is illegal because it is trying to copy an object to itself without changing the object's metadata, storage class, website redirect location or encryption attributes."
        )
      }
    }
    if (source.bucket === bucketId && source.key === key && (bucket.versioning_status ?? 'DISABLED') === 'DISABLED') {
      // Metadata-only update in place: same bytes, same ETag.
      const lastModified = new Date().toISOString()
      const updated = {
        ...srcMeta,
        mimetype: meta.contentType,
        cacheControl: meta.cacheControl,
        contentDisposition: meta.contentDisposition,
        contentEncoding: meta.contentEncoding,
        contentLanguage: meta.contentLanguage,
        expires: meta.expires,
        userMetadata: meta.userMetadata,
        lastModified,
      }
      const res = await this.db.queryAs(ctx, `update storage.objects set metadata = $3::jsonb, updated_at = now() where bucket_id = $1 and name = $2 and ${LIVE} returning id`, [
          bucketId,
          key,
          JSON.stringify(updated),
        ])
      if (res.rows.length === 0) throw new S3Error('AccessDenied', 'Access Denied')
      return xml(200, xmlDocument('CopyObjectResult', xmlElement('LastModified', lastModified) + xmlElement('ETag', `"${etag}"`)))
    }

    const size = Number(srcMeta.size ?? 0)
    const limit = this.storage.objectSizeLimit(bucket)
    if (limit !== undefined && size > limit) {
      throw new S3Error('EntityTooLarge', 'Your proposed upload exceeds the maximum allowed size', { MaxSizeAllowed: String(limit) })
    }
    const staging = this.stagingKey()
    try {
      await copyObject(this.driver, objectPath(srcRow), staging)
    } catch (e) {
      await this.driver.delete(staging).catch(() => {})
      if ((e as { code?: string }).code === 'ENOENT' || /missing/.test(String((e as Error).message))) {
        throw new S3Error('NoSuchKey', 'The specified key does not exist.', { Key: source.key })
      }
      throw e
    }
    const lastModified = await this.commit(ctx, bucketId, key, staging, meta, size, etag)
    return xml(200, xmlDocument('CopyObjectResult', xmlElement('LastModified', lastModified) + xmlElement('ETag', `"${etag}"`)))
  }

  // ── multipart uploads ───────────────────────────────────────────────────

  /** Take up the uploads that were open when the server stopped. Call once at boot, before serving. */
  async loadUploads(): Promise<void> {
    for (const { id, state, startedAt, pieces } of await this.storage.unfinished.all<UploadTarget>('s3')) {
      const touched = Math.max(startedAt.getTime(), ...pieces.map((p) => p.storedAt.getTime()))
      const upload: MultipartUpload = { ...state, id, initiated: startedAt, touched, parts: new Map(), held: new Held(), completing: false }
      for (const p of pieces) {
        // (one that a power cut took away is missing, and completing without it is refused)
        if (this.driver.size && (await this.driver.size(p.staged)) !== p.size) continue
        upload.parts.set(p.n, { staged: p.staged, etag: p.etag, size: p.size, lastModified: p.storedAt })
        this.storage.hold(upload.held, p.staged, p.size)
      }
      this.uploads.set(id, upload)
    }
    await this.sweepUploads()
  }

  /** Whether these staged bytes are a part of an open upload. */
  keepsPiece(key: string): boolean {
    const [root, kind, id] = key.split('/')
    return root === STAGING && kind === 'mpu' && this.uploads.has(id)
  }

  private partKey(uploadId: string, partNumber: number): string {
    return `${STAGING}/mpu/${uploadId}/${partNumber}-${crypto.randomUUID()}`
  }

  /** An upload belongs to whoever started it; service_role sees them all. */
  private owns(ctx: RequestContext, upload: MultipartUpload): boolean {
    return ctx.role === 'service_role' || upload.owner === ownerOf(ctx)
  }

  private getUpload(query: Map<string, string>, ctx: RequestContext, bucketId: string, key: string): MultipartUpload {
    const id = query.get('uploadId') ?? ''
    const upload = this.uploads.get(id)
    if (!upload || upload.bucketId !== bucketId || upload.key !== key || !this.owns(ctx, upload)) {
      throw new S3Error('NoSuchUpload', 'The specified multipart upload does not exist. The upload ID might be invalid, or the multipart upload might have been aborted or completed.', { UploadId: id })
    }
    upload.touched = Date.now()
    return upload
  }

  private async dropUpload(upload: MultipartUpload): Promise<void> {
    this.uploads.delete(upload.id)
    this.storage.release(upload.held)
    await this.driver.deleteMany([...upload.parts.values()].map((p) => p.staged)).catch(() => {})
    await this.storage.unfinished.drop(upload.id).catch(() => {})
  }

  private async sweepUploads(): Promise<void> {
    const cutoff = Date.now() - UPLOAD_TTL_MS
    for (const upload of [...this.uploads.values()]) {
      if (upload.touched < cutoff && !upload.completing) await this.dropUpload(upload)
    }
  }

  /** Start an upload. Write permission is checked here, and again when it completes and the object is created. */
  private async createMultipartUpload(headers: Headers, ctx: RequestContext, bucketId: string, key: string): Promise<Response> {
    this.validateKey(key)
    const bucket = await this.requireBucket(bucketId)
    const meta = metaFromHeaders(headers)
    this.checkMime(bucket, meta.contentType)
    // the size isn't known yet, so a policy on it is decided at the end
    await this.storage.checkWrite(ctx, { bucketId, key, metadata: { size: 0, contentLength: 0, mimetype: meta.contentType }, upsert: true })
    await this.sweepUploads()
    const id = `${crypto.randomUUID().replaceAll('-', '')}${crypto.randomUUID().replaceAll('-', '')}`
    const target: UploadTarget = { bucketId, key, meta, owner: ownerOf(ctx) }
    await this.storage.unfinished.add('s3', id, target)
    this.uploads.set(id, { ...target, id, initiated: new Date(), touched: Date.now(), parts: new Map(), held: new Held(), completing: false })
    return xml(
      200,
      xmlDocument('InitiateMultipartUploadResult', xmlElement('Bucket', bucketId) + xmlElement('Key', key) + xmlElement('UploadId', id))
    )
  }

  private partNumber(query: Map<string, string>): number {
    const n = Number(query.get('partNumber'))
    if (!Number.isInteger(n) || n < 1 || n > 10000) {
      throw new S3Error('InvalidArgument', 'Part number must be an integer between 1 and 10000, inclusive')
    }
    return n
  }

  private async uploadPart(req: Request, signed: SignedRequest, query: Map<string, string>, ctx: RequestContext, bucketId: string, key: string): Promise<Response> {
    const upload = this.getUpload(query, ctx, bucketId, key)
    const n = this.partNumber(query)
    const bucket = await this.requireBucket(bucketId)
    const limit = this.storage.objectSizeLimit(bucket)
    const declared = declaredLength(req, signed)
    if (limit !== undefined && declared !== undefined && declared > limit) {
      throw new S3Error('EntityTooLarge', 'Your proposed upload exceeds the maximum allowed size', { MaxSizeAllowed: String(limit) })
    }
    const partKey = this.partKey(upload.id, n)
    const totals = await this.receive(req, signed, partKey, upload.held, { bucketId, key }, limit, upload.parts.get(n)?.size)
    await this.setPart(upload, n, { staged: partKey, etag: totals.md5Hex, size: totals.size, lastModified: new Date() })
    return new Response(null, { status: 200, headers: { etag: `"${totals.md5Hex}"` } })
  }

  /** Take a stored part into its upload, in place of an earlier one with that number. */
  private async setPart(upload: MultipartUpload, n: number, part: PartInfo): Promise<void> {
    const open = this.uploads.has(upload.id) && !upload.completing
    const drop = open ? upload.parts.get(n)?.staged : part.staged
    if (open) {
      upload.parts.set(n, part)
      await this.storage.unfinished.piece(upload.id, { n, staged: part.staged, size: part.size, etag: part.etag })
    }
    if (drop) {
      this.storage.hold(upload.held, drop, 0)
      await this.driver.delete(drop).catch(() => {})
    }
    if (!open) throw new S3Error('NoSuchUpload', 'The multipart upload was aborted or completed while this part was uploading.')
  }

  private async uploadPartCopy(signed: SignedRequest, query: Map<string, string>, ctx: RequestContext, bucketId: string, key: string): Promise<Response> {
    const upload = this.getUpload(query, ctx, bucketId, key)
    const n = this.partNumber(query)
    const source = parseCopySource(signed.headers.get('x-amz-copy-source')!)
    const srcRow = await this.loadObject(ctx, source.bucket, source.key)
    const srcPath = objectPath(srcRow)
    const size = this.driver.size ? await this.driver.size(srcPath) : Number(srcRow.metadata?.size ?? NaN)
    if (size === null || Number.isNaN(size)) throw new S3Error('NoSuchKey', 'The specified key does not exist.', { Key: source.key })
    let start = 0
    let end = size - 1
    const rangeHeader = signed.headers.get('x-amz-copy-source-range')
    if (rangeHeader) {
      const m = rangeHeader.match(/^bytes=(\d+)-(\d+)$/)
      if (!m || Number(m[2]) < Number(m[1]) || Number(m[2]) >= size) {
        throw new S3Error('InvalidArgument', 'The x-amz-copy-source-range value must be of the form bytes=first-last within the source object')
      }
      start = Number(m[1])
      end = Number(m[2])
    }
    const stream = size === 0 ? null : await openRead(this.driver, srcPath, start, end)
    const md5 = new Bun.CryptoHasher('md5')
    let copied = 0
    async function* source_(): AsyncGenerator<Uint8Array> {
      if (!stream) return
      for await (const chunk of iterateStream(stream)) {
        md5.update(chunk)
        copied += chunk.length
        yield chunk
      }
    }
    const partKey = this.partKey(upload.id, n)
    const bucket = await this.requireBucket(bucketId)
    await this.stage(source_(), partKey, upload.held, { bucketId, key }, this.storage.objectSizeLimit(bucket), upload.parts.get(n)?.size)
    const etag = md5.digest('hex')
    const lastModified = new Date()
    await this.setPart(upload, n, { staged: partKey, etag, size: copied, lastModified })
    return xml(200, xmlDocument('CopyPartResult', xmlElement('LastModified', lastModified.toISOString()) + xmlElement('ETag', `"${etag}"`)))
  }

  private async completeMultipartUpload(
    req: Request,
    url: URL,
    signed: SignedRequest,
    query: Map<string, string>,
    ctx: RequestContext,
    bucketId: string,
    key: string
  ): Promise<Response> {
    const upload = this.getUpload(query, ctx, bucketId, key)
    const body = xmlParse(await readSmallBody(req, signed), 'CompleteMultipartUpload')
    const requested = xmlChildren(body, 'Part').map((p) => ({
      n: Number(xmlText(p, 'PartNumber')),
      etag: (xmlText(p, 'ETag') ?? '').trim().replace(/"/g, ''),
    }))
    if (requested.length === 0) {
      throw new S3Error('MalformedXML', 'The XML you provided was not well-formed or did not validate against our published schema')
    }
    for (let i = 1; i < requested.length; i++) {
      if (requested[i].n <= requested[i - 1].n) {
        throw new S3Error('InvalidPartOrder', 'The list of parts was not in ascending order. Parts must be ordered by part number.')
      }
    }
    for (let i = 0; i < requested.length; i++) {
      const part = upload.parts.get(requested[i].n)
      if (!part || part.etag !== requested[i].etag) {
        throw new S3Error('InvalidPart', 'One or more of the specified parts could not be found. The part might not have been uploaded, or the specified entity tag might not have matched the part\'s entity tag.', {
          PartNumber: String(requested[i].n),
        })
      }
      if (i < requested.length - 1 && part.size < MIN_PART_SIZE) {
        throw new S3Error('EntityTooSmall', 'Your proposed upload is smaller than the minimum allowed size', {
          PartNumber: String(requested[i].n),
          ProposedSize: String(part.size),
          MinSizeAllowed: String(MIN_PART_SIZE),
        })
      }
    }
    if (upload.completing) throw new S3Error('OperationAborted', 'A conflicting operation is in progress on this multipart upload. Please try again.')
    const bucket = await this.requireBucket(bucketId)
    const parts = requested.map((r) => ({ n: r.n, ...upload.parts.get(r.n)! }))
    const total = parts.reduce((s, p) => s + p.size, 0)
    const limit = this.storage.objectSizeLimit(bucket)
    if (limit !== undefined && total > limit) {
      throw new S3Error('EntityTooLarge', 'Your proposed upload exceeds the maximum allowed size', { MaxSizeAllowed: String(limit) })
    }

    upload.completing = true
    try {
      const driver = this.driver
      async function* concatenated(): AsyncGenerator<Uint8Array> {
        for (const p of parts) {
          if (p.size === 0) continue
          const stream = await openRead(driver, p.staged)
          if (!stream) throw new S3Error('InvalidPart', `Part ${p.n} is missing from storage.`)
          yield* iterateStream(stream)
        }
      }
      const staging = this.stagingKey()
      try {
        await putFromIterable(this.driver, staging, concatenated())
      } catch (e) {
        await this.driver.delete(staging).catch(() => {})
        throw e
      }
      const md5 = new Bun.CryptoHasher('md5')
      for (const p of parts) md5.update(Uint8Array.fromHex(p.etag))
      const etag = `${md5.digest('hex')}-${parts.length}`
      await this.commit(ctx, bucketId, key, staging, upload.meta, total, etag, isCreateOnly(signed.headers))
      await this.dropUpload(upload)
      const location = `${url.origin}${S3_PATH}/${uriEscape(bucketId)}/${key.split('/').map(uriEscape).join('/')}`
      return xml(
        200,
        xmlDocument(
          'CompleteMultipartUploadResult',
          xmlElement('Location', location) + xmlElement('Bucket', bucketId) + xmlElement('Key', key) + xmlElement('ETag', `"${etag}"`)
        )
      )
    } finally {
      upload.completing = false
    }
  }

  private async abortMultipartUpload(query: Map<string, string>, ctx: RequestContext, bucketId: string, key: string): Promise<Response> {
    const upload = this.getUpload(query, ctx, bucketId, key)
    await this.dropUpload(upload)
    return new Response(null, { status: 204 })
  }

  private async listParts(query: Map<string, string>, ctx: RequestContext, bucketId: string, key: string): Promise<Response> {
    const upload = this.getUpload(query, ctx, bucketId, key)
    const maxParts = Math.min(Number(query.get('max-parts') ?? 1000) || 1000, 1000)
    const marker = Number(query.get('part-number-marker') ?? 0) || 0
    const all = [...upload.parts.entries()].filter(([n]) => n > marker).sort((a, b) => a[0] - b[0])
    const page = all.slice(0, maxParts)
    const truncated = all.length > page.length
    const parts = page
      .map(([n, p]) =>
        xmlNode(
          'Part',
          xmlElement('PartNumber', n) + xmlElement('LastModified', p.lastModified.toISOString()) + xmlElement('ETag', `"${p.etag}"`) + xmlElement('Size', p.size)
        )
      )
      .join('')
    return xml(
      200,
      xmlDocument(
        'ListPartsResult',
        xmlElement('Bucket', bucketId) +
          xmlElement('Key', key) +
          xmlElement('UploadId', upload.id) +
          xmlNode('Initiator', xmlElement('ID', 'bunbase') + xmlElement('DisplayName', 'bunbase')) +
          xmlNode('Owner', xmlElement('ID', 'bunbase') + xmlElement('DisplayName', 'bunbase')) +
          xmlElement('StorageClass', 'STANDARD') +
          xmlElement('PartNumberMarker', marker) +
          xmlElement('NextPartNumberMarker', page.length ? page[page.length - 1][0] : marker) +
          xmlElement('MaxParts', maxParts) +
          xmlElement('IsTruncated', truncated) +
          parts
      )
    )
  }

  private async listMultipartUploads(query: Map<string, string>, ctx: RequestContext, bucketId: string): Promise<Response> {
    await this.requireBucket(bucketId)
    const prefix = query.get('prefix') ?? ''
    const delimiter = query.get('delimiter') ?? ''
    const encodingType = query.get('encoding-type')
    if (encodingType !== undefined && encodingType !== 'url') throw new S3Error('InvalidArgument', 'Invalid Encoding Method specified in Request')
    const max = Number(query.get('max-uploads') ?? 1000)
    if (!Number.isInteger(max) || max < 1 || max > 1000) throw new S3Error('InvalidParameter', 'Invalid Parameter MaxUploads')
    const keyMarker = query.get('key-marker') ?? ''
    const idMarker = query.get('upload-id-marker') ?? ''

    const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
    const order = (a: MultipartUpload, b: MultipartUpload) =>
      byText(a.key, b.key) || a.initiated.getTime() - b.initiated.getTime() || byText(a.id, b.id)
    const open = [...this.uploads.values()].filter((u) => u.bucketId === bucketId && u.key.startsWith(prefix) && this.owns(ctx, u)).sort(order)
    // Upload ids don't follow the order, so the marker's place is looked up. If it is gone, that key's uploads are listed
    // again rather than skipped.
    const marker = open.find((u) => u.key === keyMarker && u.id === idMarker)
    const afterMarker = (u: MultipartUpload) => {
      if (!keyMarker || u.key > keyMarker) return !(keyMarker && delimiter && keyMarker.endsWith(delimiter) && u.key.startsWith(keyMarker))
      return u.key === keyMarker && idMarker !== '' && (!marker || order(u, marker) > 0)
    }
    const entries: { key: string; id: string; upload?: MultipartUpload }[] = []
    for (const upload of open.filter(afterMarker)) {
      const at = delimiter ? upload.key.indexOf(delimiter, prefix.length) : -1
      if (at === -1) {
        entries.push({ key: upload.key, id: upload.id, upload })
        continue
      }
      const common = upload.key.slice(0, at + delimiter.length)
      const last = entries.at(-1)
      if (last?.upload || last?.key !== common) entries.push({ key: common, id: upload.id })
    }
    const page = entries.slice(0, max)
    const truncated = entries.length > max
    const enc = (s: string) => (encodingType ? s.split('/').map(encodeURIComponent).join('/') : s)
    const items = page
      .map(({ key, id, upload: u }) =>
        u
          ? xmlNode(
              'Upload',
              xmlElement('Key', enc(key)) +
                xmlElement('UploadId', id) +
                xmlNode('Initiator', xmlElement('ID', 'bunbase') + xmlElement('DisplayName', 'bunbase')) +
                xmlNode('Owner', xmlElement('ID', 'bunbase') + xmlElement('DisplayName', 'bunbase')) +
                xmlElement('StorageClass', 'STANDARD') +
                xmlElement('Initiated', u.initiated.toISOString())
            )
          : xmlNode('CommonPrefixes', xmlElement('Prefix', enc(key)))
      )
      .join('')
    return xml(
      200,
      xmlDocument(
        'ListMultipartUploadsResult',
        xmlElement('Bucket', bucketId) +
          xmlElement('KeyMarker', enc(keyMarker)) +
          xmlElement('UploadIdMarker', idMarker) +
          (truncated ? xmlElement('NextKeyMarker', enc(page.at(-1)!.key)) + xmlElement('NextUploadIdMarker', page.at(-1)!.id) : '') +
          xmlElement('Prefix', enc(prefix)) +
          (delimiter ? xmlElement('Delimiter', enc(delimiter)) : '') +
          (encodingType ? xmlElement('EncodingType', encodingType) : '') +
          xmlElement('MaxUploads', max) +
          xmlElement('IsTruncated', truncated) +
          items
      )
    )
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────

/** The bucket and key a path-style URL names. */
function target(url: URL): { bucket: string; key: string } {
  const [bucket = '', ...key] = url.pathname.slice(S3_PATH.length + 1).split('/').map((s) => {
    try {
      return decodeURIComponent(s)
    } catch {
      throw new S3Error('InvalidURI', `Couldn't parse the specified URI: ${s}`)
    }
  })
  return { bucket, key: key.join('/') }
}

/** A form upload, whose signature is in the form. A request signed any other way is not one. */
function isPostForm(req: Request, url: URL): boolean {
  return (
    req.method === 'POST' &&
    /^multipart\/form-data\b/i.test(req.headers.get('content-type') ?? '') &&
    !req.headers.get('authorization')?.startsWith('AWS4-HMAC-SHA256 ') &&
    !url.searchParams.has('X-Amz-Credential') &&
    /^\/[^/]+\/?$/.test(url.pathname.slice(S3_PATH.length))
  )
}

function xml(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/xml' } })
}

function iso(v: Date | string | null): string {
  return isoOrNull(v) ?? new Date(0).toISOString()
}

/** ISO 8601 with milliseconds, as S3 writes timestamps in XML. */
function isoDate(v: Date | string | null): string {
  const d = new Date(iso(v))
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString()
}

/** Decoded body length the client declared, if any. */
function declaredLength(req: Request, signed: SignedRequest): number | undefined {
  const raw = signed.payloadHash.startsWith('STREAMING-')
    ? req.headers.get('x-amz-decoded-content-length')
    : req.headers.get('content-length')
  if (raw === null) return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

/** System metadata and x-amz-meta-* from a PutObject / CreateMultipartUpload / CopyObject(REPLACE). */
function metaFromHeaders(h: { get(name: string): string | null; forEach(fn: (value: string, name: string) => void): void }): ObjectMeta {
  const encoding = (h.get('content-encoding') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s.toLowerCase() !== 'aws-chunked')
    .join(', ')
  const userMetadata: Record<string, string> = {}
  h.forEach((value, name) => {
    if (name.startsWith('x-amz-meta-')) userMetadata[name.slice('x-amz-meta-'.length)] = value
  })
  return {
    contentType: normalizeContentType(h.get('content-type') || 'application/octet-stream'),
    cacheControl: h.get('cache-control') || 'no-cache',
    contentDisposition: h.get('content-disposition') || undefined,
    contentEncoding: encoding || undefined,
    contentLanguage: h.get('content-language') || undefined,
    expires: h.get('expires') || undefined,
    userMetadata,
  }
}

/** ObjectMeta from a storage.objects metadata column (CopyObject with COPY). */
function metaFromStored(m: Record<string, unknown>): ObjectMeta {
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined)
  return {
    contentType: str(m.mimetype) ?? 'application/octet-stream',
    cacheControl: str(m.cacheControl) ?? 'no-cache',
    contentDisposition: str(m.contentDisposition),
    contentEncoding: str(m.contentEncoding),
    contentLanguage: str(m.contentLanguage),
    expires: str(m.expires),
    userMetadata: (m.userMetadata as Record<string, string> | undefined) ?? {},
  }
}

/** `x-amz-copy-source`: `[/]bucket/key[?versionId=…]`, URL-encoded. */
const noVersions = () => new S3Error('NotSupported', 'S3 object versioning (versionId) is not supported')

/** S3 takes only `If-None-Match: *` on writes: store the object if there is none by that name. */
function isCreateOnly(headers: Headers): boolean {
  const value = headers.get('if-none-match')
  if (value !== null && value !== '*') throw new S3Error('InvalidArgument', 'If-None-Match only accepts * on writes')
  return value !== null
}

function asPreconditionFailed(e: unknown): unknown {
  const taken = (e as { code?: string }).code === '23505' || (e instanceof ApiError && e.status === 409)
  return taken ? new S3Error('PreconditionFailed', 'At least one of the pre-conditions you specified did not hold') : e
}

function parseCopySource(raw: string): { bucket: string; key: string } {
  if (raw.includes('?versionId=')) throw noVersions()
  let v = raw.split('?')[0]
  try {
    v = decodeURIComponent(v)
  } catch {
    throw new S3Error('InvalidArgument', 'Invalid copy source encoding')
  }
  if (v.startsWith('/')) v = v.slice(1)
  const slash = v.indexOf('/')
  if (slash <= 0 || slash === v.length - 1) {
    throw new S3Error('InvalidArgument', 'Copy Source must mention the source bucket and key: sourcebucket/sourcekey')
  }
  return { bucket: v.slice(0, slash), key: v.slice(slash + 1) }
}

function etagListMatches(list: string, etag: string): boolean {
  const bare = etag.replace(/"/g, '')
  return list.split(',').some((t) => {
    const s = t.trim().replace(/^W\//, '').replace(/"/g, '')
    return s === '*' || s === bare
  })
}

/**
 * RFC 7232 conditionals as S3 applies them: If-Match / If-Unmodified-Since
 * fail with 412, If-None-Match / If-Modified-Since answer 304 (for CopyObject's
 * x-amz-copy-source-* variants, every failure is a 412). Null means proceed.
 */
function evaluateConditions(h: Headers, prefix: string, etag: string, lastModified: Date): 304 | 412 | null {
  const get = (n: string) => h.get(`${prefix}${n}`)
  const seconds = Math.floor(lastModified.getTime() / 1000)
  const date = (v: string | null) => {
    if (!v) return null
    const t = Date.parse(v)
    return Number.isNaN(t) ? null : Math.floor(t / 1000)
  }
  const ifMatch = get('if-match')
  const ifUnmodified = date(get('if-unmodified-since'))
  if (ifMatch !== null) {
    if (!etagListMatches(ifMatch, etag)) return 412
  } else if (ifUnmodified !== null && seconds > ifUnmodified) {
    return 412
  }
  const notModified = prefix ? 412 : 304
  const ifNoneMatch = get('if-none-match')
  const ifModified = date(get('if-modified-since'))
  if (ifNoneMatch !== null) {
    if (etagListMatches(ifNoneMatch, etag)) return notModified
  } else if (ifModified !== null && seconds <= ifModified) {
    return notModified
  }
  return null
}
