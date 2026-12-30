/**
 * Row filters of postgres_changes: `id=eq.1,name=not.in.(a,"b,c")`. Conditions are
 * joined by AND, and compare as Postgres would for the column's type.
 */

import { unquote } from '../quoting.js'

type Op = 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte' | 'in' | 'like' | 'ilike' | 'match' | 'imatch' | 'is' | 'isdistinct'

interface Condition {
  column: string
  not: boolean
  op: Op
  /** the operand; null only for a bare `null` with `isdistinct` */
  value: string | null
  /** the operands of `in` */
  list: string[]
}

/** A pattern Postgres has to try, as its regular expressions are not JavaScript's. */
export interface RegexTest {
  value: string
  pattern: string
  ignoreCase: boolean
}

/** A parsed filter. */
export interface RowFilter {
  text: string
  conditions: Condition[]
}

const MAX_LIST = 100
const START = /^\s*([^=,]+)=(not\.)?(eq|neq|lte|lt|gte|gt|in|like|ilike|match|imatch|isdistinct|is)\.(.*)$/s

/**
 * Parse a filter.
 *
 * @throws saying what is wrong with it
 */
export function parseFilter(text: string): RowFilter {
  const parts: string[] = []
  for (const piece of splitOutsideQuotes(text, true)) {
    // a comma in an unquoted value: `name=eq.Doe, Jane`
    if (parts.length > 0 && !START.test(piece)) parts[parts.length - 1] += `,${piece}`
    else parts.push(piece)
  }
  const conditions = parts.map((part): Condition => {
    const m = START.exec(part)
    if (!m) throw new Error(`invalid filter: ${part}`)
    const [, column, not, op, raw] = m as unknown as [string, string, string | undefined, Op, string]
    const c: Condition = { column: column.trim(), not: !!not, op, value: raw, list: [] }
    if (op === 'in') {
      c.list = splitOutsideQuotes(raw.trim().replace(/^\(/, '').replace(/\)$/, ''), false).map((v) => unquote(v.trim(), true))
      if (c.list.length > MAX_LIST) throw new Error(`invalid filter: more than ${MAX_LIST} values for ${c.column}`)
    } else if (op === 'is') {
      c.value = raw.toLowerCase()
      if (!['null', 'true', 'false', 'unknown'].includes(c.value)) throw new Error(`invalid filter: ${part}`)
    } else if (op === 'isdistinct' && raw === 'null') c.value = null
    else c.value = unquote(raw, true)
    return c
  })
  return { text, conditions }
}

/** The filter's regular expressions, as they apply to a row. */
export function regexTests(filter: RowFilter, row: Record<string, unknown>): RegexTest[] {
  return filter.conditions.flatMap((c) =>
    (c.op === 'match' || c.op === 'imatch') && row[c.column] != null ? [regexOf(c, row[c.column])] : []
  )
}

const regexOf = (c: Condition, actual: unknown): RegexTest => ({ value: asText(actual), pattern: c.value!, ignoreCase: c.op === 'imatch' })

/**
 * Whether a row passes. A column the row doesn't have never does.
 *
 * @param types Postgres type name of each column
 * @param regex answers one {@link regexTests} entry
 */
export function passes(
  filter: RowFilter,
  row: Record<string, unknown>,
  types: Map<string, string>,
  regex: (t: RegexTest) => boolean
): boolean {
  return filter.conditions.every((c) => {
    if (!(c.column in row)) return false
    const actual = row[c.column]
    const result = holds(c, actual ?? null, types.get(c.column) ?? '', regex)
    return result !== null && result !== c.not
  })
}

