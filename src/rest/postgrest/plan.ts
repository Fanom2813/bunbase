/**
 * PostgREST's planner (src/PostgREST/Plan.hs): turns a request into a tree of reads, one per embedded relation, with
 * every name resolved against the schema cache. The stages and their order are PostgREST's.
 */
import {
  handlerKey, HANDLER_ANY, isToOne, qiKey, type Column, type Handler, type Param, type Pairs, type Qi, type Relationship, type RestCache,
  type ResolvedHandler, type Routine, type Table,
} from './cache.js'
import { ambiguousRel, ambiguousRpc, mediaTypeError, noColumn, notEmbedded, noRel, noRpc, noTable, RestError } from './errors.js'
import { isPlain, mediaKey, mime, plain, type MediaType } from './media.js'
import { ALL, keepLimitZero, rangePath, restrict, type Aggregate, type At, type Field, type Filter, type JsonOp, type LogicTree, type OrderTerm, type QueryParams, type Range, type SelectItem } from './query.js'
import type { Action, Payload, Prefer } from './request.js'

export const SOURCE = 'pgrst_source'

/** A field with what is known of its type, and the function that converts it (domain representations). */
export interface TypedField {
  name: string
  path: JsonOp[]
  toJson: boolean
  tsVector?: { lang?: string }
  irType: string
  baseType: string
  transform?: string
  default?: string
  /** the whole row, for a count in a spread */
  fullRow?: boolean
}
export interface SelectedField { field: TypedField; agg?: Aggregate; aggCast?: string; cast?: string; alias?: string }
export type Logic =
  | { k: 'tree'; not: boolean; op: 'and' | 'or'; children: Logic[] }
  | { k: 'filter'; field: TypedField; filter: Filter }
  | { k: 'nullEmbed'; not: boolean; name: string }
export type Order = { relation?: string; field: TypedField; dir?: 'asc' | 'desc'; nulls?: 'first' | 'last' }
export interface JoinCondition { left: [Qi, string]; right: [Qi, string] }
export interface SpreadField { name: string; agg?: Aggregate; aggCast?: string; alias?: string }
export type RelSelect =
  | { k: 'embed'; name: string; aggAlias: string; toOne: boolean; empty: boolean }
  | { k: 'spread'; fields: SpreadField[]; aggAlias: string }

export interface ReadPlan {
  select: SelectedField[]
  from: Qi
  fromAlias?: string
  where: Logic[]
  order: Order[]
  range: Range
  name: string
  alias?: string
  aggAlias: string
  hint?: string
  join?: 'left' | 'inner'
  rel?: Relationship
  /** what a computed relationship's function is given a row of */
  relTableAlias?: Qi
  joinConditions: JoinCondition[]
  spread?: { toMany: false } | { toMany: true; extra: { relation?: string; field: SelectedField }[]; order: Order[] }
  relSelect: RelSelect[]
  depth: number
  children: ReadPlan[]
}

export type MutatePlan =
  | { k: 'insert'; into: Qi; columns: TypedField[]; body: string; conflict?: { merge: boolean; columns: string[] }; where: Logic[]; returning: string[]; pk: string[]; defaults: boolean }
  | { k: 'update'; into: Qi; columns: TypedField[]; body: string; where: Logic[]; returning: string[]; defaults: boolean }
  | { k: 'delete'; into: Qi; where: Logic[]; returning: string[] }

/** One value, or several for a variadic parameter. */
export type Args = Map<string, string | string[]>
export interface CallPlan {
  routine: Routine
  /** `null` for a function whose one parameter has no name */
  params: Param[] | null
  args: { form: Args } | { raw: string | Uint8Array }
  filterFields: string[]
  returning: string[]
}

