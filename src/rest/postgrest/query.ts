/** PostgREST's query string: `select`, filters, `and`/`or` trees, `order`, `limit`/`offset`, `columns`, `on_conflict`. */
import {
  alt, anyChar, attempt, between, bind, char, digit, eof, fail, label, letter, lookAhead, many, many1, map, noneOf,
  notFollowedBy, oneOf, option, optional, pure, run, sepBy, sepBy1, seq, skip, string, then, type Parser,
} from './parsec.js'

/** One step of a JSON path: `->key`, `->>key`, `->0`. */
export interface JsonOp { text: boolean; key?: string; idx?: string }
export interface Field { name: string; path: JsonOp[] }
export type Aggregate = 'sum' | 'avg' | 'count' | 'max' | 'min'
export interface SelectField { kind: 'field'; field: Field; agg?: Aggregate; aggCast?: string; cast?: string; alias?: string }
export interface SelectRelation { kind: 'rel'; name: string; alias?: string; hint?: string; join?: 'left' | 'inner'; spread: boolean; children: SelectItem[] }
export type SelectItem = SelectField | SelectRelation

export type Operation =
  | { k: 'op'; op: string; val: string }
  | { k: 'quant'; op: string; quant?: 'any' | 'all'; val: string }
  | { k: 'is'; val: string }
  | { k: 'distinct'; val: string }
  | { k: 'in'; vals: string[] }
  | { k: 'fts'; op: string; lang?: string; val: string }
export interface Filter { field: Field; not: boolean; op: Operation }
export type LogicTree = { filter: Filter } | { not: boolean; op: 'and' | 'or'; children: LogicTree[] }
export interface OrderTerm { relation?: string; field: Field; dir?: 'asc' | 'desc'; nulls?: 'first' | 'last' }
/** From `lo` to `hi`, both included; no `hi` is no end. */
export interface Range { lo: number; hi: number | null }
export type At<T> = [path: string[], value: T]

export interface QueryParams {
  /** the query with its parameters in order, for Content-Location */
  canonical: string
  /** a GET call's arguments: the parameters that are no filter */
  params: [string, string][]
  ranges: Map<string, Range>
  order: At<OrderTerm[]>[]
  logic: At<LogicTree>[]
  columns?: string[]
  select: SelectItem[]
  filters: At<Filter>[]
  /** the names of all filter parameters, as written */
  filterNames: Set<string>
  onConflict?: string[]
}

// ── the grammar ──
const word = (cs: string[]): string => cs.join('')
const lexeme = <T>(p: Parser<T>): Parser<T> => between(many(oneOf(' \t')), many(oneOf(' \t')), p)
const delimiter = label(char('.'), 'delimiter (.)')
const parens = <T>(p: Parser<T>): Parser<T> => between(char('('), char(')'), p)
const identifierChar = alt(letter, digit, oneOf('_ $'))
// Scan common identifier characters without allocating a parser result per letter.
// The original parser handles Unicode and supplies the exact diagnostic at the boundary.
const identifier: Parser<string> = (s, pos) => {
  let end = pos
  for (;;) {
    while (end < s.length && /[a-zA-Z0-9_$ ]/.test(s[end])) end++
    const r = identifierChar(s, end)
    if (!r.ok) {
      if (end === pos) return r
      return { ok: true, consumed: true, pos: end, err: r.err, value: s.slice(pos, end).join('').trim() }
    }
    end = r.pos
  }
}
const quoted = map(between(char('"'), char('"'), many(alt(noneOf('\\"'), then(char('\\'), anyChar)))), word)
const sepByDash = (p: Parser<string>): Parser<string> =>
  map(sepBy1(p, attempt(skip(char('-'), notFollowedBy(char('>'))))), (xs) => xs.join('-'))
const fieldName = label(alt(quoted, sepByDash(identifier)), 'field name (* or [a..z0..9_$])')

