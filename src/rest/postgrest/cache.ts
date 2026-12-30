/**
 * What PostgREST calls its schema cache and its configuration, read in one transaction: relations, the ways they
 * can be embedded, functions, media handlers, and the `pgrst.*` settings a project puts on `authenticator`.
 */
import { quoteIdentifier, type Database } from '../../db/database.js'
import { escapedLiteral } from '../../db/literals.js'
import { COMPUTED_SQL, FUNCTIONS_SQL, HIDDEN_JUNCTIONS_SQL, MEDIA_SQL, RELATIONS_SQL, REPRESENTATIONS_SQL, TABLES_SQL, VIEW_KEYS_SQL } from './catalog.js'
import { mediaKey, parseMedia, type MediaType } from './media.js'

export interface Qi { schema: string; name: string }
export const qiKey = (q: Qi): string => `${q.schema}\0${q.name}`
const same = (a: Qi, b: Qi): boolean => a.schema === b.schema && a.name === b.name

export interface Column {
  name: string
  description: string | null
  nullable: boolean
  /** the type under any domain, without modifiers */
  type: string
  nominalType: string
  maxLen: number | null
  default: string | null
  enum: string[]
}
export interface Table extends Qi {
  description: string | null
  isView: boolean
  insertable: boolean
  updatable: boolean
  deletable: boolean
  pk: string[]
  columns: Map<string, Column>
}

/** Column pairs, from the relation's own side to the other. */
export type Pairs = [string, string][]
export interface Junction { table: Qi; constraint1: string; constraint2: string; source: Pairs; target: Pairs }
export type Cardinality =
  | { k: 'o2m' | 'm2o'; cons: string; cols: Pairs }
  | { k: 'o2o'; cons: string; cols: Pairs; isParent: boolean }
  | { k: 'm2m'; junction: Junction }
export interface Relationship {
  table: Qi
  foreign: Qi
  isSelf: boolean
  card: Cardinality
  tableIsView: boolean
  foreignIsView: boolean
  /** a computed relationship: the function that takes a row of `table` and returns rows of `foreign` */
  fn?: Qi
  fnToOne?: boolean
}
export const isToOne = (r: Relationship): boolean => (r.fn ? r.fnToOne! : r.card.k === 'm2o' || r.card.k === 'o2o')

export interface Param { name: string; type: string; typeMaxLen: string; required: boolean; variadic: boolean }
export interface Routine extends Qi {
  oid: number
  description: string | null
  params: Param[]
  setof: boolean
  /** returns rows: of a table or composite type, or TABLE(…)/OUT arguments */
  composite: boolean
  returns: Qi
  volatility: 'v' | 's' | 'i'
  hasVariadic: boolean
  isolation: string | null
  settings: [string, string][]
}
export const returnsVoid = (r: Routine): boolean => !r.setof && !r.composite && r.returns.schema === 'pg_catalog' && r.returns.name === 'void'

export type Handler =
  | { k: 'json' | 'geojson' | 'csv' | 'none' | 'arrayStrip' }
  | { k: 'single'; strip: boolean }
  /** `target` is absent for one that takes any row; `wire` for the types PostgREST sends in Postgres's binary format */
  | { k: 'custom'; fn: Qi; target?: Qi; wire: 'bytea' | 'jsonb' | null }
export interface ResolvedHandler { handler: Handler; media: MediaType }

export interface RestConfig {
  schemas: string[]
  extraSearchPath: string[]
  maxRows?: number
  /** refuse UPDATE and DELETE without a filter, as the safeupdate library on Supabase does */
  safeUpdate?: boolean
  aggregates: boolean
  plan: boolean
  preRequest?: Qi
  rootSpec?: Qi
  txOverride: boolean
  txRollback: boolean
  anonRole: string
  jwtAud?: string
  jwtRoleClaim: string
  openApi: 'follow-privileges' | 'ignore-privileges' | 'disabled'
  openApiSecurity: boolean
  openApiProxy?: string
  traceHeader?: string
  serverTiming: boolean
  /** `app.settings.*`, given to every transaction */
  appSettings: [string, string][]
}

export interface RestCache {
  config: RestConfig
  /** roles that `authenticator` may switch to, as a login on Supabase could; settings are those put on the role */
  roles: Map<string, { settings: [string, string][]; isolation?: string }>
  tables: Map<string, Table>
  /** by table, those into the table's own schema */
  relationships: Map<string, Relationship[]>
  routines: Map<string, Routine[]>
  representations: Map<string, string>
  handlers: Map<string, ResolvedHandler>
  /** read when a request first asks for a time zone: listing them is slow */
  timezones?: Promise<Set<string>>
}