export interface PlanRequest {
  action: Action
  target: Qi
  params: QueryParams
  ranges: Map<string, Range>
  prefer: Prefer
  accepts: MediaType[]
  media: MediaType
  payload?: Payload
  columns: string[]
}
export interface Plan {
  read: ReadPlan
  mutate?: MutatePlan
  call?: CallPlan
  handler: Handler
  media: MediaType
  readOnly: boolean
}

const unknown = (name: string, path: JsonOp[] = []): TypedField => ({ name, path, toJson: false, irType: '', baseType: '' })
const isMutation = (a: Action): boolean => a.k !== 'read' && a.k !== 'call'
const relationName = (p: ReadPlan): string => p.alias ?? p.name

export function plan(cache: RestCache, req: PlanRequest): Plan {
  const { action } = req
  const args = action.k === 'call' ? planCall(cache, req) : null
  const target = args ? { schema: args.routine.schema, name: args.routine.composite ? args.routine.returns.name : args.routine.name } : req.target
  if (!args && !cache.tables.has(qiKey(target))) throw noTable(cache, target)
  const read = planRead(cache, req, target)
  const result: Omit<Plan, 'handler' | 'media'> = { read, readOnly: action.k === 'read' }
  if (args) {
    result.call = { ...args, filterFields: [...new Set(filterFields(read))], returning: neededColumns(read, []) }
    result.readOnly = action.k === 'call' && (action.method !== 'POST' || args.routine.volatility !== 'v')
  } else if (action.k !== 'read') result.mutate = planMutation(cache, req, read)
  const negotiated = negotiate(cache, req, target, read)
  const strict = req.prefer.handling === 'strict'
  if (strict && req.prefer.invalid.length > 0)
    throw new RestError(400, 'PGRST122', 'Invalid preferences given with handling=strict', `Invalid preferences: ${req.prefer.invalid.join(', ')}`)
  if (args && strict && req.prefer.maxAffected !== undefined && !args.routine.setof)
    throw new RestError(400, 'PGRST128', 'Function must return SETOF or TABLE when max-affected preference is used with handling=strict')
  return { ...result, handler: negotiated.handler, media: negotiated.media }
}

// ── functions ──
/** A form's or a query string's values: repeated ones are kept for a variadic parameter only. */
function formArgs(r: Routine, pairs: [string, string][]): Args {
  const out: Args = new Map()
  const variadic = new Set(r.params.filter((p) => p.variadic).map((p) => p.name))
  for (const [k, v] of pairs) {
    if (variadic.has(k)) out.set(k, [...((out.get(k) as string[] | undefined) ?? []), v])
    else out.set(k, v)
  }
  return out
}

function planCall(cache: RestCache, req: PlanRequest): Pick<CallPlan, 'routine' | 'params' | 'args'> {
  const post = req.action.k === 'call' && req.action.method === 'POST'
  const keys = post ? req.columns : [...new Set(req.params.params.map(([k]) => k))].sort()
  const routine = findRoutine(cache, req.target, keys, req.media, post)
  const unnamed = routine.params.length === 1 && routine.params[0].name === ''
  const pairs = post ? req.payload?.form : req.params.params
  return {
    routine,
    params: unnamed ? null : routine.params.filter((p) => keys.includes(p.name)),
    args: pairs ? { form: formArgs(routine, pairs) } : { raw: req.payload?.raw ?? '' },
  }
}

const UNNAMED: Record<string, string[]> = {
  'application/json': ['json', 'jsonb'], 'text/plain': ['text'], 'text/xml': ['xml'], 'application/octet-stream': ['bytea'],
}
/** Overloads are told apart by the names of the arguments given. */
export function findRoutine(cache: RestCache, q: Qi, keys: string[], media: MediaType, post: boolean): Routine {
  const overloads = cache.routines.get(qiKey(q)) ?? []
  const type = media.k === 'plain' ? media.name : ''
  const raw = post && type !== 'application/json' && type in UNNAMED
  const matches = (r: Routine): boolean => {
    if (r.params.length === 0) return keys.length === 0 && !raw
    return keys.every((k) => r.params.some((p) => p.name === k)) && r.params.every((p) => !p.required || keys.includes(p.name))
  }
  const named = overloads.filter(matches)
  const single = overloads.filter((r) => !named.includes(r) && post && r.params.length === 1 && r.params[0].name === '' && UNNAMED[type]?.includes(r.params[0].type))
  const found = named.length > 0 ? named : single
  if (found.length === 0) throw noRpc(cache, q, keys, media, post, overloads)
  if (found.length > 1) throw ambiguousRpc(found)
  return found[0]
}

