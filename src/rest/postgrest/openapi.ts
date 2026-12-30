/** The Swagger 2.0 document PostgREST serves at the root (src/PostgREST/Response/OpenAPI.hs). */
import { qiKey, type Column, type Param, type RestCache, type Routine, type Table } from './cache.js'

type Json = Record<string, unknown>
const JSON_TYPES = ['application/json', 'application/vnd.pgrst.object+json;nulls=stripped', 'application/vnd.pgrst.object+json']
const SINGLE_TYPES: Record<string, string | undefined> = {
  boolean: 'boolean', smallint: 'integer', integer: 'integer', bigint: 'integer', numeric: 'number', real: 'number', 'double precision': 'number',
}
const typeOf = (t: string): string | undefined => (t === 'json' || t === 'jsonb' ? undefined : (SINGLE_TYPES[t] ?? (t.endsWith('[]') ? 'array' : 'string')))
const formatOf = (t: string): string => ({ smallint: 'int32', integer: 'int32', bigint: 'int64' })[t] ?? t
const itemsOf = (t: string): Json | undefined => (typeOf(t) === 'array' ? { type: typeOf(t.slice(0, -2)) } : undefined)
const typeSchema = (t: string): Json => ({ format: formatOf(t), type: typeOf(t), items: itemsOf(t) })

/** A comment's first line is the summary, the rest the description. */
function splitComment(text: string | null): { summary?: string; description?: string } {
  if (text === null) return {}
  const i = text.indexOf('\n')
  return i === -1 ? { summary: text } : { summary: text.slice(0, i), description: text.slice(i).replace(/^\n+/, '') || undefined }
}