const jsonKey = label(alt(quoted, sepByDash(map(many1(noneOf('(-:.,>)')), (cs) => word(cs).trim()))), 'any non reserved character different from: .,>()')
const jsonEnd = alt<unknown>(...['->', '::', '.', ','].map((x) => attempt(lookAhead(string(x)))), attempt(eof))
const jsonIndex = skip(map(seq(option('+', char('-')), many1(digit)), ([sign, ds]) => sign + word(ds as string[])), jsonEnd)
const jsonPath: Parser<JsonOp[]> = many(
  bind(alt(map(attempt(string('->>')), () => true), map(attempt(string('->')), () => false)), (text) =>
    alt<JsonOp>(attempt(map(jsonIndex, (idx) => ({ text, idx }))), attempt(map(jsonKey, (key) => ({ text, key }))))
  )
)
const field: Parser<Field> = lexeme(bind(fieldName, (name) => map(jsonPath, (path) => ({ name, path }))))
const aliased = optional(attempt(skip(fieldName, then(char(':'), notFollowedBy(char(':'))))))
const treePath: Parser<At<Field>> = bind(sepBy1(fieldName, delimiter), (names) =>
  map(jsonPath, (path) => [names.slice(0, -1), { name: names[names.length - 1], path }])
)

type EmbedParam = { join: 'left' | 'inner' } | { hint: string }
const embedParam: Parser<EmbedParam> = then(
  char('!'),
  alt<EmbedParam>(
    map(attempt(string('left')), () => ({ join: 'left' as const })),
    map(attempt(string('inner')), () => ({ join: 'inner' as const })),
    attempt(map(fieldName, (hint) => ({ hint })))
  )
)
const embedParams = map(seq(optional(embedParam), optional(embedParam)), (ps) => {
  const all = ps as (EmbedParam | undefined)[]
  return {
    hint: all.flatMap((p) => (p && 'hint' in p ? [p.hint] : []))[0] as string | undefined,
    join: all.flatMap((p) => (p && 'join' in p ? [p.join] : []))[0] as 'left' | 'inner' | undefined,
  }
})
type Head = Omit<SelectRelation, 'children'>
const beforeChildren = attempt(lookAhead(string('(')))
const relation: Parser<Head> = lexeme(
  bind(aliased, (alias) =>
    bind(fieldName, (name) =>
      name === 'count' ? fail : skip(map(embedParams, (p) => ({ kind: 'rel' as const, name, alias, ...p, spread: false })), beforeChildren)
    )
  )
)
const spreadRelation: Parser<Head> = lexeme(
  bind(then(string('...'), fieldName), (name) => skip(map(embedParams, (p) => ({ kind: 'rel' as const, name, ...p, spread: true })), beforeChildren))
)
const selectEnd = alt<unknown>(attempt(lookAhead(string(')'))), attempt(lookAhead(string(','))), attempt(eof))
const cast = optional(then(string('::'), identifier))
const aggregate: Parser<Aggregate> = alt<Aggregate>(
  ...(['sum', 'avg', 'count'] as const).map((a) => map(string(a), () => a)),
  ...(['max', 'min'] as const).map((a) => map(attempt(string(a)), () => a))
)
const countCast = then(string('count()'), cast)
const fieldAggregate = optional(attempt(then(char('.'), skip(aggregate, string('()')))))
const star: Field = { name: '*', path: [] }
const selectField: Parser<SelectItem> = lexeme(
  alt<SelectItem>(
    attempt(map(skip(string('*'), selectEnd), () => ({ kind: 'field', field: star }))),
    attempt(
      bind(aliased, (alias) => skip(map(countCast, (aggCast) => ({ kind: 'field' as const, field: star, agg: 'count' as const, aggCast, alias })), selectEnd))
    ),
    bind(aliased, (alias) =>
      bind(field, (f) =>
        bind(cast, (c) =>
          bind(fieldAggregate, (agg) =>
            skip(map(cast, (aggCast) => ({ kind: 'field' as const, field: f, agg, aggCast, cast: c, alias })), selectEnd)
          )
        )
      )
    )
  )
)
// Defer only the recursive reference. The parentheses parser is shared by all embeds.
const children: Parser<SelectItem[]> = parens((s, pos) => selectForest(s, pos))
const embed = (head: Parser<Head>): Parser<SelectItem> => bind(attempt(head), (h) => map(children, (cs) => ({ ...h, children: cs })))
const generalItem = alt<SelectItem>(embed(spreadRelation), embed(relation), selectField)
const selectItem: Parser<SelectItem> = (s, pos) => {
  // Dispatch only when the delimiter after a plain name fixes its meaning.
  // The list parser still consumes separators and checks closing parentheses.
  let end = pos
  while (end < s.length && /[a-zA-Z0-9_$]/.test(s[end])) end++
  if (end === pos) return generalItem(s, pos)
  if (s[end] === ',' || s[end] === ')') {
    const field = plainField(s.slice(pos, end).join(''))
    const value: SelectField = { kind: 'field', field, agg: undefined, aggCast: undefined, cast: undefined, alias: undefined }
    return { ok: true, consumed: true, pos: end, err: { pos: end, msgs: [] }, value }
  }
  if (s[end] === '(') {
    const name = s.slice(pos, end).join('')
    // count() is an aggregate. All other bare names introduce a relation.
    if (name !== 'count') {
      return map(children, (items): SelectRelation => ({
        kind: 'rel', name, alias: undefined, hint: undefined, join: undefined, spread: false, children: items,
      }))(s, end)
    }
  }
  return generalItem(s, pos)
}
const selectForest: Parser<SelectItem[]> = sepBy(selectItem, lexeme(char(',')))