// ── field types ──
interface Resolver { cache: RestCache; table: Qi }

const ofColumn = (c: Column, tsVector?: TypedField['tsVector']): TypedField => ({
  name: c.name, path: [], toJson: false, tsVector, irType: c.nominalType, baseType: c.type, default: c.default ?? undefined,
})
function typed(r: Resolver, f: Field, tsVector?: TypedField['tsVector']): TypedField {
  const column = r.cache.tables.get(qiKey(r.table))?.columns.get(f.name)
  const t = { ...(column ? ofColumn(column, tsVector) : unknown(f.name)), path: f.path }
  if (t.irType === 'json' || t.irType === 'jsonb') return t
  return { ...t, toJson: true, tsVector: t.baseType === 'tsvector' ? undefined : t.tsVector }
}
/** With the domain's own conversion between the two types, if it has one. */
function converted(r: Resolver, from: string, to: string, f: TypedField): TypedField {
  const transform = r.cache.representations.get(`${from}\0${to}`)
  return transform ? { ...f, irType: from, transform } : f
}
const outputField = (r: Resolver, f: TypedField): TypedField => converted(r, f.irType, 'json', f)
function filterOf(r: Resolver, f: Filter): Logic {
  const t = typed(r, f.field, f.op.k === 'fts' ? { lang: f.op.lang } : undefined)
  return { k: 'filter', field: converted(r, 'text', t.irType, t), filter: f }
}
const logicOf = (r: Resolver, t: LogicTree): Logic =>
  'filter' in t ? filterOf(r, t.filter) : { k: 'tree', not: t.not, op: t.op, children: t.children.map((c) => logicOf(r, c)) }

// ── reads ──
function planRead(cache: RestCache, req: PlanRequest, target: Qi): ReadPlan {
  const { params, action } = req
  const root = node(target, target.name, 0)
  fill(cache, root, params.select)

  // the last one first, as PostgREST folds: each also moves the relation it is about to the front
  const each = <T>(all: At<T>[], apply: (p: ReadPlan, v: T) => void): void => {
    for (let i = all.length - 1; i >= 0; i--) {
      const [path, value] = all[i]
      apply(nodeAt(root, path), value)
    }
  }
  const mutation = isMutation(action)
  const embedded = <T>(all: At<T>[]): At<T>[] => (mutation ? all.filter(([path]) => path.length > 0) : all)
  each(embedded(params.filters), (p, f) => p.where.unshift(filterOf({ cache, table: p.from }, f)))
  each(params.order, (p, terms) => (p.order = terms.map((t) => orderOf({ cache, table: target }, t))))
  if (!mutation) {
    if (req.ranges.size === 1 && req.ranges.has('limit')) root.range = req.ranges.get('limit')!
    else each([...req.ranges].map(([key, r]): At<Range> => [rangePath(key), r]), (p, r) => (p.range = r))
  }
  each(embedded(params.logic), (p, t) => p.where.unshift(logicOf({ cache, table: p.from }, t)))

  if (action.k !== 'read') {
    root.fromAlias = root.from.name
    root.from = { schema: '', name: SOURCE }
  }
  const embeddedRelations = root.children.length > 0
  if (embeddedRelations) addRelationships(cache, target.schema, root)
  expandStars(cache, target.schema, root, false)
  walk(root, addAliases)
  walk(root, relatedOrders)
  if (embeddedRelations) {
    walk(root, nullEmbeds)
    walkUp(root, (p) => (p.relSelect = p.children.map(relSelectOf)))
  }
  if (!cache.config.aggregates) {
    walk(root, (p) => {
      if (p.select.some((s) => s.agg)) throw new RestError(400, 'PGRST123', 'Use of aggregate functions is not allowed')
    })
  }
  if (embeddedRelations) {
    hoistAggregates(root)
    walk(root, toManyOrders)
  }
  if (!mutation) walk(root, (p) => (p.range = keepLimitZero(p.range, restrict(p.range, cache.config.maxRows))))
  return root
}

