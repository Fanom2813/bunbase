/**
 * PostgREST's SQL (src/PostgREST/Query/*.hs) for a plan. Values are written in as literals of unknown type, which
 * Postgres reads as it does untyped parameters; so a whole request goes out as one message.
 */
import { escapedLiteral } from '../../db/literals.js'
import { quoteIdent as ident, quoteQi, type Handler, type Qi, type Routine } from './cache.js'
import { RestError } from './errors.js'
import type { MediaType } from './media.js'
import { SOURCE, type Args, type CallPlan, type Logic, type MutatePlan, type Order, type Plan, type ReadPlan, type RelSelect, type SelectedField, type SpreadField, type TypedField } from './plan.js'
import { isAll, rangeLimit, type JsonOp, type Range } from './query.js'
import type { Prefer } from './request.js'

export function lit(value: string): string {
  // a NUL would end the message early; Postgres says this of a bound one
  if (value.includes('\0')) throw new RestError(400, '22021', 'invalid byte sequence for encoding "UTF8": 0x00')
  return escapedLiteral(value)
}
const alias = (name: string): Qi => ({ schema: '', name })
const setting = (name: string): string => `nullif(current_setting('${name}', true), '')`

// ── fields ──
const column = (table: Qi, name: string): string => `${quoteQi(table)}.${name === '*' ? '*' : ident(name)}`
const jsonPath = (path: JsonOp[]): string => path.map((o) => (o.text ? '->>' : '->') + (o.idx === undefined ? lit(o.key!) : `${lit(o.idx)}::int`)).join('')
const language = (lang?: string): string => (lang === undefined ? '' : `${lit(lang)}, `)
function field(table: Qi, f: TypedField): string {
  let sql = f.fullRow ? ident(table.name) : column(table, f.name)
  if (!f.fullRow && f.path.length > 0) sql = (f.toJson ? `to_jsonb(${sql})` : sql) + jsonPath(f.path)
  return f.tsVector ? `to_tsvector(${language(f.tsVector.lang)}${sql})` : sql
}
const cast = (sql: string, type?: string): string => (type === undefined ? sql : `CAST( ${sql} AS ${type} )`)
const aggregated = (sql: string, s: { agg?: string; aggCast?: string }): string => (s.agg ? cast(`${s.agg.toUpperCase()}(${sql})`, s.aggCast) : sql)
const as = (name?: string): string => (name === undefined ? '' : ` AS ${ident(name)}`)
function selected(table: Qi, s: SelectedField): string {
  const f = field(table, s.field)
  return aggregated(cast(s.field.transform ? `${s.field.transform}(${f})` : f, s.cast), s) + as(s.alias)
}
const spreadName = (from: string, f: SpreadField): string => column(alias(from), f.name)

// ── filters ──
const OPERATORS: Record<string, string> = {
  neq: '<>', cs: '@>', cd: '<@', ov: '&&', sl: '<<', sr: '>>', nxr: '&<', nxl: '&>', adj: '-|-',
  eq: '=', gte: '>=', gt: '>', lte: '<=', lt: '<', like: 'like', ilike: 'ilike', match: '~', imatch: '~*',
  fts: '@@ to_tsquery', plfts: '@@ plainto_tsquery', phfts: '@@ phraseto_tsquery', wfts: '@@ websearch_to_tsquery',
}
const arrayLiteral = (vals: string[]): string => `{${vals.map((v) => `"${v.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`).join(',')}}`

function condition(table: Qi, f: TypedField, not: boolean, op: Extract<Logic, { k: 'filter' }>['filter']['op']): string {
  const value = (v: string): string => (f.transform ? `${f.transform}(${lit(v)})` : lit(v))
  const test = (): string => {
    switch (op.k) {
      case 'op': return `${OPERATORS[op.op]} ${value(op.val)}`
      case 'quant': {
        const v = op.op === 'like' || op.op === 'ilike' ? lit(op.val.replaceAll('*', '%')) : value(op.val)
        return `${OPERATORS[op.op]} ${op.quant ? `${op.quant.toUpperCase()}(${v})` : v}`
      }
      case 'is': return `IS ${op.val.replace('_', ' ').toUpperCase()}`
      case 'distinct': return `IS DISTINCT FROM ${lit(op.val)}`
      case 'in': {
        if (op.vals.length === 1 && op.vals[0] === '') return `= ANY('{}')`
        const list = lit(arrayLiteral(op.vals))
        return `= ANY (${f.transform ? `(SELECT ${f.transform}(unnest(${list}::text[])))` : list})`
      }
      case 'fts': return `${OPERATORS[op.op]}(${language(op.lang)}${lit(op.val)})`
    }
  }
  return `${not ? 'NOT ' : ''}${field(table, f)} ${test()}`
}
function logic(table: Qi, l: Logic, nullEmbed = (e: Extract<Logic, { k: 'nullEmbed' }>) => `${ident(e.name)} IS ${e.not ? '' : 'NOT '}DISTINCT FROM NULL`): string {
  if (l.k === 'nullEmbed') return nullEmbed(l)
  if (l.k === 'filter') return condition(table, l.field, l.filter.not, l.filter.op)
  return `${l.not ? 'NOT ' : ''}(${l.children.map((c) => logic(table, c, nullEmbed)).join(l.op === 'and' ? ' AND ' : ' OR ')})`
}
const whereAll = (parts: string[]): string => (parts.length > 0 ? ` WHERE ${parts.join(' AND ')}` : '')