const oneOfWords = (words: string[], name: string): Parser<string> => label(alt(...words.map((w) => attempt(string(w)))), name)
const simpleOp = oneOfWords(['neq', 'cs', 'cd', 'ov', 'sl', 'sr', 'nxr', 'nxl', 'adj'], 'unknown single value operator')
const comparisons = ['eq', 'gte', 'gt', 'lte', 'lt', 'like', 'ilike', 'match', 'imatch']
const quantOp = oneOfWords(comparisons, 'unknown single value operator')
const ciString = (w: string): Parser<string> => map(seq(...[...w].map((c) => alt(char(c), char(c.toUpperCase())))), () => w)
const listElement = alt(attempt(skip(quoted, notFollowedBy(noneOf(',)')))), map(many(noneOf(',)')), word))
const listValue = then(lexeme(char('(')), skip(sepBy1(listElement, char(',')), lexeme(char(')'))))
const singleValue = map(many(anyChar), word)
const quantifier = optional(attempt(parens(alt(map(attempt(string('any')), () => 'any' as const), map(string('all'), () => 'all' as const)))))

// Build the operator grammar once for each value syntax, outside the per-filter bind.
const opExpr = (value: Parser<string>): Parser<Omit<Filter, 'field'>> => {
  const operation = label(
    alt<Operation>(
      map(then(attempt(then(string('in'), delimiter)), listValue), (vals) => ({ k: 'in', vals })),
      map(
        then(attempt(then(string('is'), delimiter)), label(alt(...['null', 'not_null', 'true', 'false', 'unknown'].map((w) => attempt(ciString(w)))), 'isVal: (null, not_null, true, false, unknown)')),
        (val) => ({ k: 'is', val })
      ),
      map(then(attempt(then(string('isdistinct'), delimiter)), value), (val) => ({ k: 'distinct', val })),
      attempt(
        bind(alt(...['fts', 'plfts', 'phfts', 'wfts'].map((w) => attempt(string(w)))), (op) =>
          bind(optional(attempt(parens(identifier))), (lang) => map(then(delimiter, value), (val) => ({ k: 'fts' as const, op, lang, val })))
        )
      ),
      attempt(bind(simpleOp, (op) => map(then(delimiter, value), (val) => ({ k: 'op' as const, op, val })))),
      attempt(bind(quantOp, (op) => bind(quantifier, (quant) => map(then(delimiter, value), (val) => ({ k: 'quant' as const, op, quant, val })))))
    ),
    'operator (eq, gt, ...)'
  )
  const negated = alt(map(attempt(then(string('not'), delimiter)), () => true), pure(false))
  return bind(negated, not => map(operation, op => ({ not, op })))
}

