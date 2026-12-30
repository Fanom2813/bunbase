/** Errors as PostgREST words and codes them, with its hints, statuses and headers. */
import { isSqlState } from '../../db/errors.js'
import { levenshtein } from '../../fuzzy.js'
import { asObject, isObject } from '../../object.js'
import { ParsecError } from './parsec.js'
import { isPlain, type MediaType } from './media.js'
import type { Qi, Relationship, RestCache, Routine } from './cache.js'

const RAW_CALL = ['text/plain', 'text/xml', 'application/octet-stream']

/** A failure with the whole of its answer. */
export class RestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: unknown = null,
    readonly hint: string | null = null,
    readonly headers: [string, string][] = [],
    readonly statusText?: string
  ) {
    super(message)
  }
  get body(): string {
    return JSON.stringify({ code: this.code, message: this.message, details: this.details, hint: this.hint })
  }
  toResponse(head = false): Response {
    const { body } = this
    const headers = new Headers([
      ['content-type', 'application/json; charset=utf-8'],
      ['content-length', String(Buffer.byteLength(body))],
      ['proxy-status', `PostgREST; error=${this.code}`],
    ])
    for (const [k, v] of this.headers) headers.append(k, v)
    if (this.status === 503) headers.set('retry-after', '1')
    // a status text is sent as it is, so only one that can't break the header
    const statusText = /^[\x20-\x7e]*$/.test(this.statusText ?? '') ? this.statusText : undefined
    return new Response(head || this.status === 204 || this.status === 304 ? null : body, { status: this.status, statusText, headers })
  }
}

/** The schema cache does not know what was asked for: it may just be out of date. */
export class SchemaCacheError extends RestError {}

export const queryError = (e: ParsecError): RestError => new RestError(400, 'PGRST100', e.message, e.details)
export const invalidBody = (message: string): RestError => new RestError(400, 'PGRST102', message)
export const invalidRange = (details: string): RestError => new RestError(416, 'PGRST103', 'Requested range not satisfiable', details)
export const outOfBounds = (offset: number, total: number | null): RestError =>
  invalidRange(`An offset of ${offset} was requested, but there are only ${total ?? 0} rows.`)
export const unacceptableSchema = (schema: string, schemas: string[]): RestError =>
  new RestError(406, 'PGRST106', `Invalid schema: ${schema}`, null, `Only the following schemas are exposed: ${schemas.join(', ')}`)
export const mediaTypeError = (types: string[]): RestError => new RestError(406, 'PGRST107', `None of these media types are available: ${types.join(', ')}`)
export const notEmbedded = (name: string): RestError =>
  new RestError(400, 'PGRST108', `'${name}' is not an embedded resource in this request`, null, `Verify that '${name}' is included in the 'select' query parameter.`)
export const singularity = (n: number): RestError => new RestError(406, 'PGRST116', 'Cannot coerce the result to a single JSON object', `The result contains ${n} rows`)
export const jwtError = (status: number, code: string, message: string, details: string | null = null): RestError =>
  new RestError(status, code, message, details, null, [['WWW-Authenticate', `Bearer error="invalid_token", error_description=${JSON.stringify(message)}`]])

