/**
 * Storage's vector buckets (`/storage/v1/vector/*`, `supabase.storage.vectors`): embeddings kept in indexes, searched by
 * likeness. As when Supabase runs on your own machine, pgvector does the work: each index is a table in the schema
 * `storage_vectors`, with an HNSW index. Only service_role may use them.
 *
 * Two things are as on hosted Supabase instead: a vector comes back as it was sent (only the HNSW index holds it in half
 * precision, which is what lets it take 4000 dimensions), and a search may ask for up to 10,000, 100 to a page.
 */
import { sha256Hex } from '../crypto.js'
import type { Database, Querier } from '../db/database.js'
import { pgErrorOf } from '../db/errors.js'
import { verifyJwt } from '../jwt.js'
import { ApiError } from '../types.js'
import { jsonResponse as json, readBody, requestToken } from '../http.js'
import { jwtRefusal, noRoute } from './handler.js'
import type { S3Credentials } from './s3/credentials.js'
import { S3Error } from './s3/errors.js'
import { verifyRequest } from './s3/sigv4.js'
import { filterSql, usesKey } from './vector-filter.js'
import { check, fail, invalid, type Rule } from './vector-rules.js'

export const VECTOR_PATH = '/storage/v1/vector'

export interface VectorConfig {
  /** config.toml [storage.vector].max_buckets; 10 when unset */
  maxBuckets?: number
  /** config.toml [storage.vector].max_indexes: indexes in one bucket; 20 when unset */
  maxIndexes?: number
  /** config.toml [storage.vector.buckets.*]: buckets to create at boot if absent */
  buckets?: string[]
}

interface Settings extends VectorConfig {
  jwtSecret: string
  anonKey: string
  /** the S3 keys, with which AWS's own S3 Vectors clients sign; null when the S3 protocol is off */
  s3: S3Credentials | null
  log: (message: string) => void
}

type Metadata = Record<string, string | number | boolean | (string | number | boolean)[]>
/** Any request's body, once it has been checked against the rules of its operation. */
interface Body {
  vectorBucketName: string
  indexName: string
  dimension: number
  distanceMetric: 'cosine' | 'euclidean'
  dataType: string
  metadataConfiguration?: { nonFilterableMetadataKeys: string[] }
  vectors: { key: string; data: { float32: number[] }; metadata?: Metadata }[]
  keys: string[]
  queryVector: { float32: number[] }
  topK: number
  filter?: unknown
  returnData?: boolean
  returnDistance?: boolean
  returnMetadata?: boolean
  maxResults?: number
  nextToken?: string
  prefix?: string
  segmentCount?: number
  segmentIndex?: number
}

/** An index and where its vectors are. */
interface Index {
  table: string
  metric: 'cosine' | 'euclidean'
  dimension: number
  /** metadata keys that a filter may not use */
  hidden: string[]
  /** pgvector's schema, quoted */
  ext: string
  /** pgvector can go on searching until enough rows pass the filter (0.8 on) */
  iterates: boolean
}

const MAX_DIMENSIONS = 4000 // what an HNSW index on halfvec takes
/** the most that one answer to a search holds; the rest is on further pages */
const QUERY_PAGE = 100
const MAX_FILTERABLE_BYTES = 2048
const MAX_METADATA_BYTES = 40 * 1024
const MAX_METADATA_KEYS = 50
const MB = 1024 * 1024

const str: Rule = { type: 'string' }
const bool: Rule = { type: 'boolean' }
const key: Rule = { type: 'string', min: 1, max: 1024 }
const indexName: Rule = { type: 'string', min: 3, max: 45, pattern: '^[a-z0-9](?:[a-z0-9.-]{1,61})?[a-z0-9]$' }
const int = (min: number, max: number): Rule => ({ type: 'integer', min, max })
const list = (items: Rule, min: number, max?: number, unique?: boolean): Rule => ({ type: 'array', items, min, max, unique })
const object = (properties: Record<string, Rule>, required: string[], strict?: boolean): Rule => ({ type: 'object', properties, required, strict })
const floats = (strict?: boolean) => object({ float32: list({ type: 'number' }, 1) }, ['float32'], strict)
const primitive: Rule = { anyOf: [str, bool, { type: 'number' }] }