const orderBy = (table: Qi, order: Order[]): string =>
  order.length === 0
    ? ''
    : ` ORDER BY ${order
        .map((o) => field(o.relation === undefined ? table : alias(o.relation), o.field) + (o.dir ? ` ${o.dir.toUpperCase()}` : '') + (o.nulls ? ` NULLS ${o.nulls.toUpperCase()}` : ''))
        .join(', ')}`
const limitOffset = (r: Range): string => (isAll(r) ? '' : ` LIMIT ${rangeLimit(r) ?? 'ALL'} OFFSET ${r.lo}`)

// ── reads ──
const nameOf = (p: ReadPlan): Qi => (p.fromAlias !== undefined ? alias(p.fromAlias) : p.rel?.fn ? alias(p.rel.fn.name) : p.from)
function from(p: ReadPlan): string {
  const { rel } = p
  const source = rel?.fn ? `${quoteQi(rel.fn)}(${ident(p.relTableAlias!.name)}::${quoteQi(rel.table)})` : quoteQi(p.from)
  return ` FROM ${source}${as(p.fromAlias)}${rel && !rel.fn && rel.card.k === 'm2m' ? `, ${quoteQi(rel.card.junction.table)}` : ''}`
}
const joinsOn = (p: ReadPlan): string[] => p.joinConditions.map((c) => `${column(...c.left)} = ${column(...c.right)}`)

export function readQuery(p: ReadPlan): string {
  const table = nameOf(p)
  const columns = p.select.length === 0 && p.children.length === 0 ? [`${quoteQi(table)}.*`] : p.select.map((s) => selected(table, s))
  if (p.spread?.toMany) {
    for (const e of p.spread.extra) columns.push(selected(e.relation === undefined ? table : alias(e.relation), e.field))
  }
  for (const r of p.relSelect) {
    for (const column of relationSelected(r)) columns.push(column)
  }
  let joins = ''
  for (const r of p.relSelect) joins += join(r, p.children.find((c) => c.aggAlias === r.aggAlias)!)
  const predicates = p.where.map((l) => logic(table, l))
  if (p.joinConditions.length) predicates.push(...joinsOn(p))
  return `SELECT ${columns.join(', ')}${from(p)}${joins}${whereAll(predicates)}${groupBy(table, p)}${orderBy(table, p.order)}${limitOffset(p.range)}`
}
function relationSelected(r: RelSelect): string[] {
  const name = ident(r.aggAlias)
  if (r.k === 'spread') return r.fields.map((f) => aggregated(spreadName(r.aggAlias, f), f) + as(f.alias))
  if (r.empty) return []
  return [r.toOne ? `row_to_json(${name}.*)::jsonb AS ${ident(r.name)}` : `COALESCE( ${name}.${name}, '[]') AS ${ident(r.name)}`]
}
function join(r: RelSelect, p: ReadPlan): string {
  const name = ident(r.aggAlias)
  const inner = p.join === 'inner'
  const lateral = (sub: string, on: string): string => ` ${inner ? 'INNER' : 'LEFT'} JOIN LATERAL ( ${sub} ) AS ${name} ON ${on}`
  const rows = readQuery(p)
  if (r.k === 'embed' ? r.toOne : !p.spread?.toMany) return lateral(rows, 'TRUE')
  const order = p.spread?.toMany ? orderBy(alias(r.aggAlias), p.spread.order) : ''
  const spread = r.k === 'spread' ? r.fields.map((f) => `, COALESCE(json_agg(${spreadName(r.aggAlias, f)}${order}),'[]')::jsonb AS ${ident(f.alias ?? f.name)}`).join('') : ''
  return lateral(`SELECT json_agg(${name})::jsonb AS ${name}${spread} FROM (${rows} ) AS ${name}`, inner ? `${name} IS NOT NULL` : 'TRUE')
}
function groupBy(table: Qi, p: ReadPlan): string {
  if (!p.select.some((s) => s.agg) && !p.relSelect.some((r) => r.k === 'spread' && r.fields.some((f) => f.agg))) return ''
  const terms = [
    ...p.select.filter((s) => !s.agg).map((s) => (s.alias === undefined ? field(table, s.field) : ident(s.alias))),
    ...p.relSelect.flatMap((r) => (r.k === 'embed' ? [ident(r.name)] : r.fields.filter((f) => !f.agg).map((f) => `${ident(r.aggAlias)}.${ident(f.alias ?? f.name)}`))),
  ]
  return terms.length > 0 ? ` GROUP BY ${terms.join(', ')}` : ''
}