const filterValue = opExpr(singleValue)
const filterOrArgument = alt<Omit<Filter, 'field'> | null>(filterValue, pure(null))
const direction = optional(alt(attempt(map(then(delimiter, string('asc')), () => 'asc' as const)), attempt(map(then(delimiter, string('desc')), () => 'desc' as const))))
const nulls = alt(attempt(map(then(delimiter, string('nullsfirst')), () => 'first' as const)), attempt(map(then(delimiter, string('nullslast')), () => 'last' as const)))
const orderEnd = alt<unknown>(attempt(lookAhead(char(','))), attempt(eof))
const orderRest = bind(direction, (dir) => map(alt(skip(optional(nulls), orderEnd), map(orderEnd, () => undefined)), (n) => ({ dir, nulls: n })))
const relatedField = parens(field)
const orderTerms: Parser<OrderTerm[]> = sepBy1(
  lexeme(
    alt<OrderTerm>(
      attempt(bind(fieldName, (relation) => bind(relatedField, (f) => map(orderRest, (r) => ({ relation, field: f, ...r }))))),
      bind(field, (f) => map(orderRest, (r) => ({ field: f, ...r })))
    )
  ),
  char(',')
)

const pgArray = map(seq(string('{'), many(noneOf('{}')), string('}')), ([a, b, c]) => a + word(b as string[]) + c)
const logicValue = alt(attempt(skip(quoted, notFollowedBy(noneOf(',)')))), attempt(pgArray), map(many(noneOf(',)')), word))
const logicOperator = opExpr(logicValue)
const logicChildren = then(
  lexeme(char('(')),
  skip(sepBy1<LogicTree>((s, pos) => logicTree(s, pos), lexeme(char(','))), lexeme(char(')')))
)
const logicNegation = label(alt(map(attempt(then(string('not'), delimiter)), () => true), pure(false)), 'negation operator (not)')
const logicOp = label(alt(map(attempt(string('and')), () => 'and' as const), map(string('or'), () => 'or' as const)), 'logic operator (and, or)')
const logicGroup: Parser<LogicTree> = bind(logicNegation, (not) =>
  bind(logicOp, (op) => map(logicChildren, (children) => ({ not, op, children })))
)
const generalLogic = alt<LogicTree>(
  attempt(bind(skip(field, delimiter), (f) => map(logicOperator, (o) => ({ filter: { field: f, ...o } })))),
  logicGroup
)
const logicTree: Parser<LogicTree> = (s, pos) => {
  let dot = pos
  while (dot < s.length && /[a-zA-Z0-9_$]/.test(s[dot])) dot++
  if (s[dot] === '(') {
    const name = s.slice(pos, dot).join('')
    if (name === 'and' || name === 'or') return logicGroup(s, pos)
  }
  // A plain field and comparison are unambiguous. Keep the same value parser
  // for quoted strings, arrays and delimiters, and the full grammar for errors.
  if (dot === pos || s[dot] !== '.') return generalLogic(s, pos)
  let end = dot + 1
  while (end < s.length && /[a-z]/.test(s[end])) end++
  if (s[end] !== '.') return generalLogic(s, pos)
  const op = s.slice(dot + 1, end).join('')
  if (!comparisons.includes(op)) return generalLogic(s, pos)
  const v = logicValue(s, end + 1)
  if (!v.ok || !v.consumed) return generalLogic(s, pos)
  const field = plainField(s.slice(pos, dot).join(''))
  const filter: Filter = { field, not: false, op: { k: 'quant', op, quant: undefined, val: v.value! } }
  return { ok: true, consumed: true, pos: v.pos, err: v.err, value: { filter } }
}
const logicPath = sepBy1(fieldName, delimiter)
const columnNames = sepBy1(fieldName, lexeme(char(',')))

