/**
 * The Data API: a PostgREST-compatible REST layer over /rest/v1/*. Routes
 * table CRUD and RPC calls, parses the query string, delegates SQL generation
 * to {@link QueryBuilder}, and renders PostgREST-shaped responses (Content-Range
 * counts, singular-object media type, Prefer handling).
 */
import { levenshtein } from '../fuzzy.js'
import { PostgrestHandler } from './postgrest/handler.js'
import { RolledBack, jsonText, parseIdentityArgs, quoteIdent, quoteLiteral, type Database, type FunctionInfo, type JsonResult, type SchemaInfo } from '../db/database.js'
import type { EngineResults } from '../db/engine.js'
import { isObject } from '../object.js'
import { openApiDoc } from './openapi.js'
import { ApiError, BUNBASE_VERSION, type RequestContext } from '../types.js'
import { pgArrayLiteral } from '../db/literals.js'
import { notOneRow, QueryBuilder, renderColumnExpr, rowsAsJson, sanitizeCast } from './build.js'
import { errorToResponse, jsonResponse } from './errors.js'
import { ParseError, parseQuery, type ParsedQuery } from './parse.js'

/** Parsed `Prefer` header directives that shape a request's behavior/response. */
interface Prefer {
  /** `return=` - whether a mutation echoes the rows, nothing, or only headers */
  return?: 'representation' | 'minimal' | 'headers-only'
  /** `count=` - include a total row count (only `exact` is computed here) */
  count?: 'exact' | 'planned' | 'estimated'
  handling?: 'strict' | 'lenient'
  /** `max-affected=N` (honoured with handling=strict): a write that touches more rows than this is rolled back */
  maxAffected?: number
  /** `resolution=` - upsert conflict behavior on insert */
  resolution?: 'merge-duplicates' | 'ignore-duplicates'
  /** `missing=` - treat columns absent from an insert body as their default or as null */
  missing?: 'default' | 'null'
  /** `tx=rollback`: run the request, answer with its result, keep none of its changes */
  tx?: 'commit' | 'rollback'
}

/** Parse a comma-separated `Prefer` header; unknown tokens are ignored. */
function parsePrefer(header: string | null): Prefer {
  const prefer: Prefer = {}
  if (!header) return prefer
  for (const token of header.split(',')) {
    const [k, v] = token.trim().split('=')
    if (k === 'return') prefer.return = v as Prefer['return']
    else if (k === 'count') prefer.count = v as Prefer['count']
    else if (k === 'resolution') prefer.resolution = v as Prefer['resolution']
    else if (k === 'missing') prefer.missing = v as Prefer['missing']
    else if (k === 'tx' && (v === 'commit' || v === 'rollback')) prefer.tx = v
    else if (k === 'handling') prefer.handling = v as Prefer['handling']
    else if (k === 'max-affected' && /^\d+$/.test(v ?? '')) prefer.maxAffected = Number(v)
  }
  return prefer
}

/** The `Preference-Applied` value: the recognised Prefer tokens (PostgREST lists those it acted on). */
function appliedPreferences(header: string | null, status: number): string | null {
  if (!header || status >= 400) return null
  const out: string[] = []
  for (const token of header.split(',')) {
    const t = token.trim()
    const [k, v] = t.split('=')
    if ((k === 'return' && ['minimal', 'representation', 'headers-only'].includes(v)) || (k === 'count' && ['exact', 'planned', 'estimated'].includes(v)) || (k === 'resolution' && ['merge-duplicates', 'ignore-duplicates'].includes(v)) || (k === 'missing' && ['default', 'null'].includes(v)) || (k === 'handling' && ['strict', 'lenient'].includes(v)) || (k === 'tx' && ['commit', 'rollback'].includes(v)) || (k === 'timezone' && v)) out.push(t)
  }
  return out.length ? out.join(', ') : null
}

/** Accept/Content-Type that requests (or returns) a single object instead of an array. */
const OBJECT_MEDIA = 'application/vnd.pgrst.object+json'
const CSV_MEDIA = 'text/csv'
const PLAN_MEDIA = 'application/vnd.pgrst.plan'
const GEOJSON_MEDIA = 'application/geo+json'

/** Parse an `.explain()` Accept header into an EXPLAIN format + option list. */
function parseExplain(accept: string): { format: 'JSON' | 'TEXT'; options: string[] } {
  const format = accept.includes(`${PLAN_MEDIA}+json`) ? 'JSON' : 'TEXT'
  const allowed = new Set(['analyze', 'verbose', 'settings', 'buffers', 'wal'])
  const m = accept.match(/options=([^;]+)/)
  const options = m
    ? m[1].split('|').map((s) => s.trim().toLowerCase()).filter((o) => allowed.has(o))
    : []
  return { format, options }
}