const page = { maxResults: int(1, 500), nextToken: str, prefix: str }
const bucket = object({ vectorBucketName: str }, ['vectorBucketName'])
const index = object({ vectorBucketName: str, indexName }, ['vectorBucketName', 'indexName'])

const RULES: Record<string, Rule> = {
  CreateVectorBucket: bucket,
  GetVectorBucket: bucket,
  DeleteVectorBucket: bucket,
  ListVectorBuckets: object(page, []),
  CreateIndex: object(
    {
      dataType: { type: 'string', oneOf: ['float32'] },
      dimension: int(1, 4096),
      distanceMetric: { type: 'string', oneOf: ['cosine', 'euclidean'] },
      indexName,
      metadataConfiguration: object({ nonFilterableMetadataKeys: list({ type: 'string', min: 1, max: 63 }, 1, 10, true) }, ['nonFilterableMetadataKeys']),
      vectorBucketName: str,
    },
    ['dataType', 'dimension', 'distanceMetric', 'indexName', 'vectorBucketName']
  ),
  GetIndex: index,
  DeleteIndex: index,
  ListIndexes: object({ vectorBucketName: str, ...page }, ['vectorBucketName']),
  PutVectors: object(
    {
      vectorBucketName: str,
      indexName,
      vectors: list(
        object({ data: floats(), metadata: { type: 'object', values: { anyOf: [primitive, list(primitive, 0)] } }, key }, ['data', 'key']),
        1,
        500
      ),
    },
    ['vectorBucketName', 'indexName', 'vectors']
  ),
  GetVectors: object({ indexName: str, keys: list(key, 1, 100), returnData: bool, returnMetadata: bool, vectorBucketName: str }, ['indexName', 'keys', 'vectorBucketName']),
  DeleteVectors: object({ vectorBucketName: str, indexName: str, keys: list(key, 1, 500) }, ['vectorBucketName', 'indexName', 'keys']),
  ListVectors: object(
    {
      vectorBucketName: str,
      indexArn: str,
      indexName,
      maxResults: int(1, 1000),
      nextToken: str,
      returnData: bool,
      returnMetadata: bool,
      segmentCount: int(1, 16),
      segmentIndex: int(0, 15),
    },
    ['vectorBucketName', 'indexName']
  ),
  QueryVectors: object(
    {
      filter: { type: 'object' },
      indexArn: str,
      indexName,
      nextToken: { type: 'string', min: 1, max: 4096 },
      queryVector: floats(true),
      returnDistance: bool,
      returnMetadata: bool,
      topK: int(1, 10_000),
      vectorBucketName: str,
    },
    ['vectorBucketName', 'indexName', 'queryVector', 'topK'],
    true
  ),
}

const missing = (name: string) => fail(404, 'NotFoundException', `resource "${name}" not found`)
const exists = (what: string, name: string) => fail(409, 'ConflictException', `${what} "${name}" already exists`)
const badRequest = (status: number, message: string) => fail(status, 'InvalidRequest', message, 'Error')
const denied = (message: string) => fail(403, 'AccessDenied', message, 'Unauthorized')
const unavailable = (why: string) => fail(409, 'FeatureNotEnabled', `Vector buckets need pgvector 0.7 or newer: ${why}`)

/** One change of buckets or indexes at a time, so that they are counted right. */
const LOCK = `select pg_advisory_xact_lock(hashtext('storage.vector_buckets'))`
const EXTENSION = `select quote_ident(n.nspname) as ext, e.extversion as version from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'vector'`
const seconds = (column: string) => `floor(extract(epoch from ${column}))::float8`
const tableOf = (id: string) => `storage_vectors."vector_${id.replaceAll('"', '""')}"`
const literal = (values: number[]) => `[${values.join(',')}]`
const newer = (version: string, minor: number) => {
  const [a, b] = version.split('.').map(Number)
  return a > 0 || b >= minor
}

