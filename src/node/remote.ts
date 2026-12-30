/**
 * The server's side of `bunbase link`: what `db push`, `db pull`, `gen types --linked` and coding assistants ask of a
 * running project, at its own address. Each call carries the project's access token.
 */
import { safeEqual } from '../crypto.js'
import { snapshotSchema, snapshotToJson } from '../db/schema-diff.js'
import { generateTypes } from '../gen-types.js'
import { jsonResponse as json } from '../http.js'
import type { BunbaseBackend } from '../index.js'
import { isConfigPush, type ConfigPush, type ConfigPushResult } from './config-sync.js'
import { ConfigError } from './config-toml.js'
import type { FunctionFolder } from './load-functions.js'
import type { DumpWhat } from './native/dump.js'
import { changeSecrets, deleteFunction, functionFiles, listFunctions, listSecrets } from './remote-files.js'
import { isObject } from '../object.js'
import { BUNBASE_BUILD, STARTED, type MigrationFile } from '../types.js'

export const REMOTE_PATH = '/bunbase/v1'

export interface RemoteProject {
  ref: string
  name: string
  version: string
  /** another one after each start */
  started?: string
}
export interface RemoteMigration {
  version: string
  name: string | null
  statements: string[] | null
}
export interface PushResult {
  applied: string[]
  failed: { name: string; error: string } | null
}

export interface RemoteOptions {
  token: () => string | undefined
  project: { ref: string; name: string }
  backend: () => BunbaseBackend | undefined
  mcp: (req: Request, url: URL) => Promise<Response>
  /** runs one statement or several, and gives the rows of the last */
  sql: (query: string) => Promise<{ rows?: Record<string, unknown>[]; error?: { message: string } }>
  /** the project's settings as a config.toml */
  config: (db: BunbaseBackend['db']) => Promise<string>
  templates: (db: BunbaseBackend['db']) => Promise<Record<string, string>>
  /** compares settings with the project's, and with `apply` starts the project again with them */
  push: (db: BunbaseBackend['db'], push: ConfigPush) => Promise<ConfigPushResult>
  functions: FunctionFolder
  /** what functions get from the project, and reading that again */
  secrets: () => Record<string, string>
  readSecrets: () => Promise<void>
  /** keeps a change of secrets, as Studio's page does, so that what was saved there does not outlive an `unset` or hide a `set` */
  applySecrets: (change: { set?: Record<string, string>; remove?: string[] }) => Promise<void>
  /** `db dump`; undefined where there is no pg_dump */
  dump?: (what: DumpWhat, schemas: string[]) => Promise<string>
}

const isMigration = (m: any): m is MigrationFile => typeof m?.name === 'string' && /^\d+(_[^/\\\0]*)?$/.test(m.name) && typeof m.sql === 'string'