/** A JSON value as Postgres prints a jsonb: a space after `:` and `,`, object keys by length then bytes. */
function jsonbText(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(jsonbText).join(', ')}]`
  const keys = Object.keys(v as object).sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))
  return `{${keys.map((k) => `${JSON.stringify(k)}: ${jsonbText((v as Record<string, unknown>)[k])}`).join(', ')}}`
}

/** `Accept: …;nulls=stripped`: drop every null-valued key from the JSON answer. */
async function stripNulls(res: Response): Promise<Response> {
  if (!res.ok || !(res.headers.get('content-type') ?? '').includes('json')) return res
  const strip = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(strip)
      : v !== null && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, strip(x)]))
        : v
  const body = await res.text()
  return new Response(body === '' ? null : JSON.stringify(strip(JSON.parse(body))), { status: res.status, headers: res.headers })
}

/** Serialize an array of row objects to CSV (RFC 4180), matching `.csv()`. */
function rowsToCsv(rows: unknown[]): string {
  const objs = rows as Record<string, unknown>[]
  // header = union of keys in first-appearance order
  const cols: string[] = []
  const seen = new Set<string>()
  for (const row of objs) {
    for (const k of Object.keys(row ?? {})) {
      if (!seen.has(k)) {
        seen.add(k)
        cols.push(k)
      }
    }
  }
  const cell = (v: unknown): string => {
    if (v === null || v === undefined) return ''
    const s = typeof v === 'object' ? jsonbText(v) : String(v)
    // PostgREST builds each line as a Postgres record, so a field is quoted the way record output quotes it
    return s === '' || /[\s",\\()]/.test(s) ? `"${s.replace(/["\\]/g, (c) => c + c)}"` : s
  }
  const lines = [cols.join(',')]
  for (const row of objs) lines.push(cols.map((c) => cell((row ?? {})[c])).join(','))
  return lines.join('\n')
}

/** PGRST116: the singular-object media type was requested but `count` rows came back. */
function notSingular(count: number): ApiError {
  return new ApiError(406, {
    code: 'PGRST116',
    message: 'Cannot coerce the result to a single JSON object',
    details: `The result contains ${count} rows`,
    hint: null,
  })
}

/** A read as SQL, ready to run again for the same address. */
interface BuiltRead {
  sql: string
  countSql?: string
  offset: number
}
const MAX_BUILT_READS = 500
const MAX_BUILT_READ_KEY = 1000

/** Dispatches /rest/v1/* requests to table or RPC handling and builds responses. */
export class RestHandler {
  /** Schemas reachable through the Data API for non-privileged roles (PostgREST db-schemas). */
  private exposedSchemas: string[]
  /** Max rows a read returns (PostgREST db-max-rows). Undefined = unlimited. */
  private maxRows?: number
  /** SQL built lately. Belongs to the table layout it was built from, so a schema change drops it. */
  private builtReads = new WeakMap<SchemaInfo, Map<string, BuiltRead>>()

  constructor(
    private db: Database,
    opts?: { exposedSchemas?: string[]; maxRows?: number; allowTxOverride?: boolean }
  ) {
    this.exposedSchemas = opts?.exposedSchemas ?? ['public']
    this.maxRows = opts?.maxRows
    this.allowTxOverride = opts?.allowTxOverride === true
    if (!db.engine.minimalBootstrap && db.engine.script) {
      this.postgrest = new PostgrestHandler(db, { schemas: this.exposedSchemas, maxRows: this.maxRows, allowTxOverride: this.allowTxOverride })
    }
  }

  /** The exposed schemas and row cap, changed while serving (config.toml was edited): no restart needed, as on Supabase. */
  setApi(o: { schemas?: string[]; maxRows?: number }): void {
    this.exposedSchemas = o.schemas?.length ? o.schemas : ['public']
    this.maxRows = o.maxRows
    this.postgrest?.setApi({ schemas: this.exposedSchemas, maxRows: o.maxRows })
  }

  /** Serves everything where the engine is a real Postgres; the rest of this class is for the subset engine (pg-mem). */
  readonly postgrest?: PostgrestHandler

  /** `Prefer: tx=rollback` is only honoured when the operator allows it. */
  private allowTxOverride: boolean

  private prefer(req: Request): Prefer {
    const prefer = parsePrefer(req.headers.get('prefer'))
    if (!this.allowTxOverride) prefer.tx = undefined
    return prefer
  }