/** PostgREST reads a name only up to the first NUL, as Postgres names cannot hold one. */
export function quoteIdent(s: string): string {
  const end = s.indexOf('\0')
  return quoteIdentifier(end < 0 ? s : s.slice(0, end))
}
export const quoteQi = (q: Qi): string => (q.schema === '' ? '' : `${quoteIdent(q.schema)}.`) + quoteIdent(q.name)

export const HANDLER_ANY = '*'
export const handlerKey = (target: Qi | undefined, media: MediaType): string => `${target ? qiKey(target) : HANDLER_ANY}\0${mediaKey(media)}`

/** `schema.name`, or a bare name to be found on the search path. */
const toQi = (s: string): Qi => {
  const i = s.indexOf('.')
  return i === -1 ? { schema: '', name: s } : { schema: s.slice(0, i), name: s.slice(i + 1) }
}
const commas = (s: string): string[] => s.split(',').map((x) => x.trim())

function applySettings(base: RestConfig, set: Map<string, string>): RestConfig {
  const c = { ...base }
  const given = (k: string): string | undefined => set.get(k) || undefined
  const flag = (k: string, d: boolean): boolean => {
    const v = given(k)?.toLowerCase()
    return v === undefined ? d : ['true', 'on', 'yes', '1', 't'].includes(v)
  }
  if (given('db_schemas')) c.schemas = commas(given('db_schemas')!)
  if (set.has('db_extra_search_path')) c.extraSearchPath = set.get('db_extra_search_path') === '' ? [] : commas(set.get('db_extra_search_path')!)
  if (/^\d+$/.test(given('db_max_rows') ?? '')) c.maxRows = Number(given('db_max_rows'))
  c.aggregates = flag('db_aggregates_enabled', c.aggregates)
  c.plan = flag('db_plan_enabled', c.plan)
  if (given('db_pre_request')) c.preRequest = toQi(given('db_pre_request')!)
  if (given('db_root_spec')) c.rootSpec = toQi(given('db_root_spec')!)
  if (given('db_anon_role')) c.anonRole = given('db_anon_role')!
  const end = given('db_tx_end')
  if (end) [c.txRollback, c.txOverride] = [end.startsWith('rollback'), end.endsWith('allow-override')]
  c.jwtAud = given('jwt_aud') ?? c.jwtAud
  c.jwtRoleClaim = given('jwt_role_claim_key') ?? c.jwtRoleClaim
  const mode = given('openapi_mode')
  if (mode === 'follow-privileges' || mode === 'ignore-privileges' || mode === 'disabled') c.openApi = mode
  c.openApiSecurity = flag('openapi_security_active', c.openApiSecurity)
  c.openApiProxy = given('openapi_server_proxy_uri') ?? c.openApiProxy
  c.traceHeader = given('server_trace_header') ?? c.traceHeader
  c.serverTiming = flag('server_timing_enabled', c.serverTiming)
  c.appSettings = [...set].filter(([k]) => k.startsWith('app.settings.'))
  return c
}

/** Settings a function's own `SET` clause contributes to the whole transaction (db-hoisted-tx-settings). */
const HOISTED = ['statement_timeout', 'plan_filter.statement_cost_limit', 'default_transaction_isolation']

/** The bootstrap gives the API roles a search path; a request's own, set by the exposed schemas, goes before it. */
const BOOTSTRAP_SEARCH_PATH = '"$user", public, extensions'

/**
 * @param also a schema to expose besides the configured ones: the service_role key may name any
 */
