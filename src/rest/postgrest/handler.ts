/**
 * PostgREST for the engines that are real Postgres. A request becomes one message to the database: its settings, the
 * project's pre-request function and one statement that gives the whole answer. Postgres runs that as one transaction.
 */
import { claimSettings } from '../../db/claims.js'
import type { Database } from '../../db/database.js'
import { isObject } from '../../object.js'
import type { RequestContext } from '../../types.js'
import { restContext } from './auth.js'
import { loadRestCache, qiKey, quoteIdent, quoteQi, returnsVoid, type Qi, type RestCache, type RestConfig, type Routine } from './cache.js'
import { ACCESSIBLE_FUNCTIONS_SQL, ACCESSIBLE_TABLES_SQL } from './catalog.js'
import { mediaTypeError, noTable, outOfBounds, RestError, SchemaCacheError, singularity, toRestError, unacceptableSchema } from './errors.js'
import { contentType, mime, parseAccept, plain, type MediaType } from './media.js'
import { openApi } from './openapi.js'
import { acceptsOpenApi, findRoutine, plan, type Plan } from './plan.js'
import { encodePart, parseQueryParams, type Range } from './query.js'
import { parsePrefer, preferApplied, readPayload, requestMedia, requestRanges, type Action, type Prefer } from './request.js'
import { type AnswerColumn, explainCount, lit, mainQuery } from './sql.js'

type Cell = Uint8Array | string | null
const utf8 = new TextDecoder()
const text = (v: Cell): string | null => (v === null ? null : typeof v === 'string' ? v : utf8.decode(v))
const count = (v: Cell): number | null => (v === null ? null : Number(text(v)))

/** A request planned and written as SQL. */
interface Ready {
  action: Action
  plan: Plan
  target: Qi
  prefer: Prefer
  top: Range
  canonical: string
  onConflict: boolean
  sql: string
  columns: AnswerColumn[]
  explain?: string
  maxRows?: number
}
/** The parts of the answer's one row. */
/** Response headers a browser may read, as PostgREST lists them. */
const EXPOSED = 'Content-Encoding, Content-Location, Content-Range, Content-Type, Date, Location, Server, Transfer-Encoding, Range-Unit'
interface ResultSet { total: number | null; page: number; location: Cell; body: Cell; headers: string | null; status: string | null; inserted: number | null }

const API_ROLES = new Set(['anon', 'authenticated', 'service_role'])
const WRITES: Record<string, Action> = { POST: { k: 'create' }, PATCH: { k: 'update' }, PUT: { k: 'upsert' }, DELETE: { k: 'delete' } }

export interface PostgrestOptions {
  schemas: string[]
  maxRows?: number
  allowTxOverride: boolean
}

export class PostgrestHandler {
  private base: RestConfig
  /** by the schema that is exposed besides the configured ones */
  private caches = new Map<string, Promise<RestCache>>()
  private version = -1
  private listening = false

  constructor(private db: Database, o: PostgrestOptions) {
    this.base = {
      schemas: o.schemas, extraSearchPath: ['public', 'extensions'], maxRows: o.maxRows, aggregates: true, plan: true,
      txOverride: o.allowTxOverride, txRollback: false, anonRole: 'anon', jwtRoleClaim: '.role', openApi: 'follow-privileges',
      openApiSecurity: false, serverTiming: false, appSettings: [],
    }
  }

  /** The exposed schemas and row cap changed in config.toml: the next request reads the catalog again with them. */
  setApi(o: { schemas: string[]; maxRows?: number }): void {
    this.base = { ...this.base, schemas: o.schemas, maxRows: o.maxRows }
    this.caches.clear()
  }