  /** Entry point: resolve the profile schema, enforce schema exposure, route to table/rpc. */
  async handle(req: Request, ctx: RequestContext, url: URL): Promise<Response> {
    const rest = url.pathname.replace(/^\/rest\/v1\/?/, '')
    if (this.postgrest) return this.postgrest.handle(req, ctx, url, rest)
    try {
      if (rest === '') {
        const root = url.searchParams.get('schema') ?? req.headers.get('accept-profile') ?? 'public'
        if (!this.exposedSchemas.includes(root) && ctx.role !== 'service_role')
          return jsonResponse(406, { code: 'PGRST106', message: `Invalid schema: ${root}`, details: null, hint: `Only the following schemas are exposed: ${this.exposedSchemas.join(', ')}` })
        // only what the caller's role may touch, as PostgREST's own catalog query does (it runs under that role)
        const visible = new Map<string, Set<string>>()
        const got = await this.db.withContext(ctx, (query) =>
          query(
            `select c.relname t, a.attname c from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid
             where n.nspname = $1 and c.relkind in ('r','v','m','p','f') and a.attnum > 0 and not a.attisdropped
               and (has_any_column_privilege(c.oid, 'select,insert,update') or has_table_privilege(c.oid, 'delete'))
               and has_column_privilege(c.oid, a.attnum, 'select,insert,update')`,
            [root]
          )
        )
        for (const r of got.rows as { t: string; c: string }[]) (visible.get(r.t) ?? visible.set(r.t, new Set()).get(r.t)!).add(r.c)
        const doc = openApiDoc(await this.db.getSchemaInfo(root), root, url.host, BUNBASE_VERSION, visible, ctx.role === 'service_role')
        return new Response(req.method === 'HEAD' ? null : JSON.stringify(doc), { headers: { 'content-type': 'application/openapi+json; charset=utf-8' } })
      }

      const method = req.method.toUpperCase()
      const schema =
        (method === 'GET' || method === 'HEAD'
          ? req.headers.get('accept-profile')
          : req.headers.get('content-profile')) ?? 'public'

      // PostgREST-style schema exposure: anon/authenticated can only profile
      // into the configured schemas. The service_role key may reach any schema
      // (grants still apply) - that's what powers cross-schema browsing in the
      // studio, mirroring Supabase's privileged pg-meta connection.
      if (!this.exposedSchemas.includes(schema) && ctx.role !== 'service_role') {
        // Match PostgREST's wording exactly: it names the rejected schema in the
        // message and lists the allowed ones in the hint. Clients that match on
        // the text rather than the code see the same strings as hosted Supabase.
        return jsonResponse(406, {
          code: 'PGRST106',
          message: `Invalid schema: ${schema}`,
          details: null,
          hint: `Only the following schemas are exposed: ${this.exposedSchemas.join(', ')}`,
        })
      }

      const res = rest.startsWith('rpc/')
        ? await this.handleRpc(req, ctx, url, schema, decodeURIComponent(rest.slice(4)))
        : await this.handleTable(req, ctx, url, schema, decodeURIComponent(rest))
      // PostgREST tells a client which schema answered (when it serves several) and which Prefer tokens it honoured
      if (this.exposedSchemas.length > 1 && !res.headers.has('content-profile')) res.headers.set('content-profile', schema)
      const applied = appliedPreferences(req.headers.get('prefer'), res.status)
      if (applied) res.headers.set('preference-applied', applied)
      return (req.headers.get('accept') ?? '').includes('nulls=stripped') ? await stripNulls(res) : res
    } catch (e) {
      return errorToResponse(e)
    }
  }

  // ── tables ────────────────────────────────────────────────────────────