export async function loadRestCache(db: Database, base: RestConfig, also?: string): Promise<RestCache> {
  return db.engine.transaction(async (tx) => {
    // The lists of names go in as literals: planned for an unknown parameter, these queries take seconds on a big schema.
    const list = async <T>(sql: string, params: string[][] = []): Promise<T[]> => {
      const text = sql.replace(/\$(\d)/g, (_, n) => `array[${params[n - 1].map(escapedLiteral).join(', ')}]::text[]`)
      return ((await tx.query<{ v: T[] | null }>(`select json_agg(t) as v from (${text}) t`)).rows[0].v) ?? []
    }
    // no search path: every name below then comes out with its schema
    await tx.query(`select set_config('search_path', '', true)`)

    const settings = await list<{ k: string; v: string }>(
      `select distinct on (k) k, v from (
         select setdatabase, substr(s, 7, strpos(s, '=') - 7) as k, substr(s, strpos(s, '=') + 1) as v
         from pg_db_role_setting, unnest(setconfig) s
         where setrole = (select oid from pg_roles where rolname = 'authenticator') and s like 'pgrst.%'
           and setdatabase in (0, (select oid from pg_database where datname = current_database()))
       ) x order by k, setdatabase desc`
    )
    // what else is set on `authenticator`: every request starts with it, as PostgREST logs in as that role
    const [{ own, marked }] = await list<{ own: string[] | null; marked: boolean }>(
      `select (select rolconfig from pg_roles where rolname = 'authenticator') as own, to_regclass('bunbase.supabase_defaults') is not null as marked`
    )
    const login = new Map((own ?? []).map((s): [string, string] => [s.slice(0, s.indexOf('=')), s.slice(s.indexOf('=') + 1)]))
    const config = applySettings({
      ...base,
      maxRows: base.maxRows ?? (marked ? 1000 : undefined),
      plan: base.plan && !marked,
      safeUpdate: login.has('safeupdate.enabled')
        ? ['true', 'on', 'yes', '1'].includes(login.get('safeupdate.enabled')!.toLowerCase())
        : marked || (login.get('session_preload_libraries') ?? '').includes('safeupdate'),
    }, new Map(settings.map((s) => [s.k, s.v])))
    const timeouts = [...login].filter(([k]) => k === 'statement_timeout' || k === 'lock_timeout')
    if (also !== undefined && !config.schemas.includes(also)) config.schemas = [...config.schemas, also]

    const roles: RestCache['roles'] = new Map()
    const roleRows = await list<{ name: string; config: string[] | null; allowed: string[] | null }>(
      `select rolname as name, rolconfig as config,
              (select array_agg(p.name) from pg_settings p where p.context = 'user' or has_parameter_privilege('authenticator', p.name, 'set')) as allowed
       from pg_roles where pg_has_role('authenticator', oid, 'member') and rolname <> 'authenticator'`
    )
    for (const r of roleRows) {
      const all = (r.config ?? []).map((s): [string, string] => [s.slice(0, s.indexOf('=')), s.slice(s.indexOf('=') + 1)])
      const allowed = new Set(r.allowed)
      roles.set(r.name, {
        isolation: all.find(([k]) => k === 'default_transaction_isolation')?.[1],
        settings: timeouts.filter(([k]) => !all.some(([a]) => a === k)).concat(all).filter(([k, v]) => k !== 'default_transaction_isolation' && allowed.has(k) && !(k === 'search_path' && v === BOOTSTRAP_SEARCH_PATH)),
      })
    }

    const existing = new Set((await list<{ n: string }>(`select nspname as n from pg_namespace`)).map((x) => x.n))
    const schemas = config.schemas.filter((s) => existing.has(s)).map(quoteIdent)
    const extra = config.extraSearchPath.filter((s) => existing.has(s)).map(quoteIdent)

    type F = Record<string, any>
    const tables: RestCache['tables'] = new Map()
    for (const t of await list<F>(TABLES_SQL, [schemas])) {
      const columns = (t.columns as F[]).map((c): [string, Column] => [
        c.f1,
        { name: c.f1, description: c.f2, nullable: c.f3, type: c.f4, nominalType: c.f5, maxLen: c.f6, default: c.f7, enum: c.f8 },
      ])
      const table: Table = {
        schema: t.table_schema, name: t.table_name, description: t.table_description, isView: t.is_view,
        insertable: t.insertable, updatable: t.updatable, deletable: t.deletable, pk: t.pk_cols, columns: new Map(columns),
      }
      tables.set(qiKey(table), table)
    }

    const viewKeys = (await list<F>(VIEW_KEYS_SQL, [schemas, extra])).map((v): ViewKey => ({
      table: { schema: v.table_schema, name: v.table_name },
      view: { schema: v.view_schema, name: v.view_name },
      cons: v.constraint_name,
      type: v.constraint_type,
      cols: (v.column_dependencies as F[]).map((c) => [c.f1, c.f2]),
    }))
    for (const t of tables.values()) {
      if (t.isView) t.pk = viewKeys.filter((k) => k.type === 'p' && same(k.view, t)).flatMap((k) => k.cols.map(([, vs]) => vs[0]))
    }
    const hidden = new Map((await list<F>(HIDDEN_JUNCTIONS_SQL, [schemas])).map((t) => [qiKey({ schema: t.schema, name: t.name }), t.pk as string[]]))
    const pkOf = (table: string): string[] | undefined => tables.get(table)?.pk ?? hidden.get(table)
    const direct = (await list<F>(RELATIONS_SQL)).map((r): Relationship => {
      const cols = (r.cols_and_fcols as F[]).map((c): [string, string] => [c.f1, c.f2])
      return {
        table: { schema: r.table_schema, name: r.table_name },
        foreign: { schema: r.foreign_table_schema, name: r.foreign_table_name },
        isSelf: r.is_self,
        card: r.one_to_one ? { k: 'o2o', cons: r.constraint_name, cols, isParent: false } : { k: 'm2o', cons: r.constraint_name, cols },
        tableIsView: false,
        foreignIsView: false,
      }
    })
    const computed = (await list<F>(COMPUTED_SQL)).map((r): Relationship => ({
      table: { schema: r.rel_table_schema, name: r.rel_table_name },
      foreign: { schema: r.rel_ftable_schema, name: r.rel_ftable_name },
      isSelf: r.is_self,
      card: { k: 'm2o', cons: '', cols: [] },
      tableIsView: false,
      foreignIsView: false,
      fn: { schema: r.schema, name: r.name },
      fnToOne: r.single_row,
    }))

    const routines: RestCache['routines'] = new Map()
    for (const f of await list<F>(FUNCTIONS_SQL, [schemas, HOISTED])) {
      const routine: Routine = {
        oid: f.oid, schema: f.proc_schema, name: f.proc_name, description: f.proc_description,
        params: (f.args as F[]).map((a) => ({ name: a.f1, type: a.f2, typeMaxLen: a.f3, required: a.f4, variadic: a.f5 })),
        setof: f.rettype_is_setof, composite: f.rettype_is_composite, returns: { schema: f.schema, name: f.name },
        volatility: f.provolatile, hasVariadic: f.hasvariadic, isolation: f.transaction_isolation_level,
        settings: (f.kvs as F[]).map((s) => [s.f1, s.f2]),
      }
      const key = qiKey(routine)
      if (!routines.has(key)) routines.set(key, [])
      routines.get(key)!.push(routine)
    }
    for (const fs of routines.values()) fs.sort((a, b) => a.params.length - b.params.length || compare(paramOrder(a), paramOrder(b)))

    const representations = new Map((await list<F>(REPRESENTATIONS_SQL)).map((r) => [`${r.castsource}\0${r.casttarget}`, r.castfunc as string]))

    const handlers: RestCache['handlers'] = new Map()
    const builtin = (media: string, handler: Handler, as = media) => handlers.set(handlerKey(undefined, parseMedia(media)), { handler, media: parseMedia(as) })
    builtin('*/*', { k: 'json' }, 'application/json')
    builtin('application/json', { k: 'json' })
    builtin('text/csv', { k: 'csv' })
    builtin('application/geo+json', { k: 'geojson' })
    for (const h of await list<F>(MEDIA_SQL, [schemas])) {
      const target = h.target_schema === 'pg_catalog' && h.target_name === 'anyelement' ? undefined : { schema: h.target_schema, name: h.target_name }
      handlers.set(handlerKey(target, parseMedia(h.media_type)), {
        handler: { k: 'custom', fn: { schema: h.handler_schema, name: h.handler_name }, target, wire: h.wire },
        media: parseMedia(h.resolved_media_type),
      })
    }
    return { config, roles, tables, relationships: relate(pkOf, direct, computed, viewKeys, config.schemas), routines, representations, handlers }
  })
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const x of items) {
    const k = key(x)
    const group = out.get(k)
    if (group) group.push(x)
    else out.set(k, [x])
  }
  return out
}

