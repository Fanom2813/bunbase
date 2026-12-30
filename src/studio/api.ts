/**
 * The API behind Studio's pages (`/api/*`), answered from the backend in this
 * process. It covers what Studio's own server does when self-hosted, route by route
 * (supabase/supabase, apps/studio/routes/api). SQL runs on the database directly;
 * users and files go through the same Auth and Storage APIs an app uses.
 */
import { STARTED } from '../types.js'
import { readdir, stat } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { jsonResponse } from '../http.js'
import { generateTypes, type BunbaseBackend } from '../index.js'
import { LINTS_SQL } from './lints-sql.js'
import { StudioLogs } from './logs.js'
import { aiFromEnv, chatMessages, complete as aiComplete, deltas as aiDeltas, schemaSummary, SYSTEM as aiSystem, uiStream } from './ai.js'
import { isOwnVariable } from '../node/config-file.js'
import { handleMcp } from './mcp.js'
import { Snippets, StudioError } from './snippets.js'
import { runReadOnly, runStudioSql, type StudioSqlResult } from './sql.js'

export interface StudioApiOptions {
  /** project folder: saved queries and edge functions are under its `supabase/` */
  dir: string
  /** schemas exposed through the REST API */
  dbSchemas?: string[]
  /** REST row cap */
  maxRows?: number
  /** the real server when the database is not the embedded one; shown in the Connect dialog */
  databaseUrl?: string
  /** the port of the embedded one on 127.0.0.1, when it has one */
  databasePort?: number
  /** What the Connect panel shows. The token is made when somebody first looks; `database` is left out when it cannot be reached. */
  connect?: () => { token: string; database?: { port: number; password: string } }
  /** which one it is when a manager runs several */
  project?: { ref: string; name: string }
  /** Edge function secrets: what they are now, and a way to save a change for good (Studio's Edge Functions > Secrets). */
  secrets?: {
    list: () => Record<string, string>
    save: (change: { set?: Record<string, string>; remove?: string[] }) => Promise<void>
  }
}

const NAME = 'Bunbase'
const EPOCH = '2021-08-02T06:40:40.646Z'
const PLAN = { id: 'enterprise', name: 'Enterprise' }
export const PROJECT = {
  id: 1,
  ref: 'default',
  name: NAME,
  organization_id: 1,
  cloud_provider: 'localhost',
  status: 'ACTIVE_HEALTHY',
  region: 'local',
  inserted_at: EPOCH,
}
export const ORG = { id: 1, name: NAME, slug: 'default-org-slug', billing_email: '', plan: PLAN }

/**
 * Pages for what Bunbase does not have: analytics buckets, the `wrappers` extension with which Studio shows vector
 * buckets (their API works), and forwarding logs to another company's service. Hidden rather than shown broken.
 */
const DISABLED_FEATURES = ['storage:vectors', 'storage:analytics', 'project_settings:log_drains']

const json = (body: unknown, status = 200) => jsonResponse(status, body)
const failure = (status: number, message: string) => json({ error: { message }, message }, status)

type Body = Record<string, any>

export class StudioApi {
  readonly logs: StudioLogs
  private snippets: Snippets
  private functionsDir: string
  private db: { host: string; port: number; name: string; user: string }

  private info = PROJECT
  /** the model and key of the project's owner, from the environment (src/studio/ai.ts) */
  private ai = aiFromEnv()

  constructor(
    private backend: BunbaseBackend,
    private opts: StudioApiOptions
  ) {
    if (opts.project) this.info = { ...PROJECT, ...opts.project }
    this.snippets = new Snippets(join(opts.dir, 'supabase', 'snippets'))
    this.functionsDir = resolve(opts.dir, 'supabase', 'functions')
    this.logs = new StudioLogs(backend)
    const url = opts.databaseUrl ? new URL(opts.databaseUrl) : null
    this.db = {
      host: url?.hostname || '127.0.0.1',
      port: Number(url?.port) || opts.databasePort || 5432,
      name: url?.pathname.slice(1) || 'postgres',
      user: decodeURIComponent(url?.username ?? '') || 'postgres',
    }
  }