  private async handleTable(
    req: Request,
    ctx: RequestContext,
    url: URL,
    schema: string,
    table: string
  ): Promise<Response> {
    const method = req.method.toUpperCase()
    const prefer = this.prefer(req)
    const accept = req.headers.get('accept') ?? ''
    const wantsObject = accept.includes(OBJECT_MEDIA)
    const wantsCsv = accept.includes(CSV_MEDIA)
    let info = await this.db.getSchemaInfo(schema)
    if (!info.tables.has(table)) {
      // a table we have not heard of may be one another process just created (the CLI's migrate): look once
      await this.db.invalidateIfSchemaChanged()
      info = await this.db.getSchemaInfo(schema)
    }
    if ((method === 'GET' || method === 'HEAD') && accept.includes(GEOJSON_MEDIA)) {
      // a FeatureCollection: PostGIS turns each row into a Feature, taking the geometry column as the geometry
      const built = new QueryBuilder(schema, info, this.parse(url, 'GET')).buildSelect(table, { count: prefer.count !== undefined })
      const sql = `select json_build_object('type', 'FeatureCollection', 'features', coalesce(json_agg(ST_AsGeoJSON(_g)::json), '[]'::json)) as body, count(*)::int as n from (${built.rows}) _g`
      const got = await this.db.readJson(ctx, sql, built.countSql)
      return new Response(method === 'HEAD' ? null : (got.body as BodyInit), {
        headers: { 'content-type': `${GEOJSON_MEDIA}; charset=utf-8`, 'content-range': `${got.n > 0 ? `0-${got.n - 1}` : '*'}/${got.total ?? '*'}` },
      })
    }
    if ((method === 'GET' || method === 'HEAD') && !accept.includes(PLAN_MEDIA)) {
      const read = this.buildRead(schema, info, table, url, prefer.count !== undefined)
      const got = await this.db.readJson(ctx, read.sql, read.countSql)
      // a planned count is an estimate that the rows sent don't add up to: PostgREST calls that a partial answer
      const partial = prefer.count === 'planned' && method === 'HEAD' && got.total !== null && got.total > 0
      return this.dataResponse(got, {
        status: partial ? 206 : 200,
        offset: read.offset,
        wantsObject,
        wantsCsv,
        head: method === 'HEAD',
      })
    }
    const q = this.parse(url, method)
    const builder = new QueryBuilder(schema, info, q, {
      aliasMutations: !this.db.engine.minimalBootstrap,
      captureMutationRows: this.db.jsCdc,
    })

    switch (method) {
      case 'GET':
      case 'HEAD': {
        const explain = parseExplain(accept)
        const plan = builder.buildSelect(table, { count: false })
        const explainOpts = [
          ...explain.options.map((o) => o.toUpperCase()),
          `FORMAT ${explain.format}`,
        ].join(', ')
        const res = await this.db.withContext(ctx, async (query) => {
          // the plan shows the settings the request ran under: PostgREST's are the schema, then the extra search path
          await query(`select set_config('search_path', $1, true)`, [[schema, 'public', 'extensions'].map(quoteIdent).join(', ')])
          return query(`explain (${explainOpts}) ${plan.sql}`, plan.params)
        })
        const cell = (res.rows[0] as Record<string, unknown>)['QUERY PLAN']
        if (explain.format === 'JSON') {
          const body = typeof cell === 'string' ? cell : JSON.stringify(cell)
          return new Response(body, {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          })
        }
        const text = res.rows.map((r) => (r as Record<string, unknown>)['QUERY PLAN']).join('\n')
        return new Response(text, {
          status: 200,
          headers: { 'content-type': `${PLAN_MEDIA}+text; charset=utf-8` },
        })
      }

      case 'POST': {
        const body = await readJsonBody(req)
        const rows = Array.isArray(body) ? body : [body]
        const returning = prefer.return === 'representation' || wantsObject
        // engines without a CDC trigger (pg-mem) need the affected rows to
        // synthesize change events, so fetch them even when the client didn't
        // ask for a representation.
        const cdc = this.db.jsCdc ? { schema, table, type: 'INSERT' as const } : null
        const queryReturning = returning || !!cdc
        const built = builder.buildInsert(table, rows as Record<string, unknown>[], {
          upsert: prefer.resolution,
          missingDefault: prefer.missing === 'default',
          returning: queryReturning,
          single: wantsObject,
        })
        return this.runMutation(ctx, built, { status: 201, returning, queryReturning, wantsObject, wantsCsv, prefer, cdc })
      }

      case 'PATCH': {
        const body = await readJsonBody(req)
        if (Array.isArray(body)) {
          throw new ApiError(400, {
            code: 'PGRST102',
            message: 'JSON object expected for UPDATE',
            details: null,
            hint: null,
          })
        }
        const returning = prefer.return === 'representation' || wantsObject
        const cdc = this.db.jsCdc ? { schema, table, type: 'UPDATE' as const } : null
        const queryReturning = returning || !!cdc
        const built = builder.buildUpdate(table, body as Record<string, unknown>, { returning: queryReturning, single: wantsObject })
        return this.runMutation(ctx, built, { status: 200, returning, queryReturning, wantsObject, wantsCsv, prefer, cdc })
      }

      case 'DELETE': {
        const returning = prefer.return === 'representation' || wantsObject
        const cdc = this.db.jsCdc ? { schema, table, type: 'DELETE' as const } : null
        const queryReturning = returning || !!cdc
        const built = builder.buildDelete(table, { returning: queryReturning, single: wantsObject })
        return this.runMutation(ctx, built, { status: 200, returning, queryReturning, wantsObject, wantsCsv, prefer, cdc })
      }

      default:
        return jsonResponse(405, { code: 'PGRST105', message: `Method ${method} not allowed`, details: null, hint: null })
    }
  }