function defaultOf(c: Column): unknown {
  if (c.default === null) return undefined
  let text = c.default
  if (typeOf(c.type) === 'string') {
    const suffix = `::${c.type}`
    text = `"${text.endsWith(suffix) ? text.slice(0, -suffix.length).replace(/^'+|'+$/g, '') : text}"`
  }
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
function property(cache: RestCache, t: Table, c: Column): Json {
  const rels = [...(cache.relationships.get(qiKey(t)) ?? [])].filter((r) => !r.fn).sort((a, b) => Number(a.foreignIsView) - Number(b.foreignIsView))
  const note: string[] = []
  if (t.pk.includes(c.name)) note.push('This is a Primary Key.<pk/>')
  for (const { card, foreign } of rels) {
    if (!(card.k === 'm2o' || (card.k === 'o2o' && !card.isParent)) || card.cols.length !== 1 || card.cols[0][0] !== c.name) continue
    const to = card.cols[0][1]
    note.push(`This is a Foreign Key to \`${foreign.name}.${to}\`.<fk table='${foreign.name}' column='${to}'/>`)
    break
  }
  const description = note.length > 0 ? `${c.description === null ? '' : `${c.description}\n\n`}Note:\n${note.join('\n')}` : (c.description ?? undefined)
  return { default: defaultOf(c), description, enum: c.enum.length > 0 ? c.enum : undefined, ...typeSchema(c.type), maxLength: c.maxLen ?? undefined }
}

const queryParam = (name: string, description: string, more: Json = {}): Json => ({ name, description, required: false, in: 'query', type: 'string', ...more })
const prefer = (values: string[]): Json => queryParam('Prefer', 'Preference', { in: 'header', enum: values.length > 0 ? values : undefined })
const RETURN = ['return=representation', 'return=minimal', 'return=none']
const ref = (name: string): Json => ({ $ref: `#/parameters/${name}` })
const COMMON: Json = {
  preferParams: prefer([]),
  preferReturn: prefer(RETURN),
  preferCount: prefer(['count=none']),
  preferPost: prefer([...RETURN, 'resolution=ignore-duplicates', 'resolution=merge-duplicates']),
  select: queryParam('select', 'Filtering Columns'),
  on_conflict: queryParam('on_conflict', 'On Conflict'),
  order: queryParam('order', 'Ordering'),
  range: queryParam('Range', 'Limiting and Pagination', { in: 'header' }),
  rangeUnit: queryParam('Range-Unit', 'Limiting and Pagination', { in: 'header', default: 'items' }),
  offset: queryParam('offset', 'Limiting and Pagination'),
  limit: queryParam('limit', 'Limiting and Pagination'),
}

function tablePath(t: Table): Json {
  const op = (parameters: string[], responses: Json): Json => ({ tags: [t.name], ...splitComment(t.description), parameters: parameters.map(ref), responses })
  const filters = [...t.columns.keys()].map((c) => `rowFilter.${t.name}.${c}`)
  const get = op([...filters, 'select', 'order', 'range', 'rangeUnit', 'offset', 'limit', 'preferCount'], {
    200: { description: 'OK', schema: { type: 'array', items: { $ref: `#/definitions/${t.name}` } } },
    206: { description: 'Partial Content' },
  })
  if (!t.insertable && !t.updatable && !t.deletable) return { get }
  const done = { 204: { description: 'No Content' } }
  return {
    get,
    post: op([`body.${t.name}`, 'select', 'preferPost'], { 201: { description: 'Created' } }),
    patch: op([...filters, `body.${t.name}`, 'preferReturn'], done),
    delete: op([...filters, 'preferReturn'], done),
  }
}

function routinePath(r: Routine): Json {
  const op = (parameters: unknown[]): Json => ({
    tags: [`(rpc) ${r.name}`], ...splitComment(r.description), produces: JSON_TYPES, parameters, responses: { 200: { description: 'OK' } },
  })
  const inQuery = (p: Param): Json => {
    const base = { name: p.name, required: p.required, in: 'query' }
    if (p.variadic) return { ...base, type: typeOf(p.type) ?? 'string', collectionFormat: 'multi', items: { type: typeOf(p.type.slice(0, -2)), format: formatOf(p.type.slice(0, -2)) } }
    const type = typeOf(p.type)
    return { ...base, format: formatOf(p.type), type: type === undefined || type === 'array' ? 'string' : type }
  }
  const required = r.params.filter((p) => p.required).map((p) => p.name)
  const schema = {
    type: 'object', description: r.description ?? undefined, required: required.length > 0 ? required : undefined,
    properties: Object.fromEntries(r.params.map((p) => [p.name, typeSchema(p.type)])),
  }
  const post = op([{ name: 'args', required: true, in: 'body', schema }, ref('preferParams')])
  return r.volatility === 'v' ? { post } : { get: op(r.params.map(inQuery)), post }
}

export function openApi(cache: RestCache, tables: Table[], routines: Routine[], schemaComment: string | null, proxy: string): Json {
  const url = new URL(proxy)
  const about = splitComment(schemaComment)
  const definitions = tables.map((t) => {
    const required = [...t.columns.values()].filter((c) => !c.nullable).map((c) => c.name)
    const properties = Object.fromEntries([...t.columns.values()].map((c) => [c.name, property(cache, t, c)]))
    return [t.name, { description: t.description ?? undefined, required: required.length > 0 ? required : undefined, properties, type: 'object' }]
  })
  const forTable = tables.flatMap((t): [string, Json][] => [
    [`body.${t.name}`, { name: t.name, description: t.name, required: false, in: 'body', schema: { $ref: `#/definitions/${t.name}` } }],
    ...[...t.columns.values()].map((c): [string, Json] => [`rowFilter.${t.name}.${c.name}`, { ...queryParam(c.name, ''), description: c.description ?? undefined }]),
  ])
  const root = { get: { tags: ['Introspection'], summary: 'OpenAPI description (this document)', produces: ['application/openapi+json', 'application/json'], responses: { 200: { description: 'OK' } } } }
  const security = cache.config.openApiSecurity
  return {
    swagger: '2.0',
    info: { version: '14.18', title: about.summary ?? 'PostgREST API', description: about.description ?? (about.summary === undefined ? 'This is a dynamic API generated by PostgREST' : '') },
    host: `${url.hostname}:${url.port || (url.protocol === 'https:' ? 443 : 80)}`,
    basePath: url.pathname,
    schemes: [url.protocol.slice(0, -1)],
    consumes: [...JSON_TYPES, 'text/csv'],
    produces: [...JSON_TYPES, 'text/csv'],
    paths: { '/': root, ...Object.fromEntries(tables.map((t) => [`/${t.name}`, tablePath(t)])), ...Object.fromEntries(routines.map((r) => [`/rpc/${r.name}`, routinePath(r)])) },
    definitions: Object.fromEntries(definitions),
    parameters: { ...COMMON, ...Object.fromEntries(forTable) },
    ...(security ? { securityDefinitions: { JWT: { description: 'Add the token prepending "Bearer " (without quotes) to it', type: 'apiKey', name: 'Authorization', in: 'header' } }, security: [{ JWT: [] }] } : {}),
    externalDocs: { description: 'PostgREST Documentation', url: 'https://postgrest.org/en/v14/references/api.html' },
  }
}