  /** The schema cache, read again after the schema or the settings changed. */
  async cache(also = ''): Promise<RestCache> {
    if (!this.listening) {
      this.listening = true
      // as on Supabase: `notify pgrst, 'reload config'` (or 'reload schema') after changing a setting
      await this.db.engine.listen('pgrst', () => this.db.invalidateSchemaCache()).catch(() => {})
    }
    if (this.version !== this.db.schemaVersion) {
      this.version = this.db.schemaVersion
      this.caches.clear()
    }
    let cache = this.caches.get(also)
    if (!cache) {
      const loading = this.db.noteCacheEpoch().then(() => loadRestCache(this.db, this.base, also || undefined))
      this.caches.set(also, (cache = loading))
      loading.catch(() => this.caches.get(also) === loading && this.caches.delete(also))
    }
    return cache
  }

  /** Who a bearer token speaks for. @throws RestError */
  async context(token: string, secret: string): Promise<RequestContext> {
    const { config } = await this.cache()
    return restContext(token, secret, { roleClaim: config.jwtRoleClaim, anonRole: config.anonRole, aud: config.jwtAud })
  }

  /** Who a request without any key is. */
  async anonymous(): Promise<RequestContext> {
    return { role: (await this.cache()).config.anonRole, claims: null }
  }

  /** @param path the address after `/rest/v1` */
  async handle(req: Request, ctx: RequestContext, url: URL, path: string): Promise<Response> {
    const start = performance.now()
    const head = req.method === 'HEAD'
    let cache: RestCache | undefined
    let res: Response
    try {
      cache = await this.cache()
      const profile = req.headers.get(req.method in WRITES ? 'content-profile' : 'accept-profile')
      const schema = profile ?? cache.config.schemas[0]
      const { schemas } = cache.config
      if (!schemas.includes(schema)) {
        // the service_role key may reach any schema (Studio browses with it); grants still count
        if (ctx.role !== 'service_role') throw unacceptableSchema(schema, schemas)
        cache = await this.cache(schema)
        if (![...cache.tables.values(), ...[...cache.routines.values()].flat()].some((x) => x.schema === schema)) throw unacceptableSchema(schema, schemas)
      }
      const negotiated = profile !== null || schemas.length !== 1 ? schema : undefined
      if (!API_ROLES.has(ctx.role)) await this.checkRole(cache, ctx.role)
      let sent: Promise<Uint8Array> | undefined
      const body = () => (sent ??= req.bytes())
      const run = (c: RestCache): Promise<Response> => this.answer(c, req, body, ctx, url, path, schema, negotiated, start)
      try {
        res = await run(cache)
      } catch (e) {
        if (!(e instanceof SchemaCacheError)) throw e
        // perhaps another process made it just now (the CLI's migrate): look once
        const before = this.db.schemaVersion
        await this.db.invalidateIfSchemaChanged()
        if (this.db.schemaVersion === before) throw e
        cache = await this.cache(schemas.includes(schema) ? '' : schema)
        res = await run(cache)
      }
    } catch (e) {
      const err = toRestError(e, ctx.role !== (cache?.config.anonRole ?? 'anon'))
      // the schema may have changed under us
      if (err.code.startsWith('42')) void this.db.invalidateIfSchemaChanged().catch(() => {})
      res = err.toResponse(head)
    }
    if (req.headers.has('origin')) res.headers.set('access-control-expose-headers', EXPOSED)
    const trace = cache?.config.traceHeader
    if (trace) res.headers.set(trace, req.headers.get(trace) ?? '')
    return res
  }

  /** A token may name any role that `authenticator` was granted, which is asked each time: it can be taken back. */
  private async checkRole(cache: RestCache, role: string): Promise<void> {
    const known = await this.db.lookup<{ member: boolean }>(`select pg_has_role('authenticator', oid, 'member') and rolname <> 'authenticator' as member from pg_roles where rolname = $1`, [role])
    if (!known) throw new RestError(401, '22023', `role "${role}" does not exist`, null, null, [['WWW-Authenticate', 'Bearer']])
    if (!known.member) {
      const status = role === cache.config.anonRole ? 401 : 403
      throw new RestError(status, '42501', `permission denied to set role "${role}"`, null, null, status === 401 ? [['WWW-Authenticate', 'Bearer']] : [])
    }
    if (!cache.roles.has(role)) this.db.invalidateSchemaCache() // its settings are read for the next request
  }