  private parse(url: URL, method: string): ParsedQuery {
    const q = parseQuery(url.searchParams)
    // db-max-rows: cap the base read limit so a client can't pull more than the
    // configured maximum (PostgREST's api.max_rows). count still reflects the total.
    if (this.maxRows !== undefined && (method === 'GET' || method === 'HEAD')) {
      q.limits.set('', Math.min(q.limits.get('') ?? Infinity, this.maxRows))
    }
    return q
  }

  /** The SQL for a read, from the last time this address was asked for if possible. */
  private buildRead(schema: string, info: SchemaInfo, table: string, url: URL, count: boolean): BuiltRead {
    let built = this.builtReads.get(info)
    if (!built) this.builtReads.set(info, (built = new Map()))
    const key = `${count ? '#' : ''}${url.pathname}${url.search}` // the raw path: a decoded name may hold a `?`
    let read = built.get(key)
    if (read) return read
    const q = this.parse(url, 'GET')
    const { sql, countSql } = new QueryBuilder(schema, info, q).buildSelect(table, { count })
    read = { sql, countSql, offset: q.offsets.get('') ?? 0 }
    if (key.length <= MAX_BUILT_READ_KEY) {
      if (built.size >= MAX_BUILT_READS) built.delete(built.keys().next().value!)
      built.set(key, read)
    }
    return read
  }

  private async runMutation(
    ctx: RequestContext,
    built: { sql: string; params: unknown[] },
    opts: {
      status: number
      returning: boolean
      queryReturning: boolean
      wantsObject: boolean
      wantsCsv: boolean
      prefer: Prefer
      cdc: { schema: string; table: string; type: 'INSERT' | 'UPDATE' | 'DELETE' } | null
    }
  ): Promise<Response> {
    const limit = opts.prefer.handling === 'strict' ? opts.prefer.maxAffected : undefined
    const tooMany = (n: number) =>
      limit !== undefined && n > limit
        ? new ApiError(400, { code: 'PGRST124', message: 'Query result exceeds max-affected preference constraint', details: `The query affects ${n} rows`, hint: null })
        : null
    const read = (res: EngineResults) => {
      if (!opts.queryReturning) {
        const n = res.affectedRows ?? 0
        const over = tooMany(n)
        if (over) throw over
        return { data: null, affected: n, changes: undefined }
      }
      const row = res.rows[0] as { body: unknown; n: number; changes?: Record<string, unknown>[]; inserted?: number }
      if (row.inserted === 0 && row.n > 0) status = 200 // an upsert that only updated
      const over = tooMany(row.n)
      if (over) throw over
      // PostgREST rolls back a singular mutation whose representation isn't exactly one
      // row. Postgres does that itself (see ONE_ROW); pg-mem needs the throw.
      if (opts.wantsObject && row.n !== 1) throw notSingular(row.n)
      const total = opts.prefer.count !== undefined ? row.n : null
      return { data: { body: jsonText(row.body), n: row.n, total }, affected: row.n, changes: row.changes }
    }
    const rollback = opts.prefer.tx === 'rollback'
    let status = opts.status
    const { data, affected, changes } = await (rollback
      ? this.db
          .withContext(ctx, async (query) => {
            throw new RolledBack(read(await query(built.sql, built.params)))
          })
          .catch((e) => {
            if (e instanceof RolledBack) return e.value as ReturnType<typeof read>
            throw e
          })
      : opts.cdc || limit !== undefined // a transaction, so that too many rows can be rolled back
        ? this.db.withContext(ctx, async (query) => read(await query(built.sql, built.params)))
        : this.db.queryAs(ctx, built.sql, built.params).then(read)
    ).catch((e) => {
      const n = opts.wantsObject ? notOneRow(e) : null
      throw n === null ? e : notSingular(n)
    })

    // synthesize CDC events for trigger-less engines (pg-mem)
    if (opts.cdc && changes && !rollback) {
      this.db.emitCdc(opts.cdc, changes)
    }

    if (!opts.returning) {
      return new Response(null, {
        status: opts.status === 201 ? 201 : 204,
        headers: opts.prefer.count !== undefined ? { 'content-range': `*/${affected}` } : {},
      })
    }
    return this.dataResponse(data!, {
      status,
      offset: 0,
      wantsObject: opts.wantsObject,
      wantsCsv: opts.wantsCsv,
      head: false,
    })
  }