/** One page of rows that were read one more than asked for, and where the next page starts. */
function paged<T extends { name: string }>(rows: T[], size: number): { rows: T[]; nextToken?: string } {
  return rows.length > size ? { rows: rows.slice(0, size), nextToken: rows[size - 1].name } : { rows }
}

export class VectorBuckets {
  constructor(
    private db: Database,
    private config: Settings
  ) {}

  async ensureBuckets(): Promise<void> {
    for (const name of this.config.buckets ?? []) {
      await this.db.query(`insert into storage.buckets_vectors (id) values ($1) on conflict do nothing`, [name])
    }
  }

  async fetch(req: Request, url: URL): Promise<Response> {
    const operation = url.pathname.slice(VECTOR_PATH.length + 1)
    if (req.method !== 'POST' || !Object.hasOwn(RULES, operation)) return noRoute(req, url)
    let name = operation
    try {
      const limit = operation === 'PutVectors' ? 20 * MB : MB
      let raw: Uint8Array
      // (AWS's clients sign the body too, so it has to be read first)
      if (/^AWS4-HMAC-SHA256\b/.test(req.headers.get('authorization') ?? '') || url.searchParams.has('X-Amz-Signature')) {
        raw = await readBody(req, limit, () => badRequest(413, 'Request body is too large'))
        await this.checkSignature(req, url, raw)
      } else {
        await this.checkToken(req, url)
        raw = await readBody(req, limit, () => badRequest(413, 'Request body is too large'))
      }
      if (this.db.engine.minimalBootstrap) throw unavailable('start with the native or the wasm engine')
      const body = parse(req, raw, RULES[operation])
      name = body.indexName ?? body.vectorBucketName
      const answer = await this.run(operation, body)
      return answer === undefined ? new Response(null, { status: 200 }) : json(200, answer)
    } catch (e) {
      const known = e instanceof ApiError ? e : e instanceof S3Error ? fail(e.status, e.code, e.message) : fromPostgres(e, name)
      if (known) return json(known.status, known.body)
      this.config.log(`[vector] ${operation} failed: ${e instanceof Error ? e.message : e}`)
      return json(500, { statusCode: '500', error: 'Internal', message: 'Internal Server Error', code: 'InternalError' })
    }
  }

  private async checkToken(req: Request, url: URL): Promise<void> {
    const token = requestToken(req, url)
    if (!token) throw denied('Missing signature')
    const claims = await verifyJwt(token, this.config.jwtSecret)
    if (!claims) throw denied(await jwtRefusal(token, this.config.jwtSecret))
    if (claims.role !== 'service_role') throw denied('Access denied: Invalid role')
  }

  /** AWS's S3 Vectors clients sign with the S3 keys, or with a signed-in user's token, which has to be service_role's. */
  private async checkSignature(req: Request, url: URL, raw: Uint8Array): Promise<void> {
    const keys = this.config.s3
    if (!keys) throw denied('The S3 protocol is disabled on this server ([storage.s3_protocol] enabled = false).')
    const hash = sha256Hex(raw)
    const lookup = (id: string, sessionToken: string | null) => (sessionToken ? this.config.anonKey : id === keys.accessKeyId ? keys.secretAccessKey : null)
    const signed = verifyRequest(req, url, lookup, undefined, { service: 's3vectors', bodyHash: hash })
    if (signed.payloadHash !== hash && signed.payloadHash !== 'UNSIGNED-PAYLOAD') {
      throw new S3Error('XAmzContentSHA256Mismatch', "The provided 'x-amz-content-sha256' header does not match what was computed.")
    }
    if (signed.sessionToken && (await verifyJwt(signed.sessionToken, this.config.jwtSecret))?.role !== 'service_role') {
      throw denied('Access denied: Invalid role')
    }
  }

