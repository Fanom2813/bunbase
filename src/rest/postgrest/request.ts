/** What a request asks for, before looking at the schema: preferences, payload, rows wanted. */
import { isObject } from '../../object.js'
import { invalidBody, invalidRange, RestError } from './errors.js'
import { isPlain, mime, parseMedia, type MediaType } from './media.js'
import { ALL, hasLimitZero, intersect, isAll, isEmpty, keepLimitZero, parsePairs, type QueryParams, type Range } from './query.js'

export type Action =
  | { k: 'read'; head: boolean }
  | { k: 'create' | 'update' | 'upsert' | 'delete' }
  | { k: 'call'; method: 'GET' | 'HEAD' | 'POST' }

export interface Prefer {
  resolution?: 'merge-duplicates' | 'ignore-duplicates'
  return?: 'representation' | 'minimal' | 'headers-only'
  count?: 'exact' | 'planned' | 'estimated'
  tx?: 'commit' | 'rollback'
  missing?: 'default' | 'null'
  handling?: 'strict' | 'lenient'
  timezone?: string
  maxAffected?: number
  invalid: string[]
}
const PREFERENCES: [keyof Prefer, string, string[]][] = [
  ['resolution', 'resolution', ['merge-duplicates', 'ignore-duplicates']],
  ['return', 'return', ['representation', 'minimal', 'headers-only']],
  ['count', 'count', ['exact', 'planned', 'estimated']],
  ['tx', 'tx', ['commit', 'rollback']],
  ['missing', 'missing', ['default', 'null']],
  ['handling', 'handling', ['strict', 'lenient']],
]
const PREFER_VALUES = new Map<string, [keyof Prefer, string]>(PREFERENCES.flatMap(([key, name, values]) => values.map((v): [string, [keyof Prefer, string]] => [`${name}=${v}`, [key, v]])))

export async function parsePrefer(header: string | null, txOverride: boolean, isTimezone: (tz: string) => Promise<boolean>): Promise<Prefer> {
  const out: Prefer = { invalid: [] }
  if (!header) return out
  const all = header.split(',').map((p) => p.trim())
  const zone = all.find((p) => p.startsWith('timezone='))?.slice(9)
  if (zone !== undefined && (await isTimezone(zone))) out.timezone = zone
  const max = all.find((p) => p.startsWith('max-affected='))?.slice(13)
  if (max !== undefined && /^\s*-?\d+\s*$/.test(max)) out.maxAffected = Number(max)
  for (const p of all) {
    const known = PREFER_VALUES.get(p)
    if (known) {
      const [key, value] = known
      if (out[key] === undefined && (key !== 'tx' || txOverride)) (out as unknown as Record<string, unknown>)[key] = value
    } else if (!(p.startsWith('timezone=') && out.timezone !== undefined) && !p.startsWith('max-affected=')) out.invalid.push(p)
  }
  return out
}
/** The `Preference-Applied` header. */
export function preferApplied(p: Omit<Prefer, 'invalid'>): string | null {
  const all = [
    p.resolution && `resolution=${p.resolution}`,
    p.missing && `missing=${p.missing}`,
    p.return && `return=${p.return}`,
    p.count && `count=${p.count}`,
    p.tx && `tx=${p.tx}`,
    p.handling && `handling=${p.handling}`,
    p.timezone !== undefined && `timezone=${p.timezone}`,
    p.handling === 'strict' && p.maxAffected !== undefined && `max-affected=${p.maxAffected}`,
  ].filter((x) => typeof x === 'string')
  return all.length > 0 ? all.join(', ') : null
}

export interface Payload {
  /** as it goes to Postgres */
  raw: string | Uint8Array
  /** a form's fields, for a call */
  form?: [string, string][]
}

const utf8 = new TextDecoder()