  private dataResponse(
    { body, n, total }: JsonResult,
    opts: { status: number; offset: number; wantsObject: boolean; wantsCsv?: boolean; head: boolean }
  ): Response {
    if (opts.wantsObject && !opts.wantsCsv && n !== 1) throw notSingular(n)
    const type = opts.wantsCsv ? CSV_MEDIA : opts.wantsObject ? OBJECT_MEDIA : 'application/json'
    const headers = {
      'content-range': `${n > 0 ? `${opts.offset}-${opts.offset + n - 1}` : '*'}/${total ?? '*'}`,
      'content-type': `${type}; charset=utf-8`,
    }
    let out = opts.head ? null : body
    if (out !== null && opts.wantsCsv) {
      out = rowsToCsv(JSON.parse(typeof out === 'string' ? out : new TextDecoder().decode(out)))
    } else if (out !== null && opts.wantsObject) {
      out = out.slice(1, -1) // the one element of the array
    }
    return new Response(out as BodyInit | null, { status: opts.status, headers })
  }

  // ── rpc ───────────────────────────────────────────────────────────────

  private async handleRpc(
    req: Request,
    ctx: RequestContext,
    url: URL,
    schema: string,
    fnName: string
  ): Promise<Response> {
    const method = req.method.toUpperCase()
    if (!['GET', 'POST', 'HEAD'].includes(method)) {
      return jsonResponse(405, { code: 'PGRST105', message: `Method ${method} not allowed`, details: null, hint: null })
    }
    const prefer = this.prefer(req)
    const rpcAccept = req.headers.get('accept') ?? ''
    const wantsObject = rpcAccept.includes(OBJECT_MEDIA)
    const wantsCsv = rpcAccept.includes(CSV_MEDIA)

    const fns = await this.db.getFunctions(schema, fnName)

    // collect args: POST body, or query params matching arg names on GET/HEAD
    let args: Record<string, unknown> = {}
    let searchParams = url.searchParams
    if (method === 'POST') {
      const raw = await req.text()
      if (raw.trim() !== '') {
        try {
          const parsed = JSON.parse(raw)
          if (isObject(parsed)) {
            args = parsed
          } else {
            throw new ApiError(400, { code: 'PGRST102', message: 'RPC arguments must be a JSON object', details: null, hint: null })
          }
        } catch (e) {
          if (e instanceof ApiError) throw e
          throw new ApiError(400, { code: 'PGRST102', message: 'Empty or invalid json', details: null, hint: null })
        }
      }
    } else {
      searchParams = new URLSearchParams(searchParams)
      const allArgNames = new Set(fns.flatMap((f) => f.args.map((a) => a.name)))
      for (const [k, v] of url.searchParams.entries()) {
        if (allArgNames.has(k)) {
          args[k] = v
          searchParams.delete(k)
        }
      }
    }

    const keys = Object.keys(args)
    const picked = resolveOverload(schema, fns, keys)
    if (!picked) throw await this.functionNotFound(schema, fnName, fns, keys)
    const { fn, whole } = picked
    const call = renderCall(schema, fn, args, whole)
    const q = parseQuery(searchParams)

    return this.runRpc(ctx, fn, call, q, prefer, wantsObject, wantsCsv, schema, method)
  }

  /** PGRST202, with PostgREST's hint: the same-named overload's parameters, else a similarly named function. */
  private async functionNotFound(schema: string, name: string, fns: FunctionInfo[], keys: string[]): Promise<ApiError> {
    const list = [...keys].sort().join(', ')
    let hint: string | null = null
    const same = fns.find(exposed)
    if (same) hint = `Perhaps you meant to call the function ${schema}.${name}(${same.args.map((a) => a.name).join(', ')})`
    else {
      const res = await this.db.engine.query<{ name: string; args: string }>(
        `select distinct p.proname as name, pg_get_function_identity_arguments(p.oid) as args
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = $1`,
        [schema]
      ).catch(() => ({ rows: [] as { name: string; args: string }[] }))
      const near = res.rows
        .filter((r) => r.name !== name && exposed({ args: parseIdentityArgs(r.args) } as FunctionInfo))
        .map((r) => ({ name: r.name, d: levenshtein(name, r.name) }))
        .filter((r) => r.d <= Math.max(2, Math.floor(name.length / 3)))
        .sort((x, y) => x.d - y.d || x.name.localeCompare(y.name))[0]
      if (near) hint = `Perhaps you meant to call the function ${schema}.${near.name}`
    }
    return new ApiError(404, {
      code: 'PGRST202',
      message: `Could not find the function ${schema}.${name}${keys.length === 0 ? ' without parameters' : `(${list})`} in the schema cache`,
      details: `Searched for the function ${schema}.${name} ${keys.length === 0 ? 'without parameters' : `with parameter ${list}`} or with a single unnamed json/jsonb parameter, but no matches were found in the schema cache.`,
      hint,
    })
  }