const node = (from: Qi, name: string, depth: number): ReadPlan => ({
  select: [], from, where: [], order: [], range: ALL, name, aggAlias: '', joinConditions: [], relSelect: [], depth, children: [],
})
function walk(p: ReadPlan, f: (p: ReadPlan) => void): void {
  f(p)
  for (const c of p.children) walk(c, f)
}
function walkUp(p: ReadPlan, f: (p: ReadPlan) => void): void {
  for (const c of p.children) walkUp(c, f)
  f(p)
}

function fill(cache: RestCache, p: ReadPlan, items: SelectItem[]): void {
  for (const i of items) {
    if (i.kind === 'field') {
      const r = { cache, table: p.from }
      p.select.push({ field: outputField(r, typed(r, i.field)), agg: i.agg, aggCast: i.aggCast, cast: i.cast, alias: i.alias })
      continue
    }
    const child = node({ schema: p.from.schema, name: i.name }, i.name, p.depth + 1)
    Object.assign(child, { hint: i.hint, join: i.join, alias: i.alias, spread: i.spread ? { toMany: false } : undefined })
    fill(cache, child, i.children)
    p.children.push(child)
  }
}

function nodeAt(p: ReadPlan, path: string[]): ReadPlan {
  for (const name of path) {
    const at = p.children.findIndex((c) => c.name === name || c.alias === name)
    if (at === -1) throw notEmbedded(name)
    const [child] = p.children.splice(at, 1)
    p.children.unshift(child)
    p = child
  }
  return p
}
const orderOf = (r: Resolver, t: OrderTerm): Order =>
  t.relation === undefined ? { field: typed(r, t.field), dir: t.dir, nulls: t.nulls } : { relation: t.relation, field: unknown(t.field.name, t.field.path), dir: t.dir, nulls: t.nulls }

// ── embedding ──
function addRelationships(cache: RestCache, schema: string, parent: ReadPlan): void {
  // (the root of a write or call reads from its result, under the name of the table)
  const origin = parent.depth === 0 ? (parent.fromAlias ?? parent.from.name) : parent.from.name
  for (const p of parent.children) {
    const rel = findRelationship(cache, schema, origin, p.name, p.hint)
    const alias = `${rel.foreign.name}_${p.depth}`
    p.from = rel.foreign
    p.rel = rel
    p.aggAlias = `${rel.table.name}_${relationName(p)}_${p.depth}`
    if (p.spread && !isToOne(rel)) p.spread = { toMany: true, extra: [], order: [] }
    if (rel.fn) p.relTableAlias = parent.fromAlias === undefined ? rel.table : { schema: '', name: parent.fromAlias }
    else p.joinConditions = joinConditions(rel, rel.card.k === 'm2m' ? undefined : alias, parent.fromAlias)
    // a many-to-many joins its tables by name
    if (rel.fn || rel.card.k !== 'm2m') p.fromAlias = alias
    addRelationships(cache, schema, p)
  }
}