const paramOrder = (r: Routine): unknown[] => [r.description ?? '', r.params.map((p) => [p.name, p.type, p.typeMaxLen, p.required, p.variadic])]

/** Orders values as Haskell orders tuples and lists of them. */
function compare(a: unknown, b: unknown): number {
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = compare(a[i], b[i])
      if (c !== 0) return c
    }
    return a.length - b.length
  }
  return (a as string) < (b as string) ? -1 : (a as string) > (b as string) ? 1 : 0
}

/** A key of a table that a view passes on, with the view's names for each of its columns. */
interface ViewKey { table: Qi; view: Qi; cons: string; type: 'p' | 'f' | 'f_ref'; cols: [string, string[]][] }

const swap = (cols: Pairs): Pairs => cols.map(([a, b]) => [b, a])
const CARD_ORDER = { o2m: 0, m2o: 1, o2o: 2, m2m: 3 }
function relOrder(r: Relationship): unknown[] {
  const q = (x: Qi) => [x.schema, x.name]
  if (r.fn) return [1, q(r.fn), q(r.table), q(r.foreign)]
  const c = r.card
  const card = c.k === 'm2m' ? [q(c.junction.table), c.junction.constraint1, c.junction.constraint2, c.junction.source, c.junction.target] : [c.cons, c.cols]
  return [0, q(r.table), q(r.foreign), Number(r.isSelf), CARD_ORDER[c.k], card, Number(r.tableIsView), Number(r.foreignIsView)]
}