  private run(operation: string, b: Body): Promise<object | void> {
    switch (operation) {
      case 'CreateVectorBucket':
        return this.createBucket(b.vectorBucketName)
      case 'GetVectorBucket':
        return this.getBucket(b.vectorBucketName)
      case 'DeleteVectorBucket':
        return this.deleteBucket(b.vectorBucketName)
      case 'ListVectorBuckets':
        return this.listBuckets(b)
      case 'CreateIndex':
        return this.createIndex(b)
      case 'GetIndex':
        return this.getIndex(b)
      case 'DeleteIndex':
        return this.deleteIndex(b)
      case 'ListIndexes':
        return this.listIndexes(b)
      case 'PutVectors':
        return this.put(b)
      case 'GetVectors':
        return this.get(b)
      case 'DeleteVectors':
        return this.delete(b)
      case 'ListVectors':
        return this.list(b)
      default:
        return this.query(b)
    }
  }

  // ── buckets ─────────────────────────────────────────────────────────────

  private createBucket(name: string): Promise<void> {
    const max = this.config.maxBuckets ?? 10
    return this.db.transaction(async (q) => {
      await q(LOCK)
      const { rows } = await q(`select count(*)::int as n, coalesce(bool_or(id = $1::text), false) as taken from storage.buckets_vectors`, [name])
      if (rows[0].taken) throw exists('vector bucket', name)
      if (rows[0].n >= max) {
        throw fail(400, 'S3VectorMaxBucketsExceeded', `Maximum number of buckets exceeded. Max allowed is ${max}. Set max_buckets under [storage.vector] in config.toml to change it.`)
      }
      await q(`insert into storage.buckets_vectors (id) values ($1)`, [name])
    })
  }

  private async getBucket(name: string): Promise<object> {
    const { rows } = await this.db.query(`select id as "vectorBucketName", ${seconds('created_at')} as "creationTime" from storage.buckets_vectors where id = $1`, [name])
    if (!rows[0]) throw missing(name)
    return { vectorBucket: rows[0] }
  }

  private deleteBucket(name: string): Promise<void> {
    return this.db.transaction(async (q) => {
      await q(LOCK)
      if ((await q(`select from storage.vector_indexes where bucket_id = $1 limit 1`, [name])).rows.length) {
        throw fail(400, 'VectorBucketNotEmpty', `Vector Bucket "${name}" not empty`)
      }
      await q(`delete from storage.buckets_vectors where id = $1`, [name])
    })
  }

  private async listBuckets({ maxResults = 500, nextToken = '', prefix = '' }: Body): Promise<object> {
    const res = await this.db.query<{ name: string; created: number }>(
      `select id as name, ${seconds('created_at')} as created from storage.buckets_vectors
       where starts_with(id, $1) and id > $2 collate "C" order by id collate "C" limit $3`,
      [prefix, nextToken, maxResults + 1]
    )
    const { rows, nextToken: next } = paged(res.rows, maxResults)
    return { vectorBuckets: rows.map((r) => ({ vectorBucketName: r.name, creationTime: r.created })), nextToken: next }
  }

  // ── indexes ─────────────────────────────────────────────────────────────