  private async answer(cache: RestCache, req: Request, body: () => Promise<Uint8Array>, ctx: RequestContext, url: URL, path: string, schema: string, profile: string | undefined, start: number): Promise<Response> {
    const { config } = cache
    const parts = path.split('/').filter((p, i) => p !== '' || i > 0).map(decodeURIComponent)
    if (parts.length > 1 && parts[parts.length - 1] === '') parts.pop()
    const { method } = req
    const accept = req.headers.get('accept')
    const accepts = accept === null ? [plain('*/*')] : parseAccept(accept)
    let call = parts.length === 2 && parts[0] === 'rpc' ? parts[1] : undefined
    if (parts.length === 0) {
      if (config.openApi === 'disabled') throw new RestError(404, 'PGRST126', 'Root endpoint metadata is disabled')
      if (config.rootSpec) call = config.rootSpec.name
      else {
        if (method === 'OPTIONS') return timed(config, allow('OPTIONS,GET,HEAD'), { jwt: performance.now() - start, parse: 0, response: 0 })
        if (method !== 'GET' && method !== 'HEAD') throw unsupported(method)
        const known = performance.now()
        const doc = await this.root(cache, ctx, req, url, schema, profile, accepts)
        return timed(config, doc, { jwt: known - start, parse: 0, plan: 0, transaction: performance.now() - known, response: 0 })
      }
    } else if (parts.length > 1 && call === undefined) throw new RestError(404, 'PGRST125', 'Invalid path specified in request URL')
    const target: Qi = { schema, name: call ?? parts[0] }

    let action: Action
    if (call !== undefined) {
      if (method !== 'GET' && method !== 'HEAD' && method !== 'POST' && method !== 'OPTIONS') throw new RestError(405, 'PGRST101', `Cannot use the ${method} method on RPC`)
      if (method === 'OPTIONS') {
        const keys = [...new Set(parseQueryParams(url.search.slice(1), true, false).params.map(([k]) => k))].sort()
        const routine = findRoutine(cache, target, keys, requestMedia(req), false)
        return timed(config, allow(routine.volatility === 'v' ? 'OPTIONS,POST' : 'OPTIONS,GET,HEAD,POST'), { jwt: performance.now() - start, parse: 0, response: 0 })
      }
      action = { k: 'call', method }
    } else if (method === 'GET' || method === 'HEAD') action = { k: 'read', head: method === 'HEAD' }
    else if (method === 'OPTIONS') return timed(config, tableOptions(cache, target), { jwt: performance.now() - start, parse: 0, response: 0 })
    else if (method in WRITES) action = WRITES[method]
    else throw unsupported(method)

    const jwtDone = performance.now()
    const ready = await this.prepare(cache, req, body, url, action, target, accepts)
    const planned = performance.now()
    const rows = await this.run(cache, ctx, req, path, schema, ready)
    const ran = performance.now()
    const res = respond(ready, rows, profile)
    return timed(config, res, { jwt: jwtDone - start, parse: 0, plan: planned - jwtDone, transaction: ran - planned, response: performance.now() - ran })
  }