  private async runRpc(
    ctx: RequestContext,
    fn: FunctionInfo,
    call: string,
    q: ReturnType<typeof parseQuery>,
    prefer: ReturnType<typeof parsePrefer>,
    wantsObject: boolean,
    wantsCsv: boolean,
    schema: string,
    method: string
  ): Promise<Response> {
    // A VOLATILE function may have run DDL (create/alter/drop): the schema and
    // function caches go if it did, or REST would keep serving the old shape. Only
    // if it did: functions are volatile by default (see invalidateIfSchemaChanged).
    const mayRunDdl = fn.volatility === 'v'

    // void
    if (fn.returnType === 'void' && !fn.returnsSet) {
      await this.db.readJson(ctx, `select null::json as body, 0 as n from ${call} _v`, undefined, mayRunDdl, prefer.tx === 'rollback')
      return new Response(null, { status: 204 })
    }

    // base/domain/enum type, one value or a set of them
    if (['b', 'd', 'e'].includes(fn.returnTypType)) {
      const sql = fn.returnsSet
        ? `select coalesce(json_agg(_v), '[]'::json) as body, count(*)::int as n from ${call} as _t(_v)`
        : `select to_json(${call}) as body, 1 as n`
      const { body, n } = await this.db.readJson(ctx, sql, undefined, mayRunDdl, prefer.tx === 'rollback')
      const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' }
      // Prefer: count=... on a function that returns values: the count is how many came back
      if (prefer.count !== undefined) headers['content-range'] = `${n > 0 ? `0-${n - 1}` : '*'}/${n}`
      return new Response((body ?? 'null') as BodyInit, { headers })
    }

    // table/composite results: apply select/filters/order/pagination
    const alias = '_f'
    // `Prefer: handling=strict, max-affected=N`: a call that returns more rows than that is rolled back
    const limit: [number, (n: number) => Error] | undefined =
      prefer.handling === 'strict' && prefer.maxAffected !== undefined
        ? [
            prefer.maxAffected,
            (n) => new ApiError(400, { code: 'PGRST124', message: 'Query result exceeds max-affected preference constraint', details: `The query affects ${n} rows`, hint: null }),
          ]
        : undefined
    const run = (sql: string, countSql?: string) => this.db.readJson(ctx, sql, countSql, mayRunDdl, prefer.tx === 'rollback', limit)
    // a function that returns one row answers with an object, or with null when it returned nothing
    const respond = (got: JsonResult) =>
      !fn.returnsSet && !wantsObject && got.n === 0
        ? new Response('null', { headers: { 'content-type': 'application/json; charset=utf-8' } })
        : this.dataResponse(got, {
            status: 200,
            offset: q.offsets.get('') ?? 0,
            wantsObject: wantsObject || !fn.returnsSet,
            wantsCsv,
            head: method === 'HEAD',
          })
    const info = await this.db.getSchemaInfo(schema)
    // embeds and aggregates need the full select builder, reading the call's rows as the table they are rows of
    if (q.select.some((i) => i.kind === 'embed' || i.aggregate)) {
      // RETURNS TABLE(…) has no table to read from: stand a bare one in for it
      const base = info.tables.has(fn.returnType) ? fn.returnType : '_rpc'
      const known = base === '_rpc' ? { ...info, tables: new Map(info.tables).set('_rpc', { schema, name: '_rpc', columns: [], primaryKey: [], uniqueKeys: [] }) } : info
      const built = new QueryBuilder(schema, known, q, { aliasMutations: !this.db.engine.minimalBootstrap }).buildSelect(base, {
        count: prefer.count !== undefined,
        from: call,
      })
      return respond(await run(built.sql, built.countSql))
    }
    const exprs: string[] = []
    for (const item of q.select) {
      if (item.kind === 'embed') {
        throw new ParseError('embedded resources are not supported on RPC results')
      }
      if (item.name === '*') {
        exprs.push(`${quoteIdent(alias)}.*`)
      } else {
        const out = item.alias ?? item.name.split(/->>|->/).pop()!.trim()
        const cast = item.cast ? `::${sanitizeCast(item.cast)}` : ''
        exprs.push(`${renderColumnExpr(alias, item.name)}${cast} as ${quoteIdent(out)}`)
      }
    }

    const builder = new QueryBuilder(schema, info, q, { aliasMutations: !this.db.engine.minimalBootstrap })
    const conds = q.conditions.map((c) => builder.renderCond(c, alias))
    const where = conds.length > 0 ? ` where ${conds.join(' and ')}` : ''
    const order = builder.renderOrder([], alias)
    const limitOffset = builder.renderLimitOffset('')

    const core = `select ${exprs.join(', ')} from ${call} as ${quoteIdent(alias)}${where}${order}${limitOffset}`
    const countSql =
      prefer.count !== undefined
        ? `select count(*)::int as count from ${call} as ${quoteIdent(alias)}${where}`
        : undefined

    return respond(await run(rowsAsJson(core), countSql))
  }
}

