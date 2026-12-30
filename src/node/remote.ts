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
  /** the project's settings as a config.toml */
  config: (db: BunbaseBackend['db']) => Promise<string>
  templates: (db: BunbaseBackend['db']) => Promise<Record<string, string>>
  /** compares settings with the project's, and with `apply` starts the project again with them */
  push: (db: BunbaseBackend['db'], push: ConfigPush) => Promise<ConfigPushResult>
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
      case 'GET /types':
        return new Response(await generateTypes(db, schema), { headers: { 'content-type': 'text/plain; charset=utf-8' } })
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