  private async prepare(cache: RestCache, req: Request, body: () => Promise<Uint8Array>, url: URL, action: Action, target: Qi, accepts: MediaType[]): Promise<Ready> {
    const h = req.headers
    const preference = h.get('prefer')
    const prefer: Prefer = !preference ? { invalid: [] } : await parsePrefer(preference, cache.config.txOverride, async (tz) => {
      cache.timezones ??= this.db.query<{ name: string }>('select name from pg_timezone_names').then((r) => new Set(r.rows.map((x) => x.name)))
      return (await cache.timezones).has(tz)
    })
    const callRead = action.k === 'call' && action.method !== 'POST'
    const params = parseQueryParams(url.search.slice(1), callRead, action.k === 'read')
    const { top, ranges } = requestRanges(req.method, params, h.get('range'))
    const media = requestMedia(req)
    const { payload, columns } = action.k === 'read' || action.k === 'delete' || callRead ? { payload: undefined, columns: [] } : await readPayload(body, action, media, params)
    const p = plan(cache, { action, target, params, ranges, prefer, accepts, media, payload, columns })
    const m = p.mutate
    if (cache.config.safeUpdate && m && m.k !== 'insert' && m.where.length === 0 && (m.k === 'delete' || m.columns.length > 0)) {
      throw new RestError(400, '21000', `${m.k.toUpperCase()} requires a WHERE clause`, null, null)
    }
    const ready: Ready = { action, plan: p, target, prefer, top, canonical: params.canonical, onConflict: params.onConflict !== undefined, ...mainQuery(p, prefer, cache.config.maxRows), maxRows: cache.config.maxRows }
    if (action.k === 'read' && p.media.k !== 'plan' && (prefer.count === 'planned' || prefer.count === 'estimated')) ready.explain = explainCount(p.read)
    return ready
  }

  /**
   * `SET LOCAL` for everything a request tells the database. The role comes last, in a statement of its own:
   * pg_stat_statements keeps the text of a statement that changes the role as it was sent, so that one must hold nothing
   * private, such as the token in the headers. (`set local` costs a few microseconds less than another `select`.)
   */
  private setup(cache: RestCache, ctx: RequestContext, req: Request, path: string, schema: string, readOnly: boolean, o: { routine?: Routine; timezone?: string } = {}): string {
    const headers: Record<string, string> = {}
    for (const [k, v] of req.headers) if (k !== 'cookie') headers[k] = v
    const cookie = req.headers.get('cookie')
    const cookies = cookie && Object.fromEntries(
      cookie.split(';').flatMap((c) => {
        const i = c.indexOf('=')
        return i === -1 ? [] : [[c.slice(0, i).trim(), c.slice(i + 1).trim()]]
      })
    )
    const role = cache.roles.get(ctx.role)
    const searchPath = [schema, ...cache.config.extraSearchPath].map(quoteIdent).join(', ')
    // Keep setting order. Only fixed names are written directly into the SQL.
    let settings = `set_config('search_path', ${lit(searchPath)}, true)`
    const append = (entries: [string, string][]) => {
      for (const [name, value] of entries) settings += `, set_config(${lit(name)}, ${lit(value)}, true)`
    }
    if (role) append(role.settings)
    const claims = { ...ctx.claims, role: ctx.role }
    settings += `, ${claimSettings(JSON.stringify(claims), claims)}`
    settings += `, set_config('request.method', ${lit(req.method)}, true)`
    settings += `, set_config('request.path', ${lit('/' + path)}, true)`
    settings += `, set_config('request.headers', ${lit(JSON.stringify(headers))}, true)`
    settings += `, set_config('request.cookies', ${lit(cookies ? JSON.stringify(cookies) : '{}')}, true)`
    append(cache.config.appSettings)
    if (o.timezone !== undefined) settings += `, set_config('timezone', ${lit(o.timezone)}, true)`
    if (o.routine) append(o.routine.settings)
    if (readOnly) settings += ", set_config('transaction_read_only', 'on', true)"
    const isolation = o.routine?.isolation ?? role?.isolation
    const level = isolation && /^(serializable|repeatable read|read committed|read uncommitted)$/i.test(isolation) ? `set transaction isolation level ${isolation}; ` : ''
    const before = cache.config.preRequest ? `; select ${quoteQi(cache.config.preRequest)}()` : ''
    return `${level}select ${settings}; set local role = ${lit(ctx.role)}${before}`
  }