/** Rows to count: no limit, no columns, and an inner join only as a test. */
export function countQuery(p: ReadPlan): string {
  const table = nameOf(p)
  const nullEmbed = (e: Extract<Logic, { k: 'nullEmbed' }>): string => `${e.not ? '' : 'NOT '}EXISTS (${countQuery(p.children.find((c) => c.aggAlias === e.name)!)})`
  const inner = p.children.filter((c) => c.join === 'inner').map((c) => `EXISTS (${countQuery(c)})`)
  return `SELECT 1${from(p)}${whereAll([...p.where.map((l) => logic(table, l, nullEmbed)), ...joinsOn(p), ...inner])}`
}

// ── writes ──
const returning = (into: Qi, columns: string[]): string => ` RETURNING ${columns.length === 0 ? '1' : columns.map((c) => column(into, c)).join(', ')}`
/** Counts the rows written and, by taking one off for each that existed, those inserted. Always true. */
const countInserted = (add: boolean): string =>
  `set_config('pgrst.inserted', (coalesce(${setting('pgrst.inserted')}::int, 0) ${add ? '+' : '-'} 1)::text, true) <> '${add ? '0' : '-1'}'`

export function mutateQuery(m: MutatePlan): string {
  const into = quoteQi(m.into)
  const where = m.k === 'insert' ? '' : whereAll(m.where.map((l) => logic(m.into, l)))
  if (m.k === 'delete') return `DELETE FROM ${into}${where}${returning(m.into, m.returning)}`
  if (m.k === 'update') {
    // nothing to set: no rows, but with the columns a select may ask for
    if (m.columns.length === 0) return `SELECT ${m.returning.length === 0 ? 'NULL' : m.returning.map((c) => column(alias(m.into.name), c)).join(', ')} FROM ${into} WHERE false`
    const set = m.columns.map((c) => {
      const name = ident(c.name)
      return `${name} = "pgrst_body".${name}`
    }).join(', ')
    return `UPDATE ${into} SET ${set} ${fromJson(m.body, m.columns, m.defaults, { limitOne: false })}${where}${returning(m.into, m.returning)}`
  }
  const names = m.columns.map((c) => ident(c.name))
  const put = m.where.length > 0
  const merge = m.conflict?.merge === true
  const counted = put ? ` WHERE ${countInserted(true)} AND ${m.where.map((l) => logic(alias('pgrst_body'), l)).join(' AND ')}` : merge ? ` WHERE ${countInserted(true)}` : ''
  let conflict = ''
  if (m.conflict && m.conflict.columns.length > 0) {
    const update = names.map((n) => `${n} = EXCLUDED.${n}`).join(', ')
    conflict = ` ON CONFLICT(${m.conflict.columns.map(ident).join(', ')}) DO ${merge && names.length > 0 ? `UPDATE SET ${update} WHERE ${countInserted(false)}` : 'NOTHING'}`
  }
  const values = `SELECT ${names.map((n) => `"pgrst_body".${n}`).join(', ')} ${fromJson(m.body, m.columns, m.defaults, { limitOne: false })}`
  return `INSERT INTO ${into}${names.length > 0 ? `(${names.join(', ')})` : ''} ${values}${counted}${conflict}${returning(m.into, m.returning)}`
}