const quoted = (r: Relationship): string => {
  const c = r.card
  return `'${r.foreign.name}!${c.k === 'm2m' ? c.junction.table.name : c.cons}'`
}
function describeRel(r: Relationship): object {
  const list = (names: string[]): string => `(${names.join(', ')})`
  const embedding = `${r.table.name} with ${r.foreign.name}`
  if (r.card.k === 'm2m') {
    const j = r.card.junction
    const relationship = `${j.table.name} using ${j.constraint1}${list(j.source.map((c) => c[1]))} and ${j.constraint2}${list(j.target.map((c) => c[1]))}`
    return { cardinality: 'many-to-many', embedding, relationship }
  }
  const { cons, cols } = r.card
  const cardinality = { m2o: 'many-to-one', o2o: 'one-to-one', o2m: 'one-to-many' }[r.card.k]
  return { cardinality, embedding, relationship: `${cons} using ${r.table.name}${list(cols.map((c) => c[0]))} and ${r.foreign.name}${list(cols.map((c) => c[1]))}` }
}
export function ambiguousRel(origin: string, target: string, rels: Relationship[]): RestError {
  return new RestError(
    300, 'PGRST201', `Could not embed because more than one relationship was found for '${origin}' and '${target}'`, rels.map((r) => (r.fn ? {} : describeRel(r))),
    `Try changing '${target}' to one of the following: ${rels.map((r) => (r.fn ? '' : quoted(r))).join(', ')}. Find the desired relationship in the 'details' key.`
  )
}
export function noRel(cache: RestCache, schema: string, origin: string, target: string, hint?: string): RestError {
  const rels = cache.relationships.get(`${schema}\0${origin}`)
  let hinted: string | null = null
  if (rels) {
    const near = fuzzyFind(rels.map((r) => r.foreign.name), target, 0.33).find((m) => m.score < 1)
    if (near) hinted = `Perhaps you meant '${near.text}' instead of '${target}'.`
  } else {
    const names = [...cache.relationships.keys()].filter((k) => k.startsWith(`${schema}\0`)).map((k) => k.slice(schema.length + 1))
    const near = fuzzyFind(names, origin, 0.33)[0]
    if (near) hinted = `Perhaps you meant '${near.text}' instead of '${origin}'.`
  }
  const using = hint === undefined ? '' : `' using the hint '${hint}`
  return new SchemaCacheError(
    400, 'PGRST200', `Could not find a relationship between '${origin}' and '${target}' in the schema cache`,
    `Searched for a foreign key relationship between '${origin}' and '${target}${using}' in the schema '${schema}', but no matches were found.`, hinted
  )
}
export function noTable(cache: RestCache, q: Qi): RestError {
  const names = [...cache.tables.values()].filter((t) => t.schema === q.schema).map((t) => t.name)
  const near = fuzzyFind(names, q.name, 0.75)[0]
  return new SchemaCacheError(
    404, 'PGRST205', `Could not find the table '${q.schema}.${q.name}' in the schema cache`, null,
    near ? `Perhaps you meant the table '${q.schema}.${near.text}'` : null
  )
}
export const noColumn = (table: string, column: string): RestError =>
  new SchemaCacheError(400, 'PGRST204', `Could not find the '${column}' column of '${table}' in the schema cache`)

export const signature = (r: Routine): string => `${r.schema}.${r.name}(${r.params.map((p) => `${p.name} => ${p.type}`).join(', ')})`
export const ambiguousRpc = (rs: Routine[]): RestError =>
  new RestError(
    300, 'PGRST203', `Could not choose the best candidate function between: ${rs.map(signature).join(', ')}`, null,
    'Try renaming the parameters or the function itself in the database so function overloading can be resolved'
  )
export function noRpc(cache: RestCache, q: Qi, args: string[], media: MediaType, post: boolean, overloads: Routine[]): RestError {
  const raw = post && media.k === 'plain' && RAW_CALL.includes(media.name)
  const name = `${q.schema}.${q.name}`
  const none = ' without parameters'
  const withArgs = args.length === 0 ? none : ` with parameter${args.length > 1 ? 's' : ''} ${args.join(', ')}`
  const single: Record<string, string> = { 'text/plain': 'text', 'text/xml': 'xml', 'application/octet-stream': 'bytea' }
  const searched = raw
    ? ` with a single unnamed ${single[(media as { name: string }).name]} parameter`
    : withArgs + (post && isPlain(media, 'application/json') ? ' or with a single unnamed json/jsonb parameter' : '')
  let hint: string | null = null
  if (!raw) {
    const list = (names: string[]): string => `(${[...names].sort().join(', ')})`
    const near =
      overloads.length === 0
        ? fuzzyFind([...cache.routines.values()].filter((r) => r[0].schema === q.schema).map((r) => r[0].name), q.name, 0.75)[0]?.text
        : fuzzyFind(overloads.map((r) => list(r.params.map((p) => p.name))), list(args), 0.33)[0]?.text
    if (near !== undefined) hint = `Perhaps you meant to call the function ${q.schema}.${overloads.length === 0 ? near : q.name + near}`
  }
  return new SchemaCacheError(
    404, 'PGRST202', `Could not find the function ${name}${raw ? '' : args.length === 0 ? none : `(${args.join(', ')})`} in the schema cache`,
    `Searched for the function ${name}${searched}, but no matches were found in the schema cache.`, hint
  )
}

// ── errors from Postgres ──
interface PgFailure { code: string; message: string; detail?: string; hint?: string }

/** Anything thrown, as an answer. @param authed whether the request came as something else than the anonymous role */
export function toRestError(e: unknown, authed: boolean): RestError {
  if (e instanceof RestError) return e
  if (e instanceof ParsecError) return queryError(e)
  const pg = e as Partial<PgFailure>
  const message = e instanceof Error ? e.message : String(e)
  const code = pg?.code
  if (!isSqlState(code)) return new RestError(500, 'PGRSTX00', message)
  if (code === 'PGRST') return raised(message, pg.detail)
  const status = pgStatus(code, message, authed)
  return new RestError(status, code, message, pg.detail ?? null, pg.hint ?? null, status === 401 ? [['WWW-Authenticate', 'Bearer']] : [], code.startsWith('PT') ? message : undefined)
}