  private async run(cache: RestCache, ctx: RequestContext, req: Request, path: string, schema: string, r: Ready): Promise<Cell[][][]> {
    const { config } = cache
    const setup = this.setup(cache, ctx, req, path, schema, r.plan.readOnly, { routine: r.plan.call?.routine, timezone: r.prefer.timezone })
    const statements = [r.sql, ...(r.explain ? [r.explain] : [])]
    const rollback = r.prefer.tx === 'rollback' || (config.txRollback && r.prefer.tx !== 'commit')
    const check = checks(r)
    if (rollback || (check && !r.plan.readOnly)) {
      // what the answer turns out to be decides whether it is kept
      const undone = new Error('rolled back')
      let out: Cell[][][] = []
      await this.db.engine
        .transaction(async (tx) => {
          out = (await tx.script!(`${setup}; ${statements.join('; ')}`)).slice(-statements.length)
          check?.(out)
          if (!rollback) return
          await tx.script!('set constraints all immediate')
          throw undone
        })
        .catch((e) => {
          if (e !== undone) throw e
        })
      if (r.plan.call?.routine.volatility === 'v') await this.db.invalidateIfSchemaChanged()
      return out
    }
    // a function may change the schema: read the DDL count after it, with our own rights
    const epoch = !r.plan.readOnly && r.plan.call ? this.db.epochSql() : undefined
    if (epoch) statements.push(`select set_config('role', 'none', true)`, epoch)
    const out = (await this.db.engine.script!(`${setup}; ${statements.join('; ')}`)).slice(-statements.length)
    if (epoch) this.db.sawEpoch(text(out[out.length - 1][0][0])!)
    else if (!r.plan.readOnly && r.plan.call) await this.db.invalidateIfSchemaChanged()
    check?.(out)
    return out
  }

  private async root(cache: RestCache, ctx: RequestContext, req: Request, url: URL, schema: string, profile: string | undefined, accepts: MediaType[]): Promise<Response> {
    if (!acceptsOpenApi(accepts)) throw mediaTypeError(accepts.map(mime))
    const headers = new Headers({ 'content-type': 'application/openapi+json; charset=utf-8' })
    if (profile !== undefined) headers.set('content-profile', profile)
    if (req.method === 'HEAD') return new Response(null, { headers })
    const own = `${lit(schema)}::regnamespace`
    const list = (sql: string): string => `select coalesce(json_agg(t), '[]') from (${sql}) t`
    const [tables, functions, comment] = (
      await this.db.engine.script!(
        [
          this.setup(cache, ctx, req, '', schema, true),
          list(ACCESSIBLE_TABLES_SQL.replace('$1', own)),
          list(ACCESSIBLE_FUNCTIONS_SQL.replace('$1', own)),
          `select pg_catalog.obj_description(${own}, 'pg_namespace')`,
        ].join('; ')
      )
    ).slice(-3).map((rows) => text(rows[0][0]))
    const all = cache.config.openApi === 'ignore-privileges'
    const mayUse = new Set((JSON.parse(tables!) as { table_name: string }[]).map((t) => t.table_name))
    // (with the names its argument types have from the request's search_path)
    const mayCall = new Map((JSON.parse(functions!) as { oid: number; types: string[] }[]).map((f) => [f.oid, f.types]))
    const shown = [...cache.tables.values()].filter((t) => t.schema === schema && (all || mayUse.has(t.name)))
    const callable = [...cache.routines.values()].flat().filter((r) => r.schema === schema && (all || mayCall.has(r.oid)))
      .map((r) => ({ ...r, params: r.params.map((p, i) => ({ ...p, type: mayCall.get(r.oid)?.[i] ?? p.type })) }))
    const doc = openApi(cache, shown, callable, comment, cache.config.openApiProxy ?? `${url.origin}/rest/v1/`)
    return new Response(JSON.stringify(doc), { headers })
  }
}