  private async createIndex(b: Body): Promise<void> {
    if (b.dimension > MAX_DIMENSIONS) {
      throw invalid(`dimension must be an integer in [1, ${MAX_DIMENSIONS}] for this vector backend, got: ${b.dimension}`)
    }
    const max = this.config.maxIndexes ?? 20
    await this.db.transaction(async (q) => {
      await q(LOCK)
      const { rows } = await q(
        `select exists (select from storage.buckets_vectors where id = $1) as bucket, count(*)::int as n, coalesce(bool_or(name = $2::text), false) as taken
         from storage.vector_indexes where bucket_id = $1`,
        [b.vectorBucketName, b.indexName]
      )
      if (!rows[0].bucket) throw missing(b.vectorBucketName)
      if (rows[0].taken) throw exists('vector index', b.indexName)
      if (rows[0].n >= max) {
        throw fail(400, 'S3VectorMaxIndexesExceeded', `Maximum number of indexes exceeded. Max allowed is ${max}. Set max_indexes under [storage.vector] in config.toml to change it.`)
      }
      const ext = await installPgvector(q)
      const made = await q(
        `insert into storage.vector_indexes (bucket_id, data_type, name, dimension, distance_metric, metadata_configuration)
         values ($1, $2, $3, $4, $5, $6::text::jsonb) returning id`,
        [b.vectorBucketName, b.dataType, b.indexName, b.dimension, b.distanceMetric, b.metadataConfiguration ? JSON.stringify(b.metadataConfiguration) : null]
      )
      const table = tableOf(made.rows[0].id)
      await q(`create schema if not exists storage_vectors`)
      // (a type's size can't be a parameter; it is a whole number, checked above)
      await q(`create table ${table} (key text collate "C" primary key, embedding ${ext}.vector(${b.dimension}) not null, metadata jsonb not null default '{}')`)
      await q(`create index on ${table} using hnsw ((embedding::${ext}.halfvec(${b.dimension})) ${ext}.${b.distanceMetric === 'euclidean' ? 'halfvec_l2_ops' : 'halfvec_cosine_ops'})`)
    })
  }

  private async getIndex(b: Body): Promise<object> {
    const { rows } = await this.db.query(
      `select name as "indexName", data_type as "dataType", dimension, distance_metric as "distanceMetric", metadata_configuration as "metadataConfiguration",
         bucket_id as "vectorBucketName", ${seconds('created_at')} as "creationTime"
       from storage.vector_indexes where bucket_id = $1 and name = $2`,
      [b.vectorBucketName, b.indexName]
    )
    if (!rows[0]) throw missing(b.indexName)
    return { index: rows[0] }
  }

  private deleteIndex(b: Body): Promise<void> {
    return this.db.transaction(async (q) => {
      await q(LOCK)
      const { rows } = await q(`delete from storage.vector_indexes where bucket_id = $1 and name = $2 returning id`, [b.vectorBucketName, b.indexName])
      if (!rows[0]) throw missing(b.indexName)
      await q(`drop table if exists ${tableOf(rows[0].id)}`)
    })
  }

  private async listIndexes({ vectorBucketName, maxResults = 500, nextToken = '', prefix = '' }: Body): Promise<object> {
    const res = await this.db.query<{ name: string; created: number }>(
      `select name, ${seconds('created_at')} as created from storage.vector_indexes
       where bucket_id = $1 and starts_with(name, $2) and name > $3 order by name limit $4`,
      [vectorBucketName, prefix, nextToken, maxResults + 1]
    )
    const { rows, nextToken: next } = paged(res.rows, maxResults)
    return { indexes: rows.map((r) => ({ indexName: r.name, vectorBucketName, creationTime: r.created })), nextToken: next }
  }

  private async find(b: Body): Promise<Index> {
    const { rows } = await this.db.query<{ id: string; metric: Index['metric']; dimension: number; conf: { nonFilterableMetadataKeys?: string[] } | null; ext: string | null; version: string }>(
      `select i.id, i.distance_metric as metric, i.dimension, i.metadata_configuration as conf, e.ext, e.version
       from storage.vector_indexes i left join (${EXTENSION}) e on true where i.bucket_id = $1 and i.name = $2`,
      [b.vectorBucketName, b.indexName]
    )
    const row = rows[0]
    if (!row) throw missing(b.indexName)
    if (!row.ext) throw unavailable('the extension "vector" was dropped, and the vectors with it')
    return { table: tableOf(row.id), metric: row.metric, dimension: row.dimension, hidden: row.conf?.nonFilterableMetadataKeys ?? [], ext: row.ext, iterates: newer(row.version, 8) }
  }