/** Every way to embed one exposed relation in another: foreign keys, through views, backwards, through junctions, computed. */
function relate(pkOf: (table: string) => string[] | undefined, direct: Relationship[], computed: Relationship[], viewKeys: ViewKey[], schemas: string[]): RestCache['relationships'] {
  const keyOf = (t: Qi, cons: string, type: string): string => `${qiKey(t)}\0${cons}\0${type}`
  const byKey = groupBy(viewKeys, (k) => keyOf(k.table, k.cons, k.type))
  // a view may hold a key's column more than once: each choice is a key of its own
  const choices = (k: ViewKey): string[][] => k.cols.reduce<string[][]>((acc, [, vs]) => acc.flatMap((a) => vs.map((v) => [...a, v])), [[]])
  const rels = [...direct]
  for (const r of direct) {
    const c = r.card as Extract<Cardinality, { cons: string }>
    const as = (cols: Pairs): Cardinality => ({ ...c, cols })
    const from = (byKey.get(keyOf(r.table, c.cons, 'f')) ?? []).flatMap((k) => choices(k).map((vs) => ({ view: k.view, vs })))
    const to = (byKey.get(keyOf(r.foreign, c.cons, 'f_ref')) ?? []).flatMap((k) => choices(k).map((vs) => ({ view: k.view, vs })))
    for (const f of from) rels.push({ ...r, table: f.view, isSelf: false, card: as(c.cols.map(([, b], i) => [f.vs[i], b])), tableIsView: true })
    for (const t of to) rels.push({ ...r, foreign: t.view, isSelf: false, card: as(c.cols.map(([a], i) => [a, t.vs[i]])), foreignIsView: true })
    for (const f of from) for (const t of to) rels.push({ ...r, table: f.view, foreign: t.view, isSelf: same(f.view, t.view), card: as(c.cols.map((_, i) => [f.vs[i], t.vs[i]])), tableIsView: true, foreignIsView: true })
  }
  const exposed = new Set(schemas)
  // junctions: a table with keys to two others that are both part of its primary key
  const byTable = groupBy(rels.filter((r) => r.card.k === 'm2o'), (r) => qiKey(r.table))
  const m2m: Relationship[] = []
  for (const [junction, keys] of byTable) {
    const pk = new Set(pkOf(junction))
    for (const a of keys) {
      for (const b of keys) {
        const [x, y] = [a.card, b.card] as Extract<Cardinality, { cons: string }>[]
        if (x.cons === y.cons || ![...x.cols, ...y.cols].every(([c]) => pk.has(c))) continue
        m2m.push({
          table: a.foreign, foreign: b.foreign, isSelf: same(a.foreign, b.foreign), tableIsView: a.foreignIsView, foreignIsView: b.foreignIsView,
          card: { k: 'm2m', junction: { table: a.table, constraint1: x.cons, constraint2: y.cons, source: swap(x.cols), target: swap(y.cols) } },
        })
      }
    }
  }
  const all = [...rels, ...m2m]
  for (const r of all.slice()) {
    if (r.card.k === 'm2m') continue
    const cols = swap(r.card.cols)
    const card: Cardinality = r.card.k === 'o2o' ? { k: 'o2o', cons: r.card.cons, cols, isParent: true } : { k: 'o2m', cons: r.card.cons, cols }
    all.push({ table: r.foreign, foreign: r.table, isSelf: r.isSelf, card, tableIsView: r.foreignIsView, foreignIsView: r.tableIsView })
  }
  const overridden = new Set(computed.map((c) => `${qiKey(c.table)}\0${qiKey(c.fn!)}`))
  const out: RestCache['relationships'] = new Map()
  for (const r of [...computed, ...all.filter((x) => !overridden.has(`${qiKey(x.table)}\0${qiKey(x.foreign)}`))]) {
    // only embeds within one exposed schema are ever looked up; for a function, that is the function's own
    if (!exposed.has(r.table.schema) || (r.fn ?? r.foreign).schema !== r.table.schema) continue
    const key = qiKey(r.table)
    if (!out.has(key)) out.set(key, [])
    // a junction out of sight can't be used, but its tables count as related to something: PGRST200 then gives no hint
    if (r.card.k === 'm2m' && !exposed.has(r.card.junction.table.schema)) continue
    out.get(key)!.push(r)
  }
  for (const rs of out.values()) rs.sort((a, b) => compare(relOrder(a), relOrder(b)))
  return out
}