function joinConditions(rel: Relationship, alias: string | undefined, parentAlias: string | undefined): JoinCondition[] {
  const { schema } = rel.table
  const side = (as: string | undefined, name: string): Qi => (as === undefined ? { schema, name } : { schema: '', name: as })
  const on = (parent: string | undefined, child: string | undefined, table: string, other: string, cols: Pairs): JoinCondition[] =>
    cols.map(([c, fc]) => ({ left: [side(child, other), fc], right: [side(parent, table), c] }))
  const [table, foreign] = [rel.table.name, rel.foreign.name]
  if (rel.card.k !== 'm2m') return on(parentAlias, alias, table, foreign, rel.card.cols)
  const j = rel.card.junction
  return [...on(undefined, undefined, foreign, j.table.name, j.target), ...on(parentAlias, alias, table, j.table.name, j.source)]
}

function findRelationship(cache: RestCache, schema: string, origin: string, target: string, hint?: string): Relationship {
  const found = (cache.relationships.get(`${schema}\0${origin}`) ?? []).filter((r) => {
    if (r.fn) return target === r.fn.name
    const c = r.card
    const one = c.k !== 'm2m' && c.cols.length === 1 ? c.cols[0] : undefined
    const byTable = target === r.foreign.name
    if (r.isSelf) {
      if (hint !== undefined) return byTable && c.k === 'o2m' && one?.[1] === hint
      return (byTable && c.k === 'o2m') || (c.k === 'm2o' && one?.[0] === target)
    }
    if (hint === undefined) return byTable || (!r.foreignIsView && c.k !== 'm2m' && (c.cons === target || one?.[0] === target))
    return byTable && (c.k === 'm2m' ? c.junction.table.name === hint : c.cons === hint || one?.[0] === hint || one?.[1] === hint)
  })
  if (found.length === 0) throw noRel(cache, schema, origin, target, hint)
  if (found.length > 1) throw ambiguousRel(origin, target, found)
  return found[0]
}

/** `*` becomes the columns by name where they are converted, grouped by, or aggregated one by one. */
function expandStars(cache: RestCache, schema: string, p: ReadPlan, inherited: boolean): void {
  const aggregated = inherited || p.select.some((s) => s.agg) || p.spread?.toMany === true
  const isStar = (s: SelectedField): boolean => s.field.name === '*' && (!s.agg || (!!p.spread && s.agg === 'count'))
  if (p.select.some(isStar)) {
    const table = p.from.name === SOURCE && p.from.schema === '' ? { schema, name: p.fromAlias! } : p.from
    const columns = [...(cache.tables.get(qiKey(table))?.columns.values() ?? [])]
    if (aggregated || columns.some((c) => cache.representations.has(`${c.nominalType}\0json`))) {
      p.select = p.select.flatMap((s) => {
        if (!isStar(s) || s.field.path.length > 0) return [s]
        if (s.agg) return [{ ...s, field: { ...s.field, fullRow: true } }]
        return columns.map((c) => ({ ...s, field: outputField({ cache, table }, ofColumn(c)) }))
      })
    }
  }
  for (const c of p.children) expandStars(cache, schema, c, aggregated)
}

/** A JSON path is named after its last key, a converted column after itself, an aggregate in a spread after its function. */
function addAliases(p: ReadPlan): void {
  for (const s of p.select) {
    if (s.alias !== undefined) continue
    if (s.agg) {
      if (p.spread) s.alias = s.agg
    } else if (s.field.path.length > 0) s.alias = s.field.path.findLast((o) => o.key !== undefined)?.key ?? s.field.name
    else if (s.field.transform) s.alias = s.field.name
  }
}

function relatedOrders(p: ReadPlan): void {
  for (const o of p.order) {
    if (o.relation === undefined) continue
    const child = p.children.find((c) => relationName(c) === o.relation)
    if (!child) throw notEmbedded(o.relation)
    if (!isToOne(child.rel!))
      throw new RestError(400, 'PGRST118', `A related order on '${relationName(child)}' is not possible`, `'${p.from.name}' and '${relationName(child)}' do not form a many-to-one or one-to-one relationship`)
    o.relation = child.aggAlias
  }
}

