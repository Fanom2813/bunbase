import { SignatureV4 } from '@smithy/signature-v4'
import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createHash, createHmac } from 'node:crypto'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { testEngine } from './helpers.js'

const engine = await testEngine()
// (your own PostgreSQL, BUNBASE_PG_DIR, may lack it)
const available = !engine || (await engine.query(`select 1 from pg_available_extensions where name = 'vector'`)).rows.length > 0
const HOST = 'http://localhost'
let backend: BunbaseBackend
const client = (key: string) =>
  createClient(HOST, key, { auth: { persistSession: false }, global: { fetch: (i, init) => backend.fetch(new Request(i, init)) } }).storage.vectors
let vectors: ReturnType<typeof client>

/** One call without the client, which hides the body of an answer. */
async function call(operation: string, body: unknown, headers: Record<string, string> = { authorization: `Bearer ${backend.serviceRoleKey}` }) {
  const res = await backend.fetch(
    new Request(`${HOST}/storage/v1/vector/${operation}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  )
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : text }
}

beforeAll(async () => {
  if (!available) return
  backend = await createBackend({ engine, vectorBuckets: { maxBuckets: 4, maxIndexes: 3, buckets: ['seeded'] }, log: () => {} })
  vectors = client(backend.serviceRoleKey)
}, 60_000)
afterAll(() => (available ? backend.close() : engine?.close()))

describe.skipIf(!available)('vector buckets', () => {
  it('makes, lists and deletes buckets, up to the limit', async () => {
    expect((await vectors.createBucket('b_1')).error).toBeNull()
    expect((await vectors.createBucket('bx1')).error).toBeNull()
    expect((await vectors.createBucket('b_1')).error).toMatchObject({ status: 409, message: 'vector bucket "b_1" already exists' })
    const got = await vectors.getBucket('b_1')
    expect(got.data?.vectorBucket.vectorBucketName).toBe('b_1')
    expect(Math.abs(got.data!.vectorBucket.creationTime! - Date.now() / 1000)).toBeLessThan(60)
    expect((await vectors.getBucket('nope')).error).toMatchObject({ status: 404, message: 'resource "nope" not found' })

    const names = async (o = {}) => {
      const { data } = await vectors.listBuckets(o)
      return [data!.vectorBuckets.map((b) => b.vectorBucketName), data!.nextToken]
    }
    expect(await names()).toEqual([['b_1', 'bx1', 'seeded'], undefined])
    expect(await names({ prefix: 'b_' })).toEqual([['b_1'], undefined]) // not a wildcard
    expect(await names({ maxResults: 2 })).toEqual([['b_1', 'bx1'], 'bx1'])
    expect(await names({ maxResults: 2, nextToken: 'bx1' })).toEqual([['seeded'], undefined])

    // all at once: only one fits
    const made = await Promise.all(['c1', 'c2', 'c3'].map((n) => call('CreateVectorBucket', { vectorBucketName: n })))
    expect(made.map((r) => r.status).sort()).toEqual([200, 400, 400])
    expect(made.find((r) => r.status === 400)!.body.code).toBe('S3VectorMaxBucketsExceeded')
    for (const n of ['bx1', 'c1', 'c2', 'c3']) expect((await vectors.deleteBucket(n)).error).toBeNull()
  })

  it('makes, lists and deletes indexes, with their vectors', async () => {
    const bucket = vectors.from('b_1')
    const make = (indexName: string, more = {}) => bucket.createIndex({ indexName, dataType: 'float32', dimension: 2, distanceMetric: 'euclidean', ...more })
    expect((await make('one', { metadataConfiguration: { nonFilterableMetadataKeys: ['note'] } })).error).toBeNull()
    expect((await make('one')).error).toMatchObject({ status: 409, message: 'vector index "one" already exists' })
    expect((await vectors.from('nope').createIndex({ indexName: 'one', dataType: 'float32', dimension: 2, distanceMetric: 'cosine' })).error).toMatchObject({ status: 404 })
    expect((await make('big', { dimension: 4096 })).error?.message).toContain('[1, 4000]')
    expect((await make('two', { dimension: 4000 })).error).toBeNull()
    expect((await make('three')).error).toBeNull()
    expect((await call('CreateIndex', { vectorBucketName: 'b_1', indexName: 'four', dataType: 'float32', dimension: 2, distanceMetric: 'cosine' })).body.code).toBe('S3VectorMaxIndexesExceeded')

    const { data } = await bucket.getIndex('one')
    expect(data?.index).toMatchObject({ indexName: 'one', vectorBucketName: 'b_1', dataType: 'float32', dimension: 2, distanceMetric: 'euclidean', metadataConfiguration: { nonFilterableMetadataKeys: ['note'] } })
    const listed = await bucket.listIndexes({ prefix: 't', maxResults: 1 })
    expect(listed.data).toMatchObject({ indexes: [{ indexName: 'three' }], nextToken: 'three' })
    expect((await vectors.deleteBucket('b_1')).error).toMatchObject({ status: 400, message: 'Vector Bucket "b_1" not empty' })

    const tables = async () => (await backend.db.query(`select count(*)::int as n from pg_tables where schemaname = 'storage_vectors'`)).rows[0].n
    expect(await tables()).toBe(3)
    for (const n of ['one', 'two', 'three']) expect((await bucket.deleteIndex(n)).error).toBeNull()
    expect((await bucket.deleteIndex('one')).error).toMatchObject({ status: 404 })
    expect(await tables()).toBe(0)
  })

  it('stores, reads, lists and deletes vectors', async () => {
    await vectors.from('b_1').createIndex({ indexName: 'data', dataType: 'float32', dimension: 2, distanceMetric: 'euclidean' })
    const index = vectors.from('b_1').index('data')
    const put = (key: string, x: number, metadata?: Record<string, never>) => ({ key, data: { float32: [x, 0.5] }, metadata })
    expect(await index.putVectors({ vectors: [put('a', 1), put('B', 2), put("c'\"\\é😀", 3)] })).toEqual({ data: {}, error: null })
    expect((await index.putVectors({ vectors: [{ key: 'a', data: { float32: [0.1, -0.2] }, metadata: { tags: ['x', 1, true] } }] })).error).toBeNull()

    const got = await index.getVectors({ keys: ['a', "c'\"\\é😀", 'gone'], returnData: true, returnMetadata: true })
    expect(got.data?.vectors.sort((x, y) => (x.key < y.key ? -1 : 1))).toEqual([
      { key: 'a', data: { float32: [0.1, -0.2] }, metadata: { tags: ['x', 1, true] } },
      { key: "c'\"\\é😀", data: { float32: [3, 0.5] }, metadata: {} },
    ])
    expect((await index.getVectors({ keys: ['a'] })).data?.vectors).toEqual([{ key: 'a' }])

    const first = await index.listVectors({ maxResults: 2 })
    expect(first.data).toEqual({ vectors: [{ key: 'B' }, { key: 'a' }], nextToken: 'a' })
    expect((await index.listVectors({ maxResults: 2, nextToken: 'a' })).data).toEqual({ vectors: [{ key: "c'\"\\é😀" }] })

    await index.putVectors({ vectors: Array.from({ length: 40 }, (_, i) => put(`k${i}`, i)) })
    const parts = await Promise.all([0, 1, 2].map((segmentIndex) => index.listVectors({ segmentCount: 3, segmentIndex })))
    const keys = parts.flatMap((p) => p.data!.vectors.map((v) => v.key))
    expect([keys.length, new Set(keys).size, parts.every((p) => p.data!.vectors.length > 0)]).toEqual([43, 43, true])

    expect(await index.deleteVectors({ keys: ['a', 'gone'] })).toEqual({ data: {}, error: null })
    expect((await index.getVectors({ keys: ['a'] })).data?.vectors).toEqual([])
    const missing = vectors.from('b_1').index('nothing')
    for (const r of [await missing.putVectors({ vectors: [put('a', 1)] }), await missing.getVectors({ keys: ['a'] }), await missing.listVectors(), await missing.deleteVectors({ keys: ['a'] }), await missing.queryVectors({ queryVector: { float32: [1, 2] }, topK: 1 })]) {
      expect(r.error).toMatchObject({ status: 404 })
    }
  })

  it('finds the nearest, by either distance', async () => {
    const index = vectors.from('b_1').index('data')
    await index.putVectors({ vectors: [{ key: 'origin', data: { float32: [100, 100] } }, { key: 'near', data: { float32: [103, 104] } }] })
    const far = await index.queryVectors({ queryVector: { float32: [100, 100] }, topK: 2, returnDistance: true })
    expect(far.data).toEqual({ vectors: [{ key: 'origin', distance: 0 }, { key: 'near', distance: 5 }], distanceMetric: 'euclidean' })

    await vectors.from('b_1').createIndex({ indexName: 'cos', dataType: 'float32', dimension: 2, distanceMetric: 'cosine' })
    const cos = vectors.from('b_1').index('cos')
    await cos.putVectors({ vectors: [{ key: 'same', data: { float32: [10, 0] } }, { key: 'across', data: { float32: [0, 1] } }] })
    const { data } = await cos.queryVectors({ queryVector: { float32: [1, 0] }, topK: 5, returnDistance: true })
    expect(data).toEqual({ vectors: [{ key: 'same', distance: 0 }, { key: 'across', distance: 1 }], distanceMetric: 'cosine' })
    expect((await cos.queryVectors({ queryVector: { float32: [1, 0] }, topK: 1 })).data?.vectors).toEqual([{ key: 'same' }])
  })

  it('filters by metadata, as Supabase words it', async () => {
    const bucket = vectors.from('b_1')
    await bucket.createIndex({ indexName: 'films', dataType: 'float32', dimension: 2, distanceMetric: 'cosine', metadataConfiguration: { nonFilterableMetadataKeys: ['note'] } })
    const films = bucket.index('films')
    const rows: Record<string, object> = {
      a: { genre: 'drama', year: 2020, ok: true, note: 'x'.repeat(3000) },
      b: { genre: ['drama', 'comedy'], year: 1999, "it's; --": 'q' },
      c: { genre: 'comedy', year: '2020', ok: false },
      d: { year: 2021.5 },
    }
    await films.putVectors({ vectors: Object.entries(rows).map(([key, metadata]) => ({ key, data: { float32: [1, 1] }, metadata: metadata as Record<string, never> })) })
    const find = async (filter: object) => {
      const { data, error } = await films.queryVectors({ queryVector: { float32: [1, 1] }, topK: 10, filter: filter as never })
      return error ? error.message : data!.vectors.map((v) => v.key).sort().join('')
    }
    const cases: [object, string][] = [
      [{ genre: 'drama' }, 'ab'],
      [{ genre: { $ne: 'drama' } }, 'c'],
      [{ genre: { $in: ['comedy', 5] } }, 'bc'],
      [{ genre: { $nin: ['comedy'] } }, 'a'],
      [{ year: { $in: [2020] } }, 'a'], // not the text "2020"
      [{ year: { $gt: 1999 } }, 'ad'],
      [{ year: { $gte: 1999, $lt: 2021 } }, 'ab'],
      [{ year: { $lte: 2021.5 } }, 'abd'],
      [{ ok: true }, 'a'],
      [{ ok: { $exists: false } }, 'bd'],
      [{ genre: { $exists: true }, ok: false }, 'c'],
      [{ $or: [{ ok: true }, { $and: [{ genre: 'comedy' }, { year: 1999 }] }] }, 'ab'],
      [{ "it's; --": 'q' }, 'b'],
      [{ genre: 'western' }, ''],
      [{}, 'Filter must contain at least one clause'],
      [{ note: 'x' }, 'Metadata key "note" is configured as non-filterable'],
      [{ $or: [{ ok: true }, { note: { $exists: true } }] }, 'Metadata key "note" is configured as non-filterable'],
      [{ year: { $gt: '1' } }, '$gt requires a number for "year"'],
      [{ year: { $in: [] } }, '$in requires a non-empty array for "year"'],
      [{ year: { $like: 1 } }, 'Unsupported field operator: $like'],
      [{ year: { constructor: 1 } }, 'Unsupported field operator: constructor'],
      [{ year: null }, 'Unsupported filter value type: null'],
      [{ $not: 1 }, 'Unexpected operator "$not" at field position'],
      [{ $and: [{ ok: true }], year: 1 }, 'Logical operator must be the only key, got: $and, year'],
    ]
    for (const [filter, found] of cases) expect([filter, await find(filter)]).toEqual([filter, found])
    const nest = (n: number): object => (n ? { [n % 2 ? '$and' : '$or']: [nest(n - 1)] } : { ok: true })
    expect(await find(nest(32))).toBe('a')
    expect(await find(nest(33))).toBe('filter exceeds maximum nesting depth of 32')
  })

  it('still finds enough when few vectors pass the filter', async () => {
    await vectors.from('b_1').deleteIndex('cos')
    await vectors.from('b_1').createIndex({ indexName: 'many', dataType: 'float32', dimension: 8, distanceMetric: 'cosine' })
    const index = vectors.from('b_1').index('many')
    const embedding = (i: number) => Array.from({ length: 8 }, (_, d) => Math.sin(i * (d + 1)) + 1.5)
    for (let n = 0; n < 6; n++) {
      const batch = Array.from({ length: 500 }, (_, i) => ({ key: `v${n * 500 + i}`, data: { float32: embedding(n * 500 + i) }, metadata: { rare: (n * 500 + i) % 100 === 0 } }))
      expect((await index.putVectors({ vectors: batch })).error).toBeNull()
    }
    await backend.db.query('analyze')
    const { data } = await index.queryVectors({ queryVector: { float32: embedding(7) }, topK: 20, filter: { rare: true } as never })
    expect(data!.vectors.length).toBe(20)
    expect((await index.queryVectors({ queryVector: { float32: embedding(7) }, topK: 100 })).data!.vectors.length).toBe(100)
    // the same where PostgreSQL does use the HNSW index
    const table = (await backend.db.query(`select id from storage.vector_indexes where name = 'many'`)).rows[0].id
    const plan = await backend.db.transaction(async (q) => {
      await q('set local enable_seqscan = off')
      await q('set local enable_bitmapscan = off')
      await q(`select set_config('hnsw.iterative_scan', 'strict_order', true)`)
      const sql = `select key from storage_vectors."vector_${table}" where metadata->'rare' = 'true'
        order by embedding::extensions.halfvec(8) operator(extensions.<=>) $1::text::extensions.halfvec limit 20`
      const vec = JSON.stringify(embedding(7))
      return [JSON.stringify((await q(`explain ${sql}`, [vec])).rows), (await q(sql, [vec])).rows.length]
    })
    expect(plan[0]).toContain('_embedding_idx')
    expect(plan[1]).toBe(20)
  }, 60_000)

  it('gives more than a hundred in pages, nearest first', async () => {
    const index = vectors.from('b_1').index('many')
    const seen: { key: string; distance?: number }[] = []
    let nextToken: string | undefined
    const sizes: number[] = []
    do {
      const { data, error } = await index.queryVectors({ queryVector: { float32: Array(8).fill(1) }, topK: 250, returnDistance: true, nextToken } as never)
      expect(error).toBeNull()
      seen.push(...data!.vectors)
      sizes.push(data!.vectors.length)
      nextToken = (data as { nextToken?: string }).nextToken
    } while (nextToken)
    expect(sizes).toEqual([100, 100, 50])
    expect(new Set(seen.map((v) => v.key)).size).toBe(250)
    expect(seen.every((v, i) => i === 0 || v.distance! >= seen[i - 1].distance!)).toBe(true)
  })

  it('refuses what is not right, and says why', async () => {
    const at = { vectorBucketName: 'b_1', indexName: 'data' }
    const vec = { key: 'k', data: { float32: [1, 2] } }
    const cases: [string, unknown, string][] = [
      ['CreateVectorBucket', {}, "body must have required property 'vectorBucketName'"],
      ['CreateVectorBucket', { vectorBucketName: 5 }, 'body/vectorBucketName must be string'],
      ['CreateVectorBucket', [], 'body must be object'],
      ['CreateVectorBucket', '{', 'Body is not valid JSON'],
      ['CreateIndex', { ...at, dataType: 'float64', dimension: 2, distanceMetric: 'cosine' }, 'body/dataType must be equal to one of the allowed values'],
      ['CreateIndex', { ...at, dataType: 'float32', dimension: '2', distanceMetric: 'cosine' }, 'body/dimension must be integer'],
      ['CreateIndex', { ...at, indexName: 'No', dataType: 'float32', dimension: 2, distanceMetric: 'cosine' }, 'body/indexName must NOT have fewer than 3 characters'],
      ['GetIndex', { ...at, indexName: 'Not_ok' }, 'body/indexName must match pattern "^[a-z0-9](?:[a-z0-9.-]{1,61})?[a-z0-9]$"'],
      ['PutVectors', { ...at, vectors: [] }, 'body/vectors must NOT have fewer than 1 items'],
      ['PutVectors', { ...at, vectors: Array(501).fill(vec) }, 'body/vectors must NOT have more than 500 items'],
      ['PutVectors', { ...at, vectors: [{ ...vec, metadata: { a: { b: 1 } } }] }, 'body/vectors/0/metadata/a must match a schema in anyOf'],
      ['PutVectors', { ...at, vectors: [vec, vec] }, 'Request must not contain duplicate keys'],
      ['PutVectors', { ...at, vectors: [{ ...vec, key: 'é'.repeat(1025) }] }, 'body/vectors/0/key must NOT have more than 1024 characters'],
      ['PutVectors', { ...at, vectors: [{ ...vec, data: { float32: [1, 2, 3] } }] }, 'expected 2 dimensions, not 3'],
      ['PutVectors', { ...at, vectors: [{ ...vec, metadata: { a: 'x'.repeat(2100) } }] }, "Invalid record for key 'k': Filterable metadata must have at most 2048 bytes"],
      ['ListVectors', { ...at, segmentCount: 2 }, 'segmentCount and segmentIndex must be provided together'],
      ['ListVectors', { ...at, segmentCount: 2, segmentIndex: 2 }, 'segmentIndex must be less than segmentCount'],
      ['QueryVectors', { ...at, queryVector: { float32: [1, 2] }, topK: 10_001 }, 'body/topK must be <= 10000'],
      ['QueryVectors', { ...at, queryVector: { float32: [1, 2] }, topK: 1.5 }, 'body/topK must be integer'],
      ['QueryVectors', { ...at, queryVector: { float32: [1, 2] }, topK: 1, x: 1 }, 'body must NOT have additional properties'],
      ['QueryVectors', { ...at, queryVector: { float32: [1, 2] }, topK: 1, nextToken: 'x' }, 'Invalid nextToken'],
      ['QueryVectors', { ...at, queryVector: { float32: [1] }, topK: 1 }, 'different halfvec dimensions 2 and 1'],
    ]
    for (const [operation, body, message] of cases) {
      const res = await call(operation, body)
      expect([operation, res.status, res.body.statusCode, res.body.message]).toEqual([operation, 400, '400', message])
    }
    // characters PostgreSQL can't keep, and numbers too large for it
    for (const v of [{ ...vec, key: 'a\0b' }, { ...vec, metadata: { a: '\0' } }, { ...vec, data: { float32: [1e30, 1] } }]) {
      expect((await call('PutVectors', { ...at, vectors: [v] })).status).toBe(400)
    }
    expect((await call('PutVectors', 'x'.repeat(21 * 1024 * 1024))).status).toBe(413)
    expect((await call('constructor', {})).status).toBe(404)
  })

  it('is for service_role only', async () => {
    expect((await client(backend.anonKey).listBuckets()).error).toMatchObject({ status: 403, message: 'Access denied: Invalid role' })
    expect((await call('ListVectorBuckets', {}, {})).status).toBe(403)
    expect((await call('ListVectorBuckets', {}, { authorization: `Bearer ${backend.serviceRoleKey}x` })).body).toMatchObject({ statusCode: '403', code: 'AccessDenied' })
    // the vectors themselves are out of reach of the Data API's roles
    const { rows } = await backend.db.query(`select has_schema_privilege('anon', 'storage_vectors', 'usage') as anon, has_schema_privilege('authenticated', 'storage_vectors', 'usage') as auth`)
    expect(rows[0]).toEqual({ anon: false, auth: false })
  })

  it("answers AWS's clients, which sign with the S3 keys", async () => {
    class Sha256 {
      private h
      constructor(secret?: string | ArrayBuffer | ArrayBufferView) {
        this.h = secret === undefined ? createHash('sha256') : createHmac('sha256', secret as Uint8Array)
      }
      update(data: Uint8Array) {
        this.h.update(data)
      }
      async digest() {
        return new Uint8Array(this.h.digest())
      }
      reset() {}
    }
    const signed = async (service: string, applyChecksum: boolean, change = (b: string) => b) => {
      const signer = new SignatureV4({ service, region: 'local', credentials: { accessKeyId: backend.s3!.accessKeyId, secretAccessKey: backend.s3!.secretAccessKey }, sha256: Sha256 as never, applyChecksum })
      const body = JSON.stringify({ prefix: 'seed' })
      const { headers } = await signer.sign({ method: 'POST', protocol: 'http:', hostname: 'localhost', path: '/storage/v1/vector/ListVectorBuckets', headers: { host: 'localhost', 'content-type': 'application/json' }, query: {}, body })
      return call('ListVectorBuckets', change(body), headers)
    }
    for (const checksum of [true, false]) {
      expect((await signed('s3vectors', checksum)).body.vectorBuckets).toMatchObject([{ vectorBucketName: 'seeded' }])
      expect((await signed('s3vectors', checksum, () => '{}')).status).toBeGreaterThanOrEqual(400) // not what was signed
    }
    expect((await signed('s3', true)).body.code).toBe('AuthorizationHeaderMalformed')
  })
})

it('can be turned off, and says so where there is no pgvector', async () => {
  const off = await createBackend({ vectorBuckets: false, log: () => {} })
  const ask = (b: BunbaseBackend) =>
    b.fetch(new Request(`${HOST}/storage/v1/vector/ListVectorBuckets`, { method: 'POST', headers: { authorization: `Bearer ${b.serviceRoleKey}`, 'content-type': 'application/json' }, body: '{}' }))
  expect((await ask(off)).status).toBe(404)
  await off.close()
  const { createPgmemEngine } = await import('../src/db/pgmem-engine.js')
  const small = await createBackend({ engine: await createPgmemEngine(), log: () => {} })
  const res = await ask(small)
  expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([409, 'FeatureNotEnabled'])
  await small.close()
}, 60_000)