// ── ranges ──
export const ALL: Range = { lo: 0, hi: null }
const LIMIT_ZERO: Range = { lo: 0, hi: -1 }
export const isEmpty = (r: Range): boolean => r.hi !== null && r.hi < r.lo
export const isAll = (r: Range): boolean => r.lo === 0 && r.hi === null
export const hasLimitZero = (r: Range): boolean => r.hi === -1
export const intersect = (a: Range, b: Range): Range => ({ lo: Math.max(a.lo, b.lo), hi: a.hi === null ? b.hi : b.hi === null ? a.hi : Math.min(a.hi, b.hi) })
export const restrict = (r: Range, max?: number): Range => (max === undefined ? r : intersect(r, { lo: -Infinity, hi: r.lo + max - 1 }))
export const keepLimitZero = (r: Range, or: Range): Range => (hasLimitZero(r) ? LIMIT_ZERO : or)
export const rangeLimit = (r: Range): number | null => (r.hi === null ? null : r.hi - r.lo + 1)

const integer = (s: string): number | undefined => (/^\s*-?\d+\s*$/.test(s) ? Number(s) : undefined)

// ── the query string ──
const utf8 = new TextDecoder()
/** Percent-decoding that never fails: what is no valid escape stays as it is. */
function decodePart(s: string): string {
  if (!/[%+]/.test(s)) return s
  const spaced = s.replaceAll('+', ' ')
  try {
    // TextDecoder strips a leading UTF-8 BOM. Keep that behavior for valid escapes too.
    const decoded = decodeURIComponent(spaced)
    return decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded
  } catch {
    // Keep malformed escapes literal and replace invalid UTF-8 as before.
  }
  const bytes = new TextEncoder().encode(spaced)
  const out: number[] = []
  for (let i = 0; i < bytes.length; i++) {
    const hex = bytes[i] === 37 ? String.fromCharCode(bytes[i + 1] ?? 0, bytes[i + 2] ?? 0) : ''
    if (/^[0-9a-f]{2}$/i.test(hex)) {
      out.push(parseInt(hex, 16))
      i += 2
    } else out.push(bytes[i])
  }
  return utf8.decode(new Uint8Array(out))
}
export function parsePairs(raw: string): [string, string | null][] {
  return raw
    .split(/[&;]/)
    .filter((p) => p !== '')
    .map((p) => {
      const i = p.indexOf('=')
      return i === -1 ? [decodePart(p), null] : [decodePart(p.slice(0, i)), decodePart(p.slice(i + 1))]
    })
}
export const encodePart = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
function canonical(pairs: [string, string | null][]): string {
  // The parser is done with pairs. A stable sort keeps duplicate values in request order.
  pairs.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  let out = ''
  let previous: string | undefined
  for (const [key, value] of pairs) {
    out += key === previous ? ',' : (previous === undefined ? '' : '&') + encodePart(key) + '='
    out += encodePart(value ?? '')
    previous = key
  }
  return out
}

// Plain names need no backtracking through aliases, embeds, casts or JSON paths.
// Leave every other spelling (including malformed input) to the full grammar.
const plainName = /^[a-zA-Z0-9_$]+$/
const plainSelection = /^[a-zA-Z0-9_$]+(?:,[a-zA-Z0-9_$]+)*$/
/** Simple names, each bare or in quotes: supabase-js sends `columns` this way with every list of rows. */
const plainNames = /^(?:[a-zA-Z0-9_$]+|"[a-zA-Z0-9_$]+")(?:,(?:[a-zA-Z0-9_$]+|"[a-zA-Z0-9_$]+"))*$/
const nameList = (raw: string, param: string): string[] =>
  plainNames.test(raw) ? raw.replaceAll('"', '').split(',') : run(columnNames, `failed to parse ${param} parameter (${raw})`, raw)
const plainField = (name: string): Field => ({ name, path: [] })

const lastPart = (k: string): string => k.slice(k.lastIndexOf('.') + 1)

/**
 * @param raw the query string, without its `?`
 * @param callRead a GET or HEAD on a function: a parameter without an operator is one of its arguments
 * @param contentLocation whether the response needs the sorted and encoded query string
 * @throws ParsecError on anything malformed
 */