/** @returns null where SQL would give NULL */
function holds(c: Condition, actual: unknown, type: string, regex: (t: RegexTest) => boolean): boolean | null {
  if (c.op === 'is') {
    if (c.value === 'null' || c.value === 'unknown') return actual === null
    return actual === (c.value === 'true')
  }
  if (c.op === 'isdistinct') {
    if (actual === null || c.value === null) return (actual === null) !== (c.value === null)
    return compare(type, actual, c.value) !== 0
  }
  if (actual === null) return null
  switch (c.op) {
    case 'in':
      return c.list.some((v) => compare(type, actual, v) === 0)
    case 'like':
      return like(asText(actual), c.value!)
    case 'ilike':
      return like(asText(actual).toLowerCase(), c.value!.toLowerCase())
    case 'match':
    case 'imatch':
      return regex(regexOf(c, actual))
  }
  const order = compare(type, actual, c.value!)
  if (Number.isNaN(order)) return null // not a value of this type
  switch (c.op) {
    case 'eq':
      return order === 0
    case 'neq':
      return order !== 0
    case 'lt':
      return order < 0
    case 'lte':
      return order <= 0
    case 'gt':
      return order > 0
    case 'gte':
      return order >= 0
  }
}

const NUMBERS = new Set(['int2', 'int4', 'int8', 'float4', 'float8', 'numeric', 'oid'])
const TIMES = new Set(['timestamp', 'timestamptz', 'date'])
const INTEGER = /^-?\d+$/

/** @returns below, at or above 0, or NaN when they can't be compared */
function compare(type: string, actual: unknown, wanted: string): number {
  if (NUMBERS.has(type) || typeof actual === 'number') {
    const text = String(actual)
    if (INTEGER.test(text) && INTEGER.test(wanted)) {
      const [a, b] = [BigInt(text), BigInt(wanted)]
      return a < b ? -1 : a > b ? 1 : 0
    }
    return wanted.trim() === '' ? NaN : Number(text) - Number(wanted)
  }
  if (typeof actual === 'boolean') {
    const b = /^(t|true|y|yes|on|1)$/i.test(wanted) ? 1 : /^(f|false|n|no|off|0)$/i.test(wanted) ? 0 : NaN
    return Number(actual) - b
  }
  if (TIMES.has(type)) return micros(String(actual)) - micros(wanted)
  const a = asText(actual)
  const b = type === 'uuid' ? wanted.toLowerCase() : wanted
  return a < b ? -1 : a > b ? 1 : 0
}

/** Microseconds since 1970; a time without a zone counts as UTC. */
function micros(text: string): number {
  const m = /^\s*(\d{4,}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d)?)(\.\d+)?)?\s*(Z|[+-]\d\d(?::?\d\d)?)?\s*$/i.exec(text)
  if (!m) return NaN
  const zone = !m[4] || m[4].toUpperCase() === 'Z' ? 'Z' : m[4].length === 3 ? `${m[4]}:00` : m[4].replace(/^(...)(\d\d)$/, '$1:$2')
  return Date.parse(`${m[1]}T${m[2] ?? '00:00'}${zone}`) * 1000 + Math.round(Number(m[3] ?? 0) * 1e6)
}

const asText = (v: unknown): string => (typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v))

/** SQL LIKE, without a regular expression: a hostile pattern can't make it run away. */
function like(text: string, pattern: string): boolean {
  let t = 0
  let p = 0
  let star = -1 // where to go on after the last %, should the rest not fit
  let mark = 0
  while (t < text.length) {
    if (pattern[p] === '%') {
      star = ++p
      mark = t
      continue
    }
    const escaped = pattern[p] === '\\' && p + 1 < pattern.length
    if (p < pattern.length && (escaped ? pattern[p + 1] === text[t] : pattern[p] === '_' || pattern[p] === text[t])) {
      p += escaped ? 2 : 1
      t++
    } else if (star >= 0) {
      p = star
      t = ++mark
    } else return false
  }
  while (pattern[p] === '%') p++
  return p === pattern.length
}

function splitOutsideQuotes(text: string, parens: boolean): string[] {
  const out: string[] = []
  let depth = 0
  let quoted = false
  let from = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '\\') i++
      else if (ch === '"') quoted = false
    } else if (ch === '"' && (i === from || /[.(,\s]/.test(text[i - 1]))) quoted = true
    else if (parens && ch === '(') depth++
    else if (parens && ch === ')') depth = Math.max(0, depth - 1)
    else if (ch === ',' && depth === 0) {
      out.push(text.slice(from, i))
      from = i + 1
    }
  }
  out.push(text.slice(from))
  return out
}