/** `FROM` the JSON body, as rows of typed columns called pgrst_body. */
function fromJson(body: string, fields: Pick<TypedField, 'name' | 'irType' | 'transform' | 'default'>[], defaults: boolean, o: { limitOne: boolean }): string {
  const isObject = /^[ \t\n\r]*\{/.test(body)
  let filled = ''
  if (defaults) {
    const withDefault = fields.filter((f) => f.default !== undefined).map((f) => `${lit(f.name)}, ${f.default}`)
    const row = `jsonb_build_object(${withDefault.join(',')})`
    filled = isObject
      ? `LATERAL (SELECT ${row} || pgrst_payload.json_data AS val) pgrst_json_defs, `
      : `LATERAL (SELECT jsonb_agg(${row} || elem) AS val from jsonb_array_elements(pgrst_payload.json_data) elem) pgrst_json_defs, `
  }
  const value = defaults ? 'pgrst_json_defs.val' : 'pgrst_payload.json_data'
  const type = defaults ? 'jsonb' : 'json'
  const parsed = fields.map((f) => (f.transform ? `${f.transform}(${ident(f.name)}) AS ${ident(f.name)}` : ident(f.name))).join(', ')
  const source =
    fields.length > 0
      ? `${type}_to_record${isObject ? '' : 'set'}(${value}) AS _(${fields.map((f) => `${ident(f.name)} ${f.irType}`).join(', ')})${o.limitOne ? ' LIMIT 1' : ''}`
      : isObject
        ? '(values(1)) _' // `{}` is one row
        : `${type}_array_elements(${value}) _`
  return `FROM (SELECT ${lit(body)}::${type} AS json_data) pgrst_payload, ${filled}LATERAL (SELECT ${parsed} FROM ${source}) pgrst_body`
}

// ── calls ──
const isScalar = (r: Routine): boolean => !r.composite
function callQuery(c: CallPlan): string {
  const r = c.routine
  const columns = c.returning.length === 0 ? '*' : c.returning.includes('*') ? '"pgrst_call".*' : [...new Set([...c.returning, ...c.filterFields])].sort().map((n) => `"pgrst_call".${ident(n)}`).join(', ')
  const call = (args: string): string => (isScalar(r) ? `(SELECT ${quoteQi(r)}(${args}) pgrst_scalar) pgrst_call` : `${quoteQi(r)}(${args}) pgrst_call`)
  const select = `SELECT ${isScalar(r) ? 'pgrst_call.pgrst_scalar' : columns} `
  if (c.params === null) {
    const { type } = r.params[0]
    const raw = 'form' in c.args ? JSON.stringify(Object.fromEntries(c.args.form)) : c.args.raw
    const bytes = typeof raw === 'string' ? Buffer.from(raw) : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
    return `${select}FROM ${call(type === 'bytea' ? `'\\x${bytes.toString('hex')}'::bytea` : `${lit(bytes.toString())}::${type}`)}`
  }
  if (c.params.length === 0) return `${select}FROM ${call('')}`
  const named = (value: (name: string, type: string) => string): string =>
    c.params!.map((p) => `${p.variadic ? 'VARIADIC ' : ''}${ident(p.name)} := ${value(p.name, p.typeMaxLen)}`).join(', ')
  if ('form' in c.args) return `${select}FROM ${call(named(formValue(c.args.form)))}`
  const fields = c.params.map((p) => ({ name: p.name, irType: p.typeMaxLen }))
  return `${select}${fromJson(c.args.raw as string, fields, false, { limitOne: true })}, LATERAL ${call(named((name) => `pgrst_body.${ident(name)}`))}`
}
const formValue = (args: Args) => (name: string, type: string): string => {
  const v = args.get(name)
  return `${v === undefined ? 'NULL' : typeof v === 'string' ? lit(v) : `${lit(arrayLiteral(v))}::text[]`}::${type}`
}

// ── the answer ──
const CSV = `(SELECT coalesce(string_agg(a.k, ','), '')  FROM (    SELECT json_object_keys(r)::text as k    FROM (       SELECT row_to_json(hh) as r from ${SOURCE} as hh limit 1    ) s  ) a) || E'\\n' || coalesce(string_agg(substring(_postgrest_t::text, 2, length(_postgrest_t::text) - 2), E'\\n'), '')`
function body(h: Handler, r?: Routine): string {
  const scalar = r !== undefined && !r.composite
  const json = (strip: boolean, single: boolean): string => {
    const agg = `json_agg(_postgrest_t${scalar && (!single || !r.setof) ? '.pgrst_scalar' : ''})${single ? '->0' : ''}`
    return `coalesce(${strip ? `json_strip_nulls(${agg})` : agg}, '${single ? 'null' : '[]'}')`
  }
  switch (h.k) {
    case 'none': return `''::text`
    case 'json': case 'arrayStrip': return json(h.k === 'arrayStrip', r !== undefined && !r.setof)
    case 'single': return json(h.strip, true)
    case 'geojson': return `json_build_object('type', 'FeatureCollection', 'features', coalesce(json_agg(ST_AsGeoJSON(_postgrest_t)::json), '[]'))`
    case 'csv': return CSV
    case 'custom': return `${quoteQi(h.fn)}(_postgrest_t${scalar && !r.setof ? '.pgrst_scalar' : h.target ? `::${quoteQi(h.target)}` : ''})`
  }
}

const explain = (m: MediaType, sql: string): string => (m.k === 'plan' ? `EXPLAIN (${[`FORMAT ${m.format.toUpperCase()}`, ...m.options.map((o) => o.toUpperCase())].join(', ')}) ${sql}` : sql)
export const explainCount = (p: ReadPlan): string => `EXPLAIN (FORMAT JSON) ${countQuery(p)}`

/** What the answer's one row may hold. `page` is always the first. */
export type AnswerColumn = 'page' | 'body' | 'headers' | 'status' | 'total' | 'location' | 'inserted'
export interface MainQuery { sql: string; columns: AnswerColumn[] }

/**
 * One row: rows in the page, body, headers and status set by SQL (empty when not set), and only where the request has
 * them the total, the Location and the rows inserted. Postgres plans this anew each time, so what is not needed is left out.
 */
export function mainQuery(p: Plan, prefer: Prefer, maxRows?: number): MainQuery {
  const answer = (ctes: string[], from: string, page: string, o: { total?: string; location?: string; inserted?: string } = {}): MainQuery => {
    const values: [AnswerColumn, string][] = [
      ['page', `${page} AS page_total`],
      ['body', `${body(p.handler, p.call?.routine)} AS body`],
      ['headers', `current_setting('response.headers', true) AS response_headers`],
      ['status', `current_setting('response.status', true) AS response_status`],
    ]
    if (o.total) values.push(['total', `${o.total} AS total_result_set`])
    if (o.location) values.push(['location', `${o.location} AS header`])
    if (o.inserted) values.push(['inserted', `${o.inserted} AS response_inserted`])
    const sql = `${ctes.length ? `WITH ${ctes.join(', ')} ` : ''}SELECT ${values.map(([, v]) => v).join(', ')} FROM (${from}) _postgrest_t`
    return { sql: explain(p.media, sql), columns: values.map(([c]) => c) }
  }
  const PAGE = 'pg_catalog.count(_postgrest_t)'
  if (p.mutate) {
    const m = p.mutate
    let location: string | undefined
    if (m.k === 'insert' && prefer.return === 'headers-only' && m.pk.length > 0) {
      location = `CASE WHEN ${PAGE} = 1 THEN (WITH data AS (SELECT row_to_json(_) AS row FROM ${SOURCE} AS _ LIMIT 1) SELECT json_agg(json_build_array(json_data.key, coalesce('eq.' || json_data.value, 'is.null'))) FROM data CROSS JOIN json_each_text(data.row) AS json_data WHERE json_data.key IN (${m.pk.map(lit).join(', ')})) END`
    }
    const upsert = m.k === 'insert' && (m.where.length > 0 || prefer.resolution === 'merge-duplicates')
    // with nothing to send, the names in `select` don't matter either
    const select = p.handler.k === 'none' ? `SELECT * FROM ${SOURCE}` : readQuery(p.read)
    return answer([`${SOURCE} AS (${mutateQuery(m)})`], select, PAGE, { location, inserted: upsert ? `${setting('pgrst.inserted')}::int` : undefined })
  }
  const wantCount = prefer.count === 'exact' || prefer.count === 'estimated'
  const countLimit = prefer.count === 'estimated' && maxRows !== undefined && !p.call ? ` LIMIT ${maxRows + 1}` : ''
  const counted = wantCount ? [`pgrst_source_count AS (${countQuery(p.read)}${countLimit})`] : []
  const total = wantCount ? '(SELECT pg_catalog.count(*) FROM pgrst_source_count)' : undefined
  if (p.call) return answer([`${SOURCE} AS (${callQuery(p.call)})`, ...counted], readQuery(p.read), p.call.routine.setof ? PAGE : '1', { total })
  // CSV reads the source a second time, and a project's own format may do as it likes with its rows
  const named = p.handler.k === 'csv' || p.handler.k === 'custom'
  if (named) return answer([`${SOURCE} AS (${readQuery(p.read)})`, ...counted], `SELECT * FROM ${SOURCE}`, PAGE, { total })
  return answer(counted, readQuery(p.read), PAGE, { total })
}