/** With `pgrst.server_timing_enabled`, how long each step took. */
function timed(config: RestConfig, res: Response, steps: Record<string, number>): Response {
  if (config.serverTiming) res.headers.set('Server-Timing', Object.entries(steps).map(([k, ms]) => `${k};dur=${Math.max(ms, 0).toFixed(1)}`).join(', '))
  return res
}
const unsupported = (method: string): RestError => new RestError(405, 'PGRST117', `Unsupported HTTP method: ${method}`)
const allow = (methods: string): Response => new Response(null, { status: 200, headers: { allow: methods, 'access-control-allow-origin': '*', 'content-length': '0' } })
function tableOptions(cache: RestCache, target: Qi): Response {
  const t = cache.tables.get(qiKey(target))
  if (!t) throw noTable(cache, target)
  const methods = ['OPTIONS,GET,HEAD', t.insertable && 'POST', t.insertable && t.updatable && t.pk.length > 0 && 'PUT', t.updatable && 'PATCH', t.deletable && 'DELETE']
  return allow(methods.filter(Boolean).join(','))
}

/** What has to be true of the result for the request to count, or nothing if it needs no look. */
function checks(r: Ready): ((out: Cell[][][]) => void) | undefined {
  const { action, plan: p, prefer } = r
  if (p.media.k === 'plan') return undefined
  const single = p.media.k === 'object' && action.k !== 'upsert'
  const max = prefer.handling === 'strict' && (action.k === 'update' || action.k === 'delete' || action.k === 'call') ? prefer.maxAffected : undefined
  if (!single && max === undefined && action.k !== 'upsert') return undefined
  return (out) => {
    const page = Number(text(out[0][0]?.[0] ?? '0'))
    if (action.k === 'upsert' && page !== 1) throw new RestError(400, 'PGRST115', 'Payload values do not match URL in primary key column(s)')
    if (single && page !== 1) throw singularity(page)
    if (max !== undefined && page > max) throw new RestError(400, 'PGRST124', 'Query result exceeds max-affected preference constraint', `The query affects ${page} rows`)
  }
}

// ── the answer ──
function contentRange(lower: number, upper: number, total: number | null): string {
  return `${total !== 0 && lower <= upper ? `${lower}-${upper}` : '*'}/${total ?? '*'}`
}
const bytesOf = (body: Cell, wire: 'bytea' | 'jsonb' | null): Uint8Array | string => {
  if (body === null) return ''
  if (wire === 'jsonb') return `\x01${text(body)}` // (the version byte of a binary jsonb, which PostgREST lets through)
  return wire ? Buffer.from(text(body)!.slice(2), 'hex') : body // (Postgres writes a bytea as \x…)
}