/** `?clients=not.is.null`: on an embedded relation, whether there is one. */
function nullEmbeds(p: ReadPlan): void {
  const convert = (l: Logic): Logic => {
    if (l.k === 'tree') return { ...l, children: l.children.map(convert) }
    if (l.k !== 'filter' || l.field.path.length > 0 || l.filter.op.k !== 'is' || l.filter.op.val !== 'null') return l
    const child = p.children.find((c) => relationName(c) === l.field.name)
    return child ? { k: 'nullEmbed', not: l.filter.not, name: child.aggAlias } : l
  }
  p.where = p.where.map(convert)
}

function relSelectOf(p: ReadPlan): RelSelect {
  if (p.spread) {
    const own = p.select.map((s): SpreadField => ({ name: s.alias ?? s.field.name }))
    return { k: 'spread', aggAlias: p.aggAlias, fields: [...own, ...p.relSelect.flatMap((r): SpreadField[] => (r.k === 'spread' ? r.fields.map((f) => ({ ...f })) : [{ name: r.name }]))] }
  }
  const empty = (x: ReadPlan): boolean => x.select.length === 0 && x.children.every(empty)
  return { k: 'embed', name: relationName(p), aggAlias: p.aggAlias, toOne: isToOne(p.rel!), empty: empty(p) }
}

/** An aggregate in a to-one spread belongs to the row it is spread into: move it up to there. */
type Hoisted = { alias: string; name: string; agg: Aggregate; aggCast?: string; as?: string }
function hoistAggregates(p: ReadPlan): Hoisted[] {
  const below = p.children.flatMap(hoistAggregates)
  const spreads = p.spread?.toMany === false
  const mine: Hoisted[] = []
  if (spreads) {
    for (const s of p.select) {
      if (!s.agg) continue
      mine.push({ alias: p.aggAlias, name: s.alias ?? s.field.name, agg: s.agg, aggCast: s.aggCast, as: s.alias })
      s.agg = s.aggCast = undefined
    }
    return [...mine, ...below.map((h) => ({ ...h, alias: p.aggAlias }))]
  }
  for (const r of p.relSelect) {
    if (r.k !== 'spread') continue
    for (const f of r.fields) {
      const h = below.find((x) => x.alias === r.aggAlias && x.name === f.name)
      if (h) Object.assign(f, { agg: h.agg, aggCast: h.aggCast, alias: h.as })
    }
  }
  return []
}

/** The rows of a to-many spread are ordered when they are put into arrays, so what they are ordered by has to be selected. */
function toManyOrders(p: ReadPlan): void {
  if (!p.spread?.toMany) return
  if (p.select.some((s) => s.agg) || p.relSelect.some((r) => r.k === 'spread' && r.fields.some((f) => f.agg)))
    throw new RestError(400, 'PGRST127', 'Feature not implemented', 'Aggregates are not implemented for one-to-many or many-to-many spreads.')
  for (const [i, o] of p.order.entries()) {
    const alias = `${p.aggAlias}_${o.field.name}_${i + 1}`
    p.spread.extra.push({ relation: o.relation, field: { field: o.field, alias } })
    p.spread.order.push({ field: unknown(alias), dir: o.dir, nulls: o.nulls })
  }
  p.order = []
}

function filterFields(p: ReadPlan): string[] {
  const names = (l: Logic): string[] => (l.k === 'tree' ? l.children.flatMap(names) : [l.k === 'filter' ? l.field.name : l.name])
  return [...p.where.flatMap(names), ...p.children.flatMap(filterFields)]
}

/** What a write or call has to give back so that the read of its result finds every column. */
function neededColumns(p: ReadPlan, pk: string[]): string[] {
  const names = p.select.map((s) => s.field.name)
  if (names.includes('*') || p.children.some((c) => c.rel?.fn)) return ['*']
  const keys = p.children.flatMap((c) => (c.rel!.card.k === 'm2m' ? c.rel!.card.junction.source : c.rel!.card.cols).map(([own]) => own))
  return [...new Set([...names, ...keys, ...pk])].sort()
}

