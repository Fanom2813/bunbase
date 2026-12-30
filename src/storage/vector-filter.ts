/** Metadata filters of a vector search (`{ genre: 'drama', year: { $gte: 2020 } }`, `$and`, `$or`) as SQL. */
import { isObject } from '../object.js'
import { invalid } from './vector-rules.js'

const MAX_DEPTH = 32
/** PostgreSQL takes 65,535 values with one query. */
const MAX_VALUES = 60_000
const COMPARE: Record<string, string> = { $gt: '>', $gte: '>=', $lt: '<', $lte: '<=' }

type Primitive = string | number | boolean

/** The condition on the column `metadata`; its values are added to `params`. */
export function filterSql(filter: unknown, params: unknown[], depth = 0): string {
  if (!isObject(filter)) throw invalid('Filter must be an object')
  const names = Object.keys(filter)
  if (names.length === 0) throw invalid('Filter must contain at least one clause')
  const logical = names.find((k) => k === '$and' || k === '$or')
  if (logical) {
    if (names.length > 1) throw invalid(`Logical operator must be the only key, got: ${names.join(', ')}`)
    if (depth >= MAX_DEPTH) throw invalid(`filter exceeds maximum nesting depth of ${MAX_DEPTH}`)
    const parts = filter[logical]
    if (!Array.isArray(parts) || parts.length === 0) throw invalid(`${logical} requires a non-empty array`)
    return parts.map((p) => `(${filterSql(p, params, depth + 1)})`).join(logical === '$and' ? ' and ' : ' or ')
  }
  return names
    .map((name) => {
      if (name.startsWith('$')) throw invalid(`Unexpected operator "${name}" at field position`)
      const value = filter[name]
      if (!isObject(value)) return fieldSql(name, '$eq', value, params)
      const operators = Object.entries(value)
      if (operators.length === 0) throw invalid(`Empty operator object for field "${name}"`)
      return operators.map(([op, v]) => fieldSql(name, op, v, params)).join(' and ')
    })
    .join(' and ')
}

/** Whether a filter looks at this metadata key. */
export function usesKey(filter: unknown, key: string): boolean {
  if (!isObject(filter)) return false
  const parts = filter.$and ?? filter.$or
  return Array.isArray(parts) ? parts.some((p) => usesKey(p, key)) : Object.hasOwn(filter, key)
}

/** A list in the metadata counts as each of its values: `$eq` and `$in` want one that fits, `$ne` and `$nin` none. */
function fieldSql(name: string, op: string, value: unknown, params: unknown[]): string {
  const param = (v: unknown) => `$${params.push(v)}::text`
  if (params.length > MAX_VALUES) throw invalid('filter has too many conditions')
  const key = param(name)
  const node = `metadata->${key}`
  const each = `jsonb_array_elements(case when jsonb_typeof(${node}) = 'array' then ${node} else '[]' end)`
  switch (op) {
    case '$eq':
    case '$ne': {
      const v = `${param(JSON.stringify(primitive(value)))}::jsonb`
      if (op === '$eq') return `(${node} = ${v} or (jsonb_typeof(${node}) = 'array' and ${node} @> jsonb_build_array(${v})))`
      return `(case when jsonb_typeof(${node}) = 'array' then not ${node} @> jsonb_build_array(${v}) else ${node} <> ${v} end)`
    }
    case '$in':
    case '$nin': {
      if (!Array.isArray(value) || value.length === 0) throw invalid(`${op} requires a non-empty array for "${name}"`)
      const values = `(select value from jsonb_array_elements(${param(JSON.stringify(value.map(primitive)))}::jsonb))`
      if (op === '$in') return `(${node} in ${values} or exists (select from ${each} e where e.value in ${values}))`
      return `(case when jsonb_typeof(${node}) = 'array' then not exists (select from ${each} e where e.value in ${values}) else ${node} not in ${values} end)`
    }
    case '$exists':
      if (typeof value !== 'boolean') throw invalid(`$exists requires a boolean for "${name}"`)
      return `${value ? '' : 'not '}jsonb_exists(metadata, ${key})`
  }
  if (!Object.hasOwn(COMPARE, op)) throw invalid(`Unsupported field operator: ${op}`)
  if (typeof value !== 'number') throw invalid(`${op} requires a number for "${name}"`)
  return `(case when jsonb_typeof(${node}) = 'number' then (${node})::numeric ${COMPARE[op]} ${param(String(primitive(value)))}::numeric end)`
}

function primitive(value: unknown): Primitive {
  if (typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value as Primitive
  if (typeof value === 'number') throw invalid(`Filter values must be finite numbers, got: ${value}`)
  throw invalid(`Unsupported filter value type: ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`)
}