  get schemas(): string[] {
    return this.opts.dbSchemas?.length ? this.opts.dbSchemas : ['public']
  }

  /** `apiUrl` is where the visitor's browser reaches the backend. */
  async handle(req: Request, url: URL, apiUrl: string): Promise<Response> {
    try {
      const path = url.pathname.slice('/api'.length).replace(/\/+$/, '')
      return (await this.route(req, path, url.searchParams, apiUrl)) ?? failure(404, `Not available in ${NAME}: ${path}`)
    } catch (e) {
      if (e instanceof StudioError) return failure(e.status, e.message)
      if (e instanceof SyntaxError) return failure(400, 'Invalid JSON')
      this.backend.logs.push(`[studio] ${e instanceof Error ? e.message : e}`, 'error')
      return failure(500, 'Internal Server Error')
    }
  }

  sql(query: string): Promise<StudioSqlResult> {
    return runStudioSql(this.backend.db, query)
  }

  /** One query that can read every table and change nothing. */
  readOnlySql(query: string): Promise<unknown[]> {
    return runReadOnly(this.backend.db, 'bunbase.read_only($1)', [query])
  }

  get anonKey(): string {
    return this.backend.anonKey
  }

  async types(schemas = this.schemas): Promise<string> {
    return generateTypes(this.backend.db, schemas)
  }

  async lints(): Promise<StudioSqlResult> {
    // The checks find exposed schemas in this setting. `set local` needs a transaction: a script is one.
    return this.sql(`set local pgrst.db_schemas = '${this.schemas.join(',').replaceAll("'", "''")}';\n${LINTS_SQL}`)
  }

  async listMigrations(): Promise<StudioSqlResult> {
    const res = await this.sql('select version, name from supabase_migrations.schema_migrations order by version')
    return res.error?.code === '42P01' ? { rows: [] } : res
  }

  /** Run a migration and record it, together or not at all. */
  async applyMigration(query: string, name = ''): Promise<StudioSqlResult> {
    const init = await this.sql(`create schema if not exists supabase_migrations;
      create table if not exists supabase_migrations.schema_migrations (version text not null primary key);
      alter table supabase_migrations.schema_migrations add column if not exists statements text[];
      alter table supabase_migrations.schema_migrations add column if not exists name text;`)
    if (init.error) return init
    const tag = `$bb${crypto.randomUUID().replaceAll('-', '')}$`
    const quote = (s: string) => tag + s + tag
    return this.sql(`begin;\n${query}\n;\ninsert into supabase_migrations.schema_migrations (version, name, statements)
      values (to_char(current_timestamp, 'YYYYMMDDHH24MISS'), ${quote(name)}, array[${quote(query)}]);\ncommit;`)
  }