/** @returns the payload with its columns, sorted */
export async function readPayload(read: () => Promise<Uint8Array>, action: Action, media: MediaType, params: QueryParams): Promise<{ payload?: Payload; columns: string[] }> {
  const call = action.k === 'call'
  if (call && isPlain(media, 'application/octet-stream')) return { payload: { raw: await read() }, columns: [] }
  const body = utf8.decode(await read())
  const names = (keys: Iterable<string>): string[] => [...new Set(keys)].sort()
  if (isPlain(media, 'application/json')) {
    if (params.columns && action.k !== 'upsert') return { payload: { raw: body }, columns: params.columns }
    let json: unknown = {}
    if (body !== '' || !call) {
      try {
        json = JSON.parse(body)
      } catch {
        throw invalidBody('Empty or invalid json')
      }
    }
    return attributes(body, json)
  }
  if (isPlain(media, 'text/csv')) {
    const rows = parseCsv(body)
    return attributes(JSON.stringify(rows), rows)
  }
  if (isPlain(media, 'application/x-www-form-urlencoded')) {
    const form = parsePairs(body).map(([k, v]): [string, string] => [k, v ?? ''])
    if (call) return { payload: { raw: '', form }, columns: names(form.map(([k]) => k)) }
    // the first of a repeated field counts
    const fields = new Map([...form].reverse())
    return { payload: { raw: JSON.stringify(Object.fromEntries(fields)) }, columns: names(fields.keys()) }
  }
  if (call && (isPlain(media, 'text/plain') || isPlain(media, 'text/xml'))) return { payload: { raw: body }, columns: [] }
  throw invalidBody(`Content-Type not acceptable: ${mime(media)}`)
}

function attributes(raw: string, json: unknown): { payload: Payload; columns: string[] } {
  if (isObject(json)) return { payload: { raw }, columns: Object.keys(json).sort() }
  // anything else than objects counts as no rows
  if (!Array.isArray(json) || json.length === 0) return { payload: { raw: '[]' }, columns: [] }
  const keys = isObject(json[0]) ? Object.keys(json[0]) : []
  const uniform = json.every((row) => {
    if (!isObject(row)) return false
    let n = 0
    for (const _ in row) n++
    return n === keys.length && keys.every((k) => Object.hasOwn(row, k))
  })
  if (!uniform) throw invalidBody('All object keys must match')
  return { payload: { raw }, columns: keys.sort() }
}

/** CSV with a header line, as objects; `NULL` is null. */
function parseCsv(text: string): Record<string, string | null>[] {
  const rows: string[][] = []
  let row: string[] = []
  const cell = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\n|\r|$)/y
  while (cell.lastIndex < text.length) {
    const at = cell.lastIndex
    const m = cell.exec(text)
    if (!m) throw invalidBody(`parse error (Failed reading: satisfy) at ${JSON.stringify(text.slice(at, at + 40))}`)
    row.push(m[1] !== undefined ? m[1].replaceAll('""', '"') : m[2])
    if (m[3] === ',' && cell.lastIndex === text.length) row.push('')
    if (m[3] === ',' && cell.lastIndex < text.length) continue
    if (row.length > 1 || row[0] !== '') rows.push(row) // (a blank line is no row)
    row = []
  }
  const names = rows.shift()
  if (!names) throw invalidBody('parse error (not enough input) at ""')
  return rows.map((r) => {
    if (r.length < names.length) throw invalidBody('All lines must have same number of fields')
    return Object.fromEntries(names.map((n, i) => [n, r[i] === 'NULL' ? null : r[i]]))
  })
}

/** The rows wanted: from the Range header, `limit` and `offset`. */
export function requestRanges(method: string, params: QueryParams, header: string | null): { top: Range; ranges: Map<string, Range> } {
  const m = method === 'GET' && header ? /^([0-9]+)-([0-9]*)$/.exec(header) : null
  const fromHeader: Range = m ? { lo: Number(m[1]), hi: m[2] === '' ? null : Number(m[2]) } : ALL
  const limit = params.ranges.get('limit') ?? ALL
  const top = keepLimitZero(limit, intersect(fromHeader, limit))
  if (isEmpty(top) && !hasLimitZero(limit))
    throw invalidRange(isEmpty(fromHeader) ? 'The lower boundary must be lower than or equal to the upper boundary in the Range header.' : 'Limit should be greater than or equal to zero.')
  if (method === 'PUT' && !isAll(top)) throw new RestError(400, 'PGRST114', 'limit/offset querystring parameters are not allowed for PUT')
  return { top, ranges: new Map(params.ranges).set('limit', top) }
}

export const requestMedia = (req: Request): MediaType => {
  // (fetch gives a text body this type when none is named; the real header can't tell the two apart)
  const type = req.headers.get('content-type')
  return type ? parseMedia(type) : parseMedia('application/json')
}