function pgStatus(code: string, message: string, authed: boolean): number {
  switch (code) {
    case '23503': case '23505': return 409
    case '25006': return 405
    case '21000': return message.endsWith('requires a WHERE clause') ? 400 : 500
    case '22023': return message.startsWith('role') && message.endsWith('does not exist') ? 401 : 400
    case '53400': return 500
    case '57P01': return 503
    case 'P0001': return 400
    case '42883': return message.startsWith('function xmlagg(') ? 406 : 404
    case '42P01': return 404
    case '42P17': return 500
    case '42501': return authed ? 403 : 401
  }
  if (code.startsWith('PT')) {
    const n = Number(code.slice(2))
    return n >= 200 && n <= 599 ? n : 500
  }
  const byClass: Record<string, number> = {
    '08': 503, '09': 500, '0L': 403, '0P': 403, '25': 500, '28': 403, '2D': 500, '38': 500, '39': 500, '3B': 500, '40': 500,
    '53': 503, '54': 500, '55': 500, '57': 500, '58': 500, F0: 500, HV: 500, P0: 500, XX: 500,
  }
  return byClass[code.slice(0, 2)] ?? 400
}

/** `raise sqlstate 'PGRST'`: the message and detail are JSON and say the whole answer. */
function raised(message: string, detail?: string): RestError {
  const broken = (details: string, hint: string) => new RestError(500, 'PGRST121', `Could not parse JSON in the "RAISE SQLSTATE 'PGRST'" error`, details, hint)
  const object = (text: string): Record<string, unknown> | null => {
    try {
      return asObject(JSON.parse(text))
    } catch {
      return null
    }
  }
  const text = (v: unknown): boolean => v === undefined || v === null || typeof v === 'string'
  const m = object(message)
  if (!m || typeof m.code !== 'string' || typeof m.message !== 'string' || !text(m.details) || !text(m.hint))
    return broken(`Invalid JSON value for MESSAGE: '${message}'`, "MESSAGE must be a JSON object with obligatory keys: 'code', 'message' and optional keys: 'details', 'hint'.")
  const detailHint = "DETAIL must be a JSON object with obligatory keys: 'status', 'headers' and optional key: 'status_text'."
  if (detail === undefined || detail === null) return broken('DETAIL is missing in the RAISE statement', detailHint)
  const d = object(detail)
  const headers = d?.headers as Record<string, unknown> | undefined
  if (!d || !Number.isInteger(d.status) || !text(d.status_text) || !isObject(headers) || !Object.values(headers).every((v) => typeof v === 'string'))
    return broken(`Invalid JSON value for DETAIL: '${detail}'`, detailHint)
  const status = d.status as number
  return new RestError(
    status >= 200 && status <= 599 ? status : 500, m.code, m.message, m.details ?? null, (m.hint as string) ?? null,
    Object.entries(headers) as [string, string][], (d.status_text as string) ?? undefined
  )
}

// ── "Perhaps you meant" ──
/** The names closest to `value`, best first: the FuzzySet algorithm (n-grams, then edit distance) that PostgREST uses. */
export function fuzzyFind(names: string[], value: string, min: number): { score: number; text: string }[] {
  const set = new Map(names.map((n) => [n.toLowerCase(), n]))
  const wanted = value.toLowerCase()
  const exact = set.get(wanted)
  if (exact !== undefined) return [{ score: 1, text: exact }]
  for (const size of [3, 2]) {
    const mine = grams(wanted, size)
    const found: { score: number; name: string }[] = []
    for (const name of set.keys()) {
      const theirs = grams(name, size)
      let dot = 0
      for (const [g, n] of mine) dot += n * (theirs.get(g) ?? 0)
      if (dot > 0) found.push({ score: dot / (norm(mine) * norm(theirs)), name })
    }
    const near = found
      .sort((a, b) => b.score - a.score)
      .slice(0, 50)
      .map(({ name }) => ({ score: 1 - levenshtein(name, wanted) / Math.max(name.length, wanted.length), text: set.get(name)! }))
      .sort((a, b) => b.score - a.score)
      .filter((m) => m.score >= min)
    if (near.length > 0) return near
  }
  return []
}
function grams(text: string, size: number): Map<string, number> {
  const s = `-${text.replace(/[^\p{L}\p{N}_, ]+/gu, '')}-`.padEnd(size, '-')
  const out = new Map<string, number>()
  for (let i = 0; i + size <= s.length; i++) out.set(s.slice(i, i + size), (out.get(s.slice(i, i + size)) ?? 0) + 1)
  return out
}
const norm = (g: Map<string, number>): number => Math.sqrt([...g.values()].reduce((sum, n) => sum + n * n, 0))