// ── writes ──
function planMutation(cache: RestCache, req: PlanRequest, read: ReadPlan): MutatePlan {
  const { action, params, prefer } = req
  const into = req.target
  const table = cache.tables.get(qiKey(into))!
  const returning = prefer.return === undefined || prefer.return === 'minimal' ? [] : neededColumns(read, table.pk)
  const r = { cache, table: into }
  const own = params.filters.filter(([path]) => path.length === 0).map(([, f]) => f)
  const where = [...own.map((f) => filterOf(r, f)), ...params.logic.map(([, t]) => logicOf(r, t))]
  if (action.k === 'delete') return { k: 'delete', into, where, returning }
  const upsert = action.k === 'upsert'
  if (upsert) {
    const byKey = own.every((f) => !f.not && f.op.k === 'quant' && f.op.op === 'eq' && f.op.quant === undefined)
    const names = params.filterNames
    if (params.logic.length > 0 || table.pk.length === 0 || names.size !== new Set(table.pk).size || !table.pk.every((c) => names.has(c)) || !byKey)
      throw new RestError(405, 'PGRST105', "Filters must include all and only primary key columns with 'eq' operators")
  }
  const columns = req.columns.map((name) => columnField(r, table, name))
  const body = req.payload!.raw as string
  const defaults = prefer.missing === 'default'
  if (action.k === 'update') return { k: 'update', into, columns, body, where, returning, defaults }
  if (upsert) return { k: 'insert', into, columns, body, conflict: { merge: true, columns: table.pk }, where, returning, pk: [], defaults: false }
  const conflict = prefer.resolution && { merge: prefer.resolution === 'merge-duplicates', columns: params.onConflict ?? table.pk }
  return { k: 'insert', into, columns, body, conflict, where: [], returning, pk: table.pk, defaults }
}
function columnField(r: Resolver, table: Table, name: string): TypedField {
  const column = table.columns.get(name)
  if (!column) throw noColumn(table.name, name)
  const f = ofColumn(column)
  return converted(r, 'json', f.irType, f)
}

// ── the answer's format ──
function negotiate(cache: RestCache, req: PlanRequest, target: Qi, read: ReadPlan): ResolvedHandler {
  const wholeRow = read.children.length === 0 && read.select.length === 1 && read.select[0].field.name === '*'
  const lookup = (m: MediaType): ResolvedHandler | undefined =>
    (wholeRow ? (cache.handlers.get(handlerKey(target, plain('*/*'))) ?? cache.handlers.get(handlerKey(target, m))) : undefined) ??
    cache.handlers.get(`${HANDLER_ANY}\0${mediaKey(m)}`)
  const match = (m: MediaType): ResolvedHandler | undefined => {
    if (m.k === 'object') return { handler: { k: 'single', strip: m.strip }, media: m }
    if (m.k === 'arrayStrip') return { handler: { k: 'arrayStrip' }, media: m }
    if (m.k === 'plain') return lookup(m)
    if (!cache.config.plan) return undefined
    const of = m.of.k === 'plan' ? undefined : match(m.of)
    return of && { handler: of.handler, media: m }
  }
  const { action } = req
  for (const m of req.accepts) {
    const found = match(m)
    if (!found) continue
    const bare = isMutation(action) ? req.prefer.return !== 'representation' : (action.k === 'read' && action.head) || (action.k === 'call' && action.method === 'HEAD')
    return bare ? { handler: { k: 'none' }, media: found.media } : found
  }
  throw mediaTypeError(req.accepts.map(mime))
}
export const acceptsOpenApi = (accepts: MediaType[]): boolean => accepts.some((m) => ['application/openapi+json', 'application/json', '*/*'].some((n) => isPlain(m, n)))