  // ── vectors ─────────────────────────────────────────────────────────────

  private async put(b: Body): Promise<void> {
    if (new Set(b.vectors.map((v) => v.key)).size < b.vectors.length) throw invalid('Request must not contain duplicate keys')
    const { table, hidden, ext } = await this.find(b)
    for (const v of b.vectors) checkMetadata(v.key, v.metadata ?? {}, hidden)
    const rows = b.vectors
      .map((v) => ({ key: v.key, embedding: literal(v.data.float32), metadata: v.metadata ?? {} }))
      .sort((x, y) => (x.key < y.key ? -1 : 1)) // always the same order, so two writers can't block each other
    await this.db.query(
      `insert into ${table} (key, embedding, metadata)
       select key, embedding::${ext}.vector, metadata from jsonb_to_recordset($1::text::jsonb) as v(key text, embedding text, metadata jsonb)
       on conflict (key) do update set embedding = excluded.embedding, metadata = excluded.metadata`,
      [JSON.stringify(rows)]
    )
  }

  private async get(b: Body): Promise<object> {
    const { table } = await this.find(b)
    const { rows } = await this.db.query<Row>(`select ${columns(b)} from ${table} where key = any($1::text[])`, [b.keys])
    return { vectors: rows.map(vector) }
  }

  private async delete(b: Body): Promise<void> {
    const { table } = await this.find(b)
    await this.db.query(`delete from ${table} where key = any($1::text[])`, [b.keys])
  }

  private async list(b: Body): Promise<object> {
    const { maxResults = 500, nextToken = '', segmentCount, segmentIndex } = b
    if ((segmentCount === undefined) !== (segmentIndex === undefined)) throw invalid('segmentCount and segmentIndex must be provided together')
    if (segmentIndex! >= segmentCount!) throw invalid('segmentIndex must be less than segmentCount')
    const { table } = await this.find(b)
    const { rows } = await this.db.query<Row>(
      `select ${columns(b)} from ${table} where key > $1 and mod(abs(hashtext(key)::bigint), $2::bigint) = $3::bigint order by key limit $4`,
      [nextToken, segmentCount ?? 1, segmentIndex ?? 0, maxResults + 1]
    )
    const { rows: found, nextToken: next } = paged(rows, maxResults)
    return { vectors: found.map(vector), nextToken: next }
  }

  private async query(b: Body): Promise<object> {
    const start = b.nextToken === undefined ? 0 : pageStart(b.nextToken)
    if (start === undefined || start >= b.topK) throw invalid('Invalid nextToken')
    const size = Math.min(QUERY_PAGE, b.topK - start)
    const more = start + size < b.topK
    const params: unknown[] = [literal(b.queryVector.float32), size + (more ? 1 : 0), start]
    const where = b.filter === undefined ? '' : `where ${filterSql(b.filter, params)}`
    const { table, metric, dimension, hidden, ext, iterates } = await this.find(b)
    const secret = hidden.find((k) => usesKey(b.filter, k))
    if (secret !== undefined) throw invalid(`Metadata key "${secret}" is configured as non-filterable`)

    const distance = `embedding::${ext}.halfvec(${dimension}) operator(${ext}.${metric === 'euclidean' ? '<->' : '<=>'}) $1::text::${ext}.halfvec`
    const wanted = `key as name${b.returnDistance ? `, ${distance} as distance` : ''}${b.returnMetadata ? ', metadata' : ''}`
    const rows = await this.db.transaction(async (q) => {
      if (b.topK > QUERY_PAGE) {
        // compared with every vector: an HNSW index finds only about the nearest, and pages have to fit together
        await q(`select set_config('enable_indexscan', 'off', true)`)
      } else {
        // how many the index looks at; with a filter, it goes on until enough of them pass
        await q(`select set_config('hnsw.ef_search', $1, true)`, [String(Math.max(b.topK, 40))])
        if (where && iterates) await q(`select set_config('hnsw.iterative_scan', 'strict_order', true)`)
      }
      return (await q(`select ${wanted} from ${table} ${where} order by ${distance}${b.topK > QUERY_PAGE ? ', key' : ''} limit $2 offset $3`, params)).rows
    })
    const nextToken = rows.length > size ? pageToken(start + size) : undefined
    return { vectors: rows.slice(0, size).map(vector), distanceMetric: metric, nextToken }
  }
}