export function remoteAccess(opts: RemoteOptions): (req: Request, url: URL) => Promise<Response> {
  async function route(req: Request, url: URL, { db }: BunbaseBackend): Promise<Response> {
    if (url.pathname === '/mcp') return opts.mcp(req, url)
    const schema = url.searchParams.get('schema') ?? 'public'
    switch (`${req.method} ${url.pathname.slice(REMOTE_PATH.length)}`) {
      case 'GET /project':
        return json(200, { ...opts.project, version: BUNBASE_BUILD, started: STARTED } satisfies RemoteProject)
      case 'GET /config':
        return new Response(await opts.config(db), { headers: { 'content-type': 'text/plain; charset=utf-8' } })
      case 'GET /config/templates':
        return json(200, await opts.templates(db))
      case 'POST /config': {
        const push = await req.json().catch(() => null)
        if (!isConfigPush(push)) return json(400, { message: 'These are not settings that a project takes from elsewhere.' })
        return json(200, await opts.push(db, push))
      }
      case 'GET /functions/list':
        return json(200, listFunctions(opts.functions))
      case 'GET /functions/files':
        return json(200, await functionFiles(opts.functions, url.searchParams.get('name') ?? ''))
      case 'POST /functions/delete':
        await deleteFunction(opts.functions, String((await req.json().catch(() => null))?.name ?? ''))
        return json(200, {})
      case 'GET /secrets':
        return json(200, listSecrets(opts.secrets()))
      case 'POST /secrets': {
        const { set = {}, unset = [] } = (await req.json().catch(() => null)) ?? {}
        if (!isObject(set) || !Object.values(set).every((v) => typeof v === 'string') || !Array.isArray(unset) || !unset.every((n) => typeof n === 'string')) return json(400, { message: 'Secrets are names with a text each.' })
        await changeSecrets(opts.functions.root, set as Record<string, string>, unset)
        await opts.applySecrets({ set: set as Record<string, string>, remove: unset })
        return json(200, {})
      }
      case 'GET /keys': {
        const { anonKey, serviceRoleKey, publishableKey, secretKey } = opts.backend()!
        return json(200, { anon: anonKey, service_role: serviceRoleKey, publishable: publishableKey, secret: secretKey })
      }
      case 'POST /query': {
        const { sql } = (await req.json().catch(() => null)) ?? {}
        if (typeof sql !== 'string' || !sql.trim()) return json(400, { message: 'There is no SQL to run.' })
        const { rows, error } = await opts.sql(sql)
        return error ? json(400, { message: error.message }) : json(200, rows ?? [])
      }
      case 'GET /dump': {
        if (!opts.dump) return json(400, { message: 'Only the native engine can be dumped.' })
        const what = url.searchParams.get('what') ?? 'schema'
        const schemas = url.searchParams.getAll('schema')
        if (what !== 'schema' && what !== 'data' && what !== 'roles') return json(400, { message: 'It can dump schema, data or roles.' })
        return new Response(await opts.dump(what, schemas), { headers: { 'content-type': 'text/plain; charset=utf-8' } })
      }
      case 'POST /migrations/reverted': {
        const versions = (await req.json().catch(() => null))?.versions
        if (!Array.isArray(versions) || !versions.every((v) => typeof v === 'string' && /^\d+$/.test(v))) return json(400, { message: 'A version is a number.' })
        await db.query('delete from supabase_migrations.schema_migrations where version = any($1::text[])', [versions])
        return json(200, {})
      }
      case 'GET /migrations':
        return json(200, (await db.query<RemoteMigration>('select version, name, statements from supabase_migrations.schema_migrations order by version')).rows)
      case 'POST /migrations': {
        const list = (await req.json().catch(() => null))?.migrations
        if (!Array.isArray(list) || !list.every(isMigration)) return json(400, { message: 'Each migration needs a name that starts with its version, and sql.' })
        const applied = await db.runMigrations(list, undefined, { stopOnFailure: true })
        const failed = applied.length < list.length ? db.migrationFailure : null
        return json(200, { applied, failed: failed && { name: failed.name, error: failed.error } } satisfies PushResult)
      }
      // `db pull` wrote down what the database has already
      case 'POST /migrations/applied': {
        const m = await req.json().catch(() => null)
        if (!isMigration(m)) return json(400, { message: 'A migration needs a name that starts with its version, and sql.' })
        await db.query('insert into supabase_migrations.schema_migrations (version, name, statements) values ($1, $2, $3) on conflict (version) do nothing', [/^\d+/.exec(m.name)![0], m.name, [m.sql]])
        return json(200, {})
      }
      case 'GET /schema':
        return new Response(snapshotToJson(await snapshotSchema(db, schema)), { headers: { 'content-type': 'application/json' } })
      case 'GET /types': {
        const typeSchemas = url.searchParams.getAll('schema').flatMap((x) => x.split(',')).filter(Boolean)
        return new Response(await generateTypes(db, typeSchemas.length > 0 ? typeSchemas : schema), { headers: { 'content-type': 'text/plain; charset=utf-8' } })
      }
    }
    return json(404, { message: `This Bunbase (${BUNBASE_BUILD}) does not have that: is it older than yours?` })
  }

  return async (req, url) => {
    const token = opts.token()
    if (!token || !safeEqual(req.headers.get('authorization') ?? '', `Bearer ${token}`)) {
      return json(401, { message: "This needs the project's access token. Studio shows it under Connect." })
    }
    const backend = opts.backend()
    if (!backend) return json(503, { message: 'The project is starting.' })
    if (backend.db.engine.minimalBootstrap) return json(501, { message: 'The memory engine does not have this: use native or wasm.' })
    return route(req, url, backend).catch((e: Error) => json(e instanceof ConfigError ? 400 : 500, { message: e.message }))
  }
}
