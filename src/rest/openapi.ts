import type { SchemaInfo } from '../db/database.js'

const TYPES: Record<string, [string, string?]> = {
  int2: ['integer', 'smallint'], int4: ['integer', 'integer'], int8: ['integer', 'bigint'],
  float4: ['number', 'real'], float8: ['number', 'double precision'], numeric: ['number', 'numeric'],
  bool: ['boolean', 'boolean'], json: ['string', 'json'], jsonb: ['string', 'jsonb'],
  text: ['string', 'text'], varchar: ['string', 'character varying'], uuid: ['string', 'uuid'],
  timestamptz: ['string', 'timestamp with time zone'], timestamp: ['string', 'timestamp without time zone'],
  date: ['string', 'date'], bytea: ['string', 'bytea'],
}

/** The Swagger 2.0 document PostgREST serves at the API root: one definition and path per table. */
export function openApiDoc(info: SchemaInfo, schema: string, host: string, version: string, visible: Map<string, Set<string>>, showDefaults: boolean) {
  const definitions: Record<string, unknown> = {}
  const paths: Record<string, unknown> = { '/': { get: { produces: ['application/openapi+json', 'application/json'], responses: { 200: { description: 'OK' } }, summary: 'OpenAPI description (this document)', tags: ['Introspection'] } } }
  for (const t of info.tables.values()) {
    const cols = visible.get(t.name)
    if (!cols) continue
    const properties: Record<string, unknown> = {}
    const required: string[] = []
    for (const c of t.columns) {
      if (!cols.has(c.name)) continue
      const [type, format] = TYPES[c.udtName] ?? ['string', c.udtName]
      properties[c.name] = {
        type, format,
        ...(c.isPrimaryKey ? { description: 'Note:\nThis is a Primary Key.<pk/>' } : {}),
        ...(c.hasDefault && showDefaults ? { default: c.defaultExpr } : {}),
      }
      if (!c.isNullable && !c.hasDefault) required.push(c.name)
    }
    definitions[t.name] = { type: 'object', properties, ...(required.length ? { required } : {}) }
    const ref = { $ref: `#/definitions/${t.name}` }
    paths[`/${t.name}`] = {
      get: { tags: [t.name], responses: { 200: { description: 'OK', schema: { type: 'array', items: ref } }, 206: { description: 'Partial Content' } } },
      post: { tags: [t.name], parameters: [{ $ref: `#/parameters/body.${t.name}` }], responses: { 201: { description: 'Created' } } },
      delete: { tags: [t.name], responses: { 204: { description: 'No Content' } } },
      patch: { tags: [t.name], parameters: [{ $ref: `#/parameters/body.${t.name}` }], responses: { 204: { description: 'No Content' } } },
    }
  }
  const parameters: Record<string, unknown> = {}
  for (const n of Object.keys(definitions)) parameters[`body.${n}`] = { name: n, description: n, required: false, in: 'body', schema: { $ref: `#/definitions/${n}` } }
  return {
    swagger: '2.0',
    info: { description: 'standard public schema', title: 'standard public schema', version },
    host, basePath: '/', schemes: ['http'], consumes: ['application/json', 'application/vnd.pgrst.object+json', 'text/csv'],
    produces: ['application/json', 'application/vnd.pgrst.object+json', 'text/csv'],
    paths, definitions, parameters,
  }
}