interface Row {
  name: string
  embedding?: string
  distance?: number
  metadata?: Metadata
}
const columns = (b: Body) => `key as name${b.returnData ? ', embedding::text as embedding' : ''}${b.returnMetadata ? ', metadata' : ''}`
const vector = (r: Row) => ({ key: r.name, distance: r.distance, data: r.embedding && { float32: JSON.parse(r.embedding) }, metadata: r.metadata })

const pageToken = (start: number) => Buffer.from(`from:${start}`).toString('base64url')
function pageStart(token: string): number | undefined {
  const start = /^from:([1-9]\d{0,4})$/.exec(Buffer.from(token, 'base64url').toString())?.[1]
  return start ? Number(start) : undefined
}

/** pgvector's schema; it is installed when the first index needs it. */
async function installPgvector(q: Querier): Promise<string> {
  const find = async () => (await q(EXTENSION)).rows[0]
  let found = await find()
  if (!found) {
    if (!(await q(`select from pg_available_extensions where name = 'vector'`)).rows.length) throw unavailable('this PostgreSQL does not have it')
    await q(`create extension if not exists vector with schema extensions`)
    found = await find()
  }
  if (!newer(found.version, 7)) throw unavailable(`this database has ${found.version}`)
  return found.ext
}

function checkMetadata(key: string, metadata: Metadata, hidden: string[]): void {
  const refuse = (what: string) => invalid(`Invalid record for key '${key}': ${what}`)
  const bytes = (m: Metadata) => Buffer.byteLength(JSON.stringify(m))
  if (Object.keys(metadata).length > MAX_METADATA_KEYS) throw refuse(`Metadata must have at most ${MAX_METADATA_KEYS} keys`)
  if (bytes(metadata) > MAX_METADATA_BYTES) throw refuse(`Total metadata must have at most ${MAX_METADATA_BYTES} bytes`)
  if (bytes(Object.fromEntries(Object.entries(metadata).filter(([k]) => !hidden.includes(k)))) > MAX_FILTERABLE_BYTES) {
    throw refuse(`Filterable metadata must have at most ${MAX_FILTERABLE_BYTES} bytes`)
  }
}

function parse(req: Request, raw: Uint8Array, rule: Rule): Body {
  const type = req.headers.get('content-type')
  let body: unknown
  if (raw.length || type) {
    if (!/^application\/json\b/i.test(type ?? '')) {
      throw new ApiError(400, { statusCode: '415', code: 'InvalidMimeType', error: 'invalid_mime_type', message: 'Invalid Content-Type header' })
    }
    if (!raw.length) throw badRequest(400, "Body cannot be empty when content-type is set to 'application/json'")
    try {
      body = JSON.parse(new TextDecoder().decode(raw))
    } catch {
      throw badRequest(400, 'Body is not valid JSON')
    }
  }
  const fault = check(rule, body)
  if (fault) throw badRequest(400, `body${fault}`)
  return body as Body
}

/** What a refusal of PostgreSQL's means to the caller; undefined when it is our fault. */
function fromPostgres(e: unknown, name: string): ApiError | undefined {
  const pg = pgErrorOf(e)
  if (!pg) return undefined
  if (pg.code === '42P01') return missing(name) // the index was deleted meanwhile
  // wrong number of dimensions, a value out of range, a character PostgreSQL can't keep, a key too long to index
  if (/^22...$/.test(pg.code) || pg.code === '54000') return invalid(pg.message ?? '')
  return undefined
}