function respond(r: Ready, out: Cell[][][], profile: string | undefined): Response {
  const { action, plan: p, prefer } = r
  const typed = (h: Headers): void => {
    h.set('content-type', contentType(p.media))
    if (profile !== undefined) h.set('content-profile', profile)
  }
  const headers = new Headers()
  if (p.media.k === 'plan') {
    typed(headers)
    return send(200, headers, out[0].map((row) => `${text(row[0])}\n`).join(''))
  }
  const row = out[0][0]
  const cell = (c: AnswerColumn): Cell => {
    const i = r.columns.indexOf(c)
    return i === -1 ? null : row[i]
  }
  const rs: ResultSet = row
    ? { total: count(cell('total')), page: count(cell('page'))!, location: cell('location'), body: cell('body'), headers: text(cell('headers')) || null, status: text(cell('status')) || null, inserted: count(cell('inserted')) }
    : { total: null, page: 0, location: null, body: null, headers: null, status: null, inserted: null }
  if (r.explain) {
    const estimate = JSON.parse(text(out[1][0][0])!)[0]?.Plan?.['Plan Rows'] as number | undefined
    if (prefer.count === 'planned') rs.total = estimate ?? null
    else if (rs.total !== null && (r.maxRows === undefined || rs.total > r.maxRows)) rs.total = Math.max(rs.total, estimate ?? 0)
  }
  const head = (action.k === 'read' && action.head) || (action.k === 'call' && action.method === 'HEAD')
  const counted = prefer.count === 'exact' || prefer.count === 'estimated' ? rs.page : null
  let status = 200
  let body: Uint8Array | string | null = bytesOf(rs.body, p.handler.k === 'custom' ? p.handler.wire : null)
  const shown: Omit<Prefer, 'invalid'> = { count: prefer.count, tx: prefer.tx, handling: prefer.handling, timezone: prefer.timezone }

  if (action.k === 'read' || action.k === 'call') {
    if (action.k === 'call') shown.maxAffected = prefer.maxAffected
    const upper = r.top.lo + rs.page - 1
    if (rs.total !== null) status = r.top.lo > rs.total ? 416 : rs.page < rs.total ? 206 : 200
    headers.set('content-range', contentRange(r.top.lo, upper, rs.total))
    if (action.k === 'read') headers.set('content-location', `/${encodeURI(r.target.name)}${r.canonical === '' ? '' : `?${r.canonical}`}`)
    if (status === 416) body = outOfBounds(r.top.lo, rs.total).body
    if (p.call && returnsVoid(p.call.routine)) [status, body] = [204, null]
    else typed(headers)
    if (head) body = null
  } else {
    const full = prefer.return === 'representation'
    shown.return = prefer.return
    if (action.k === 'create') {
      const keyed = r.onConflict || (p.mutate!.k === 'insert' && p.mutate!.pk.length > 0)
      shown.missing = prefer.missing
      if (keyed) shown.resolution = prefer.resolution
      if (rs.location !== null) {
        const location = JSON.parse(text(rs.location)!) as [string, string][]
        if (location.length) headers.set('location', `/${encodeURI(r.target.name)}?${location.map(([k, v]) => `${encodePart(k)}=${encodePart(v)}`).join('&')}`)
      }
      headers.set('content-range', contentRange(1, 0, counted))
      status = (rs.inserted ?? 0) <= 0 && prefer.resolution === 'merge-duplicates' ? 200 : 201
      if (!full) body = ''
    } else if (action.k === 'upsert') {
      status = !full ? 204 : (rs.inserted ?? 0) > 0 ? 201 : 200
    } else {
      shown.maxAffected = prefer.maxAffected
      if (action.k === 'update') shown.missing = prefer.missing
      headers.set('content-range', action.k === 'update' ? contentRange(0, rs.page - 1, counted) : contentRange(1, 0, counted))
      status = full ? 200 : 204
    }
    if (full) typed(headers)
    if (status === 204) body = null
  }
  const applied = preferApplied(shown)
  if (applied) headers.set('preference-applied', applied)
  return overridden(status, headers, body, rs)
}

/** SQL may set the status and headers: `set local "response.status"`, `"response.headers"`. */
function overridden(status: number, headers: Headers, body: Uint8Array | string | null, rs: ResultSet): Response {
  if (rs.status !== null) {
    const m = /^\d+/.exec(rs.status)
    status = m ? Number(m[0]) : 0
    if (status < 200 || status > 599) throw new RestError(500, 'PGRST112', 'response.status guc must be a valid status code')
  }
  if (rs.headers !== null) {
    const wrong = new RestError(500, 'PGRST111', 'response.headers guc must be a JSON array composed of objects with a single key and a string value')
    let set: unknown
    try {
      set = JSON.parse(rs.headers)
    } catch {
      throw wrong
    }
    if (!Array.isArray(set)) throw wrong
    const own = set.map((h): [string, string] => {
      const entries = isObject(h) ? Object.entries(h) : []
      if (entries.length !== 1 || typeof entries[0][1] !== 'string') throw wrong
      return entries[0] as [string, string]
    })
    for (const [k] of own) headers.delete(k)
    for (const [k, v] of own) headers.append(k, v)
  }
  return send(status, headers, body)
}
function send(status: number, headers: Headers, body: Uint8Array | string | null): Response {
  if (body !== null && status !== 204 && status !== 304) {
    if (!headers.has('content-length')) headers.set('content-length', String(typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength))
    return new Response(body as BodyInit, { status, headers })
  }
  return new Response(null, { status, headers })
}