export function parseQueryParams(raw: string, callRead: boolean, contentLocation = true): QueryParams {
  if (raw === '') {
    return {
      canonical: '', params: [], ranges: new Map(), order: [], logic: [], columns: undefined,
      select: [{ kind: 'field', field: star }], filters: [], filterNames: new Set(), onConflict: undefined,
    }
  }
  // the key may come in the address; the gateway's business, not a filter
  const pairs = parsePairs(raw).filter(([k]) => k !== 'apikey')
  // Classify each key once, then parse in grammar order to preserve error precedence.
  const orders: [string, string][] = []
  const trees: [string, string][] = []
  const limits: [string, string][] = []
  const offsets: [string, string][] = []
  const names: [string, string][] = []
  const filterNames = new Set<string>()
  let selection: string | null | undefined
  let cols: string | null | undefined
  let conflict: string | null | undefined
  for (const pair of pairs) {
    const [k, v] = pair
    // A bare first occurrence also wins over any later value.
    if (k === 'select') {
      if (selection === undefined) selection = v
    } else if (k === 'columns') {
      if (cols === undefined) cols = v
    } else if (k === 'on_conflict') {
      if (conflict === undefined) conflict = v
    } else if (v !== null) {
      switch (lastPart(k)) {
        case 'order': orders.push([k, v]); break
        case 'and':
        case 'or': trees.push([k, v]); break
        case 'limit': limits.push([k, v]); break
        case 'offset': offsets.push([k, v]); break
        default:
          names.push([k, v])
          filterNames.add(k)
      }
    }
  }
  const at = (k: string): string[] => plainName.test(k) ? [] : run(treePath, `failed to parse tree path (${k})`, k)[0]

  const order = orders.map(([k, v]): At<OrderTerm[]> => [at(k), plainName.test(v) ? [{ field: plainField(v) }] : run(orderTerms, `failed to parse order (${v})`, v)])
  const logic = trees.map(([k, v]): At<LogicTree> => {
    const path = k === 'or' || k === 'and' ? [k] : run(logicPath, `failed to parse logic path (${k})`, k)
    const op = (path.includes('not') ? 'not.' : '') + path[path.length - 1]
    return [path.slice(0, -1).filter((p) => p !== 'not'), run(logicTree, `failed to parse logic tree (${v})`, op + v)]
  })
  const columns = cols == null ? undefined : [...new Set(nameList(cols, 'columns'))].sort()
  const sel = selection ?? '*'
  const select: SelectItem[] = sel === '*' ? [{ kind: 'field', field: star }]
    : plainSelection.test(sel) ? sel.split(',').map(name => ({ kind: 'field', field: plainField(name) }))
    : run(selectForest, `failed to parse select parameter (${sel})`, sel)

  const filters: At<Filter>[] = []
  const params: [string, string][] = []
  for (const [k, v] of names) {
    const [path, f]: At<Field> = plainName.test(k) ? [[], plainField(k)] : run(treePath, `failed to parse tree path (${k})`, k)
    // A bare comparison consumes the entire suffix verbatim, even dots or an empty string.
    const dot = v.indexOf('.')
    const op = dot > 0 ? v.slice(0, dot) : ''
    if (comparisons.includes(op)) {
      filters.push([path, { field: f, not: false, op: { k: 'quant', op, val: v.slice(dot + 1) } }])
      continue
    }
    const o = run(callRead ? filterOrArgument : filterValue, `failed to parse filter (${v})`, v)
    if (o) filters.push([path, { field: f, ...o }])
    else params.push([f.name, v])
  }
  const onConflict = conflict == null ? undefined : nameList(conflict, 'on_conflict')

  const ranges = new Map<string, Range>()
  for (const [k, v] of limits.reverse()) ranges.set(k, restrict(ALL, integer(v)))
  for (const [k, v] of offsets.reverse()) {
    const key = `${k.slice(0, -6)}limit`
    const lo = integer(v) ?? 0
    const limit = limits.some(([x]) => x === key) ? (rangeLimit(ranges.get(key)!) ?? 0) : null
    ranges.set(key, { lo, hi: limit === null ? null : lo + limit - 1 })
  }
  for (const k of ranges.keys()) at(k)
  return { canonical: contentLocation ? canonical(pairs) : '', params, ranges, order, logic, columns, select, filters, filterNames, onConflict }
}
export const rangePath = (key: string): string[] => plainName.test(key) ? [] : run(treePath, '', key)[0]