  /** Call the backend's own API as `service_role`. */
  private call(method: string, path: string, body?: unknown): Promise<Response> {
    const key = this.backend.serviceRoleKey
    return this.backend.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          apikey: key,
          authorization: `Bearer ${key}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    )
  }

  /** The same call, with a failure in the shape Studio reads. */
  private async ask(method: string, path: string, body?: unknown): Promise<any> {
    const res = await this.call(method, path, body)
    const text = await res.text()
    let data: any = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      data = { message: text }
    }
    if (!res.ok) {
      const message = data?.msg ?? data?.message ?? data?.error_description ?? data?.error ?? res.statusText
      // storage puts the real status in the body of a 400
      const inner = Number(data?.statusCode)
      throw new StudioError(inner >= 400 && inner <= 599 ? inner : res.status, String(message))
    }
    return data
  }

  private async route(req: Request, path: string, q: URLSearchParams, apiUrl: string): Promise<Response | undefined> {
    // HEAD is answered like GET; the server drops the body
    const method = req.method === 'HEAD' ? 'GET' : req.method
    const body = async () => (await req.json()) as Body
    let m: RegExpMatchArray | null

    if ((m = path.match(/^\/platform\/pg-meta\/[^/]+\/query$/)) && method === 'POST') {
      return sqlResponse(await this.sql(String((await body()).query ?? '')))
    }
    if ((m = path.match(/^\/platform\/projects\/[^/]+(\/.*)?$/))) return this.project(req, method, m[1] ?? '', q, apiUrl)
    if ((m = path.match(/^\/platform\/storage\/[^/]+\/buckets(\/.*)?$/))) return this.storage(req, method, m[1] ?? '', q, apiUrl)
    if ((m = path.match(/^\/platform\/auth\/[^/]+\/(.*)$/))) return this.auth(req, method, m[1])
    if ((m = path.match(/^\/v1\/projects\/[^/]+\/(.*)$/))) return this.management(req, method, m[1], q)
    if (path === '/mcp') return handleMcp(this, req, q, apiUrl)
    if (/^\/platform\/integrations\/(?!github\/)[^/]+$/.test(path) && method === 'GET') return json([])

    switch (`${method} ${path}`) {
      case 'GET /platform/profile':
        return json({
          id: 1,
          primary_email: 'admin@localhost',
          username: 'admin',
          first_name: 'Admin',
          last_name: '',
          organizations: [{ ...ORG, projects: [{ ...this.info, connectionString: '' }] }],
        })
      case 'GET /platform/organizations':
        return json([ORG])
      case 'GET /platform/projects':
        return json([this.info])
      case 'GET /platform/organizations/default-org-slug/billing/subscription':
        return json({
          current_period_end: 0,
          current_period_start: 0,
          next_invoice_at: 0,
          usage_billing_enabled: false,
          plan: PLAN,
          addons: [],
          project_addons: [],
          payment_method_type: '',
          billing_via_partner: false,
          billing_partner: 'aws_marketplace',
          customer_balance: 0,
        })
      case 'GET /platform/deployment-mode':
        return json({ is_cli_mode: false })
      case 'GET /platform/integrations/github/authorization':
        return json(null)
      case 'GET /platform/integrations/github/connections':
        return json({ connections: [] })
      case 'GET /platform/integrations/github/repositories':
        return json({ repositories: [] })
      case 'POST /platform/telemetry/event':
        return json({})
      case 'GET /enabled-features-overrides':
        return json({
          disabled_features: [
            ...DISABLED_FEATURES,
            ...(this.logs.available ? [] : ['logs:all']),
            // the parts of Connect that need a database with a port
            ...(this.opts.databasePort || this.opts.databaseUrl ? [] : ['project_connection:show_orms']),
          ],
        })
      case 'GET /get-deployment-commit':
        return json({ commitSha: 'development', commitTime: 'unknown' })
      case 'GET /cli-release-version':
        return json({})
      case 'GET /get-utc-time':
        return json({ utcTime: new Date().toISOString() })
      case 'GET /get-ip-address':
        return json({ ipAddress: req.headers.get('x-real-ip') ?? req.headers.get('x-forwarded-for')?.split(',')[0] })
      case 'GET /get-s3-keys':
        return json({ accessKey: this.backend.s3?.accessKeyId, secretKey: this.backend.s3?.secretAccessKey })
      case 'GET /ai/sql/check-api-key':
        return json({ hasKey: !!this.ai })
      case 'POST /ai/sql/title-v2':
        return this.aiTitle(await body())
      case 'POST /ai/sql/generate-v4':
        return this.aiChat(await body(), req.signal)
      case 'POST /edge-functions/test':
        return this.testFunction(await body(), apiUrl)
    }
    return undefined
  }

  private noAi() {
    return json({ error: 'No AI service is set. Set OPENAI_API_KEY (or BUNBASE_AI_BASE_URL, or ANTHROPIC_API_KEY) and start again.' }, 400)
  }

  private async aiTitle(b: Body): Promise<Response> {
    if (!this.ai) return this.noAi()
    if (typeof b.sql !== 'string' || !b.sql.trim()) return json({ error: 'SQL query is required' }, 400)
    try {
      const text = await aiComplete(this.ai, 'Reply with JSON only: {"title": "...", "description": "..."}. The title is short; leave out the words SQL, Postgres, Query and Database. The description says why the table was made or what the query does.', [{ role: 'user', content: b.sql.slice(0, 20_000) }])
      const parsed = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] ?? '{}')
      return json({ title: String(parsed.title ?? 'Untitled query'), description: String(parsed.description ?? '') })
    } catch (e) {
      return json({ error: `There was an error generating the snippet title: ${(e as Error).message}` }, 500)
    }
  }

  private async aiChat(b: Body, signal: AbortSignal): Promise<Response> {
    if (!this.ai) return this.noAi()
    const messages = chatMessages(b.messages)
    if (messages.length === 0) return json({ error: 'Invalid request body' }, 400)
    const schema = await schemaSummary((sql) => this.backend.db.engine.query(sql) as never).catch(() => '')
    return uiStream(aiDeltas(this.ai, aiSystem(schema), messages, signal))
  }

  // ── /platform/projects/{ref}/… ───────────────────────────────────────

  private async project(
    req: Request,
    method: string,
    path: string,
    q: URLSearchParams,
    apiUrl: string
  ): Promise<Response | undefined> {
    const restUrl = `${apiUrl}/rest/v1/`
    const body = async () => (await req.json()) as Body
    const ids = () => (q.get('ids') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    let m: RegExpMatchArray | null

    if ((m = path.match(/^\/analytics\/endpoints\/([^/]+)$/)) && (method === 'GET' || method === 'POST')) {
      const params = method === 'GET' ? Object.fromEntries(q) : await body()
      return json(await this.logs.endpoint(m[1], params))
    }
    if ((m = path.match(/^\/content\/item\/([^/]+)$/)) && method === 'GET') return json(await this.snippets.get(m[1]))
    if ((m = path.match(/^\/content\/folders\/([^/]+)$/))) {
      if (method === 'GET') return json(await this.snippets.listFolder(q, m[1]))
      if (method === 'PATCH') return json(await this.snippets.renameFolder(m[1], (await body()).name))
    }

    switch (`${method} ${path}`) {
      case 'GET ':
        return json({ ...this.info, connectionString: '', restUrl })
      case 'GET /started':
        return json({ started: STARTED })
      case 'GET /connect':
        return json(this.opts.connect?.() ?? {})
      case 'GET /databases':
        return json([
          {
            cloud_provider: 'localhost',
            connectionString: '',
            connection_string_read_only: '',
            db_host: this.db.host,
            db_name: this.db.name,
            db_port: this.db.port,
            db_user: this.db.user,
            identifier: this.info.ref,
            inserted_at: '',
            region: 'local',
            restUrl,
            size: '',
            status: 'ACTIVE_HEALTHY',
          },
        ])
      case 'GET /settings': {
        const { host, protocol } = new URL(apiUrl)
        return json({
          app_config: { db_schema: 'public', endpoint: host, storage_endpoint: host, protocol: protocol.replace(':', '') },
          cloud_provider: 'AWS',
          db_dns_name: '-',
          db_host: this.db.host,
          db_ip_addr_config: 'legacy',
          db_name: this.db.name,
          db_port: this.db.port,
          db_user: this.db.user,
          inserted_at: EPOCH,
          jwt_secret: this.backend.jwtSecret,
          name: this.info.name,
          ref: this.info.ref,
          region: 'local',
          service_api_keys: [
            { api_key: this.backend.anonKey, name: 'anon key', tags: 'anon' },
            { api_key: this.backend.serviceRoleKey, name: 'service_role key', tags: 'service_role' },
          ],
          ssl_enforced: false,
          status: 'ACTIVE_HEALTHY',
        })
      }
      case 'GET /config/postgrest':
        return json({
          db_anon_role: 'anon',
          db_extra_search_path: 'public, extensions',
          db_schema: this.schemas.join(','),
          jwt_secret: this.backend.jwtSecret,
          max_rows: this.opts.maxRows ?? 1000,
          role_claim_key: '.role',
        })
      case 'GET /config/secrets/update-status':
        return json({ update_status: null })
      case 'GET /infra-monitoring':
        return json({ data: [], yAxisLimit: 0, format: '%', total: 0 })
      case 'GET /run-lints':
        return sqlResponse(await this.lints())
      case 'POST /api-keys/temporary':
        return json({ api_key: this.backend.serviceRoleKey })
      case 'GET /api/rest':
        return this.call('GET', '/rest/v1/')
      case 'POST /api/graphql':
        return this.call('POST', '/graphql/v1', await body())
      case 'GET /content':
        return json(await this.snippets.list(q))
      case 'PUT /content':
        return json(await this.snippets.save(await body()))
      case 'DELETE /content':
        return json(await this.snippets.remove(ids()))
      case 'GET /content/count':
        return json(await this.snippets.count(q.get('name')))
      case 'GET /content/folders':
        return json(await this.snippets.listFolder(q, null))
      case 'POST /content/folders':
        return json(await this.snippets.createFolder((await body()).name), 201)
      case 'DELETE /content/folders':
        return json(await this.snippets.removeFolders(ids()))
    }
    return undefined
  }

  // ── /platform/storage/{ref}/buckets/… ────────────────────────────────

  private async storage(
    req: Request,
    method: string,
    path: string,
    q: URLSearchParams,
    apiUrl: string
  ): Promise<Response | undefined> {
    const body = async () => (await req.json()) as Body
    const bucketBody = (b: Body) => ({
      public: b.public,
      file_size_limit: b.file_size_limit,
      allowed_mime_types: b.allowed_mime_types,
    })
    if (path === '') {
      if (method === 'GET') return json(await this.ask('GET', `/storage/v1/bucket?${q}`))
      if (method === 'POST') {
        const b = await body()
        return json(await this.ask('POST', '/storage/v1/bucket', { id: b.id, name: b.id, ...bucketBody(b) }))
      }
      return undefined
    }
    const [, id, rest = ''] = path.match(/^\/([^/]+)(\/.*)?$/) ?? []
    if (!id) return undefined
    const bucket = decodeURIComponent(id)
    const encode = (p: string) => p.split('/').map(encodeURIComponent).join('/')
    const absolute = (signed: string) => `${apiUrl}/storage/v1${signed}`

    switch (`${method} ${rest}`) {
      case 'GET ':
        return json(await this.ask('GET', `/storage/v1/bucket/${id}`))
      case 'PATCH ':
        return json(await this.ask('PUT', `/storage/v1/bucket/${id}`, { id: bucket, name: bucket, ...bucketBody(await body()) }))
      case 'DELETE ':
        return json(await this.ask('DELETE', `/storage/v1/bucket/${id}`))
      case 'POST /empty':
        return json(await this.ask('POST', `/storage/v1/bucket/${id}/empty`))
      case 'DELETE /objects':
        return json(await this.ask('DELETE', `/storage/v1/object/${id}`, { prefixes: (await body()).paths }))
      case 'POST /objects/list': {
        const { path: prefix = '', options = {} } = await body()
        const defaults = { limit: 100, offset: 0, sortBy: { column: 'name', order: 'asc' } }
        return json(await this.ask('POST', `/storage/v1/object/list/${id}`, { ...defaults, ...options, prefix }))
      }
      case 'POST /objects/list-v2':
        return json(await this.ask('POST', `/storage/v1/object/list-v2/${id}`, await body()))
      case 'POST /objects/move': {
        const { from, to } = await body()
        return json(await this.ask('POST', '/storage/v1/object/move', { bucketId: bucket, sourceKey: from, destinationKey: to }))
      }
      case 'POST /objects/public-url':
        return json({ publicUrl: absolute(`/object/public/${id}/${encode((await body()).path)}`) })
      case 'POST /objects/sign': {
        const { path: file, expiresIn = 86400 } = await body()
        const res = await this.ask('POST', `/storage/v1/object/sign/${id}/${encode(file)}`, { expiresIn })
        return json({ signedUrl: absolute(res.signedURL) })
      }
      case 'POST /objects/sign-multi': {
        const { path: paths, expiresIn = 86400 } = await body()
        const res = (await this.ask('POST', `/storage/v1/object/sign/${id}`, { expiresIn, paths })) as Body[]
        return json(
          res.map((r) => ({ error: r.error, path: r.path, signedUrl: r.signedURL ? absolute(r.signedURL) : null })),
          201
        )
      }
    }
    return undefined
  }

  // ── /platform/auth/{ref}/… ───────────────────────────────────────────

  private async auth(req: Request, method: string, path: string): Promise<Response | undefined> {
    const body = async () => (await req.json()) as Body
    if (method === 'POST' && /^(invite|magiclink|recover|otp)$/.test(path)) {
      const b = await body()
      return json(await this.ask('POST', `/auth/v1/${path}`, path === 'otp' ? { phone: b.phone } : { email: b.email }))
    }
    if (path === 'users' && method === 'POST') return json(await this.ask('POST', '/auth/v1/admin/users', await body()))
    const [, id, factors] = path.match(/^users\/([^/]+)(\/factors)?$/) ?? []
    if (!id) return undefined
    const user = `/auth/v1/admin/users/${id}`
    if (factors) {
      if (method !== 'DELETE') return undefined
      for (const f of (await this.ask('GET', `${user}/factors`)) as Body[]) await this.ask('DELETE', `${user}/factors/${f.id}`)
      return json({ data: null, error: null })
    }
    if (method === 'PATCH') return json(await this.ask('PUT', user, { ban_duration: (await body()).ban_duration }))
    if (method === 'DELETE') return json({ user: await this.ask('DELETE', user) })
    return undefined
  }

  // ── /v1/projects/{ref}/… ─────────────────────────────────────────────

  private async management(req: Request, method: string, path: string, q: URLSearchParams): Promise<Response | undefined> {
    let m: RegExpMatchArray | null
    const key = (name: string, api_key: string) => ({
      name,
      api_key,
      id: name,
      type: 'legacy',
      hash: '',
      prefix: '',
      description: `Legacy ${name} API key`,
    })
    const opaque = (type: string, api_key: string) => ({ ...key('default', api_key), id: type, type, description: `Default ${type} API key` })
    const keys = [
      key('anon', this.backend.anonKey), key('service_role', this.backend.serviceRoleKey),
      opaque('publishable', this.backend.publishableKey), opaque('secret', this.backend.secretKey),
    ]
    if (path === 'secrets' && this.opts.secrets) {
      const store = this.opts.secrets
      if (method === 'GET') {
        return json(Object.entries(store.list()).sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => ({ name, value: new Bun.CryptoHasher('sha256').update(value).digest('hex') })))
      }
      const items = (await req.json().catch(() => null)) as unknown
      if (!Array.isArray(items) || items.length === 0) return failure(400, 'A list is required')
      if (method === 'POST') {
        const set: Record<string, string> = {}
        for (const it of items as { name?: unknown; value?: unknown }[]) {
          const name = typeof it?.name === 'string' ? it.name : ''
          if (!/^[A-Za-z_][A-Za-z0-9_]{0,255}$/.test(name)) return failure(400, `Invalid secret name "${name}": use letters, digits and underscores`)
          if (!isOwnVariable(name)) return failure(400, `"${name}" is not a name for a secret: Bunbase sets it itself (SUPABASE_…), or it changes how functions run`)
          if (typeof it.value !== 'string') return failure(400, `The value of "${name}" must be a string`)
          set[name] = it.value
        }
        await store.save({ set })
        return json({}, 201)
      }
      if (method === 'DELETE') {
        if (!items.every((n) => typeof n === 'string')) return failure(400, 'A list of names is required')
        const bad = (items as string[]).find((n) => !isOwnVariable(n))
        if (bad !== undefined) return failure(400, `"${bad}" is not a name for a secret: Bunbase sets it itself (SUPABASE_…), or it changes how functions run`)
        await store.save({ remove: items as string[] })
        return json({})
      }
    }
    if ((m = path.match(/^api-keys\/([^/]+)$/)) && method === 'GET') {
      const found = keys.find((k) => k.id === m![1])
      return found ? json(found) : failure(404, 'API key not found')
    }
    if ((m = path.match(/^functions\/([^/]+)(\/body)?$/)) && method === 'GET') {
      const fn = (await this.listFunctions()).find((f) => f.slug === decodeURIComponent(m![1]))
      if (!fn) return failure(404, 'Function not found')
      return m[2] ? this.functionFiles(fn.slug) : json(fn)
    }
    const signingKey = {
      id: '00000000-0000-0000-0000-000000000000',
      algorithm: 'HS256',
      public_jwk: '',
      status: 'in_use',
      created_at: '1970-01-01T00:00:00.000Z',
      updated_at: '1970-01-01T00:00:00.000Z',
    }
    switch (`${method} ${path}`) {
      case 'GET api-keys':
        return json(keys)
      case 'GET config/auth/signing-keys':
        return json({ keys: [signingKey] })
      case 'GET config/auth/signing-keys/legacy':
        return json(signingKey)
      case 'GET database/migrations':
        return sqlResponse(await this.listMigrations())
      case 'POST database/migrations': {
        const { query, name } = (await req.json()) as Body
        return sqlResponse(await this.applyMigration(String(query ?? ''), name))
      }
      case 'GET functions':
        return json(await this.listFunctions())
      case 'GET types/typescript':
        return json({ types: await this.types(q.get('included_schemas')?.split(',').filter(Boolean)) })
    }
    return undefined
  }

  // ── Edge Functions ───────────────────────────────────────────────────

  private async listFunctions() {
    const dirs = await readdir(this.functionsDir, { withFileTypes: true }).catch(() => [])
    const found = await Promise.all(
      dirs
        .filter((d) => d.isDirectory() && !/^[._]/.test(d.name))
        .map(async (d) => {
          const folder = join(this.functionsDir, d.name)
          const entry = (await readdir(folder)).find((f) => /^index\.(ts|js|mjs)$/.test(f))
          if (!entry) return []
          const { birthtimeMs, mtimeMs } = await stat(join(folder, entry))
          return [
            {
              id: d.name,
              slug: d.name,
              version: 1,
              name: d.name,
              status: 'ACTIVE',
              entrypoint_path: Bun.pathToFileURL(join(folder, entry)).href,
              created_at: Math.trunc(birthtimeMs),
              updated_at: Math.trunc(mtimeMs),
            },
          ]
        })
    )
    return found.flat().sort((a, b) => a.slug.localeCompare(b.slug))
  }

  /** Every file of a function, as the multipart answer the code viewer reads. */
  private async functionFiles(slug: string): Promise<Response> {
    const folder = join(this.functionsDir, slug)
    const entries = await readdir(folder, { recursive: true, withFileTypes: true })
    const files = entries
      .filter((e) => e.isFile() && !/(^|\/)(\.env|node_modules\/|\.)/.test(relative(folder, join(e.parentPath, e.name))))
      .map((e) => join(e.parentPath, e.name))
      .sort()
    const form = new FormData()
    const size = files.reduce((n, f) => n + Bun.file(f).size, 0)
    form.append(
      'metadata',
      JSON.stringify({ deployment_id: slug, original_size: size, compressed_size: size, module_count: files.length })
    )
    for (const f of files) {
      form.append('file', new Blob([await Bun.file(f).bytes()], { type: 'text/plain' }), relative(folder, f).split(sep).join('/'))
    }
    return new Response(form)
  }

  /** Studio's "Test" panel: send one request to an edge function of this project. */
  private async testFunction(b: Body, apiUrl: string): Promise<Response> {
    const url = URL.parse(String(b.url))
    if (!url || url.host !== new URL(apiUrl).host || !/^\/functions\/v[0-9]+\/[^/]/.test(url.pathname)) {
      return json({ status: 400, error: { message: 'Provided URL is not a valid edge function URL' } }, 400)
    }
    const headers = new Headers({ 'content-type': 'application/json' })
    for (const [name, value] of Object.entries((b.headers ?? {}) as Body)) if (name.trim() && value) headers.set(name.trim(), String(value))
    const method = String(b.method ?? 'POST').toUpperCase()
    const payload = method === 'GET' || method === 'HEAD' ? undefined : typeof b.body === 'string' ? b.body : JSON.stringify(b.body)
    const res = await this.backend.fetch(
      new Request(`http://localhost${url.pathname}${url.search}`, { method, headers, body: payload })
    )
    return json({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() })
  }
}

function sqlResponse(res: StudioSqlResult): Response {
  return res.error ? json(res.error, 400) : json(res.rows)
}