/** PostgREST only exposes a function whose arguments are all named, or whose one unnamed argument is json/jsonb/text/bytea. */
const UNNAMED_OK = new Set(['json', 'jsonb', 'text', 'bytea'])
const exposed = (f: FunctionInfo) => f.args.every((a) => a.name !== '') || (f.args.length === 1 && UNNAMED_OK.has(f.args[0].type))
const signature = (schema: string, f: FunctionInfo) => `${schema}.${f.name}(${f.args.map((a) => `${a.name} => ${a.type}`).join(', ')})`

/**
 * PostgREST's overload resolution: the overloads whose parameter names cover the body's keys (and whose other
 * parameters all have defaults). One is called; several are ambiguous (PGRST203); none is not found (PGRST202).
 * `whole` marks a call that hands the whole body to a single unnamed json/jsonb parameter.
 */
function resolveOverload(schema: string, fns: FunctionInfo[], keys: string[]): { fn: FunctionInfo; whole: boolean } | undefined {
  const given = new Set(keys)
  const match = (f: FunctionInfo) => {
    const names = new Set(f.args.map((a) => a.name))
    return keys.every((k) => names.has(k)) && f.args.slice(0, f.args.length - f.defaults).every((a) => given.has(a.name))
  }
  const found = fns.filter((f) => exposed(f) && match(f))
  if (found.length === 0 && keys.length > 0 && !given.has('')) {
    const whole = fns.filter((f) => f.args.length === 1 && f.args[0].name === '' && (f.args[0].type === 'json' || f.args[0].type === 'jsonb'))
    if (whole.length === 1) return { fn: whole[0], whole: true }
  }
  if (found.length > 1) {
    const list = found.sort((x, y) => x.args.length - y.args.length || signature(schema, x).localeCompare(signature(schema, y)))
    throw new ApiError(300, {
      code: 'PGRST203',
      message: `Could not choose the best candidate function between: ${list.map((f) => signature(schema, f)).join(', ')}`,
      details: null,
      hint: 'Try renaming the parameters or the function itself in the database so function overloading can be resolved',
    })
  }
  return found[0] ? { fn: found[0], whole: false } : undefined
}

function renderCall(schema: string, fn: FunctionInfo, args: Record<string, unknown>, whole: boolean): string {
  const parts = fn.args.flatMap((arg) => {
    const value = whole ? args : args[arg.name]
    if (!whole && !(arg.name in args)) return [] // left to its default
    return [arg.name === '' ? renderArgLiteral(arg.type, value) : `${quoteIdent(arg.name)} := ${renderArgLiteral(arg.type, value)}`]
  })
  return `${quoteIdent(schema)}.${quoteIdent(fn.name)}(${parts.join(', ')})`
}

function renderArgLiteral(type: string, value: unknown): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_ .,()\[\]]*$/.test(type)) {
    throw new ApiError(400, { code: 'PGRST100', message: `unsupported argument type: ${type}`, details: null, hint: null })
  }
  if (value === null || value === undefined) return `null::${type}`
  if (type.endsWith('[]') && Array.isArray(value)) {
    return `${quoteLiteral(pgArrayLiteral(value))}::${type}`
  }
  if (typeof value === 'object') {
    const json = quoteLiteral(JSON.stringify(value))
    // a table row passed as a JSON object: build the composite from its fields (a plain cast would need record syntax)
    return type === 'json' || type === 'jsonb' ? `${json}::${type}` : `json_populate_record(null::${type}, ${json}::json)`
  }
  if (typeof value === 'number' || typeof value === 'boolean') return `${quoteLiteral(String(value))}::${type}`
  return `${quoteLiteral(String(value))}::${type}`
}

async function readJsonBody(req: Request): Promise<unknown> {
  const contentType = req.headers.get('content-type') ?? ''
  if (contentType && !contentType.includes('application/json')) {
    throw new ApiError(415, {
      code: 'PGRST107',
      message: `Content-Type not acceptable: ${contentType}`,
      details: null,
      hint: null,
    })
  }
  const raw = await req.text()
  try {
    return JSON.parse(raw)
  } catch {
    throw new ApiError(400, { code: 'PGRST102', message: 'Empty or invalid json', details: null, hint: null })
  }
}
