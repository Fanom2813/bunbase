/**
 * Admin API (/admin/v1/*): what `bunbase migrate` and `status`, hosts and scripts
 * use on a running server. Every endpoint requires the service_role key. Studio
 * has its own API, in src/studio.
 */
import { sha256Hex } from '../crypto.js'
import { jsonResponse as json } from '../http.js'
import { steersRuntime } from '../functions/process.js'
import { applyAuthSettingsPatch, saveAuthSettings, type AuthSettings } from '../auth/settings.js'
import { DEFAULT_TWILIO_API_URL } from '../auth/sms.js'

/**
 * The settings as a caller may see them: the Twilio auth token is a secret and
 * is never echoed back, only whether one is set. An edit that leaves the
 * field alone sends no `authToken`, so the stored one is kept.
 */
export function redactSettings(s: AuthSettings): Record<string, unknown> {
  return {
    ...s,
    smsTwilio: { accountSid: s.smsTwilio.accountSid, messageServiceSid: s.smsTwilio.messageServiceSid, authToken: '' },
    smsTwilioAuthTokenSet: s.smsTwilio.authToken !== '',
  }
}
import { pgErrorOf, statusForSqlState } from '../db/errors.js'
import { quoteIdent } from '../db/database.js'
import type { Database } from '../db/database.js'
import type { EngineResults } from '../db/engine.js'
import { splitStatements } from '../db/split-statements.js'
import type { StorageQuotaStatus } from '../storage/handler.js'
import type { RequestContext } from '../types.js'

/**
 * Map any thrown value to an admin error response. Postgres errors get their
 * SQLSTATE-derived status (via PostgREST's mapping) and carry code/detail/hint;
 * everything else is a 500. The `error` field stays a plain string so existing
 * callers keep working.
 */
function adminError(e: unknown): Response {
  const pg = pgErrorOf(e)
  if (pg) {
    return json(statusForSqlState(pg.code), {
      error: pg.message ?? 'database error',
      code: pg.code,
      detail: pg.detail ?? null,
      hint: pg.hint ?? null,
    })
  }
  return json(500, { error: e instanceof Error ? e.message : String(e) })
}

/** Built-in edge-function vars bunbase injects - read-only, can't be edited/deleted. */
const BUILTIN_SECRETS = new Set([
  'SUPABASE_URL', 'SUPABASE_PUBLIC_URL', 'SUPABASE_DB_URL', 'PGHOST', 'PGPORT', 'PGUSER', 'SUPABASE_JWKS',
  'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_PUBLISHABLE_KEYS', 'SUPABASE_SECRET_KEYS',
])

/** What may be listed: the database's URL has its password in it. */
function shown({ SUPABASE_DB_URL: _, ...env }: Record<string, string>): Record<string, string> {
  return env
}

/**
 * SHA-256 digests of every secret value, so a caller can tell a stable
 * fingerprint (like hosted Supabase) without ever sending the plaintext of a
 * custom secret back over the wire.
 */
function secretDigests(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).map(([name, value]) => [name, sha256Hex(value)]))
}

/** Migrations, tables, raw SQL, stats, storage quota, function secrets and auth settings, all gated on the service_role key. */
export class AdminApi {
  constructor(
    private db: Database,
    private info?: {
      /** names of loaded edge functions */
      edgeFunctions: string[]
      /** configured OAuth provider ids */
      oauthProviders: string[]
      /** whether the local dev inbox mailer is mounted at /inbox */
      inbox: boolean
      /** SMS delivery: a custom sender was provided, and where the built-in Twilio provider posts */
      sms?: { custom: boolean; apiUrl?: string }
      /** SHARED runtime auth settings - mutated in place so the auth handler sees changes instantly */
      authSettings?: AuthSettings
      /** the config.toml / env baseline those settings started from, so only edits made here are persisted */
      authSettingsBaseline?: AuthSettings
      /** env vars injected into edge functions */
      functionEnv?: Record<string, string>
      /** keeps a change to those for good */
      persistSecrets?: (change: { set?: Record<string, string>; remove?: string[] }) => void | Promise<void>
      /** storage usage and the runtime project-wide storage quota */
      storage?: {
        quotaStatus(): Promise<StorageQuotaStatus>
        setQuota(bytes: number | null): Promise<void>
      }
    }
  ) {}

  /** Route an /admin/v1/* request to its handler, rejecting any non-service_role caller with a 403. */
  async handle(req: Request, ctx: RequestContext, url: URL): Promise<Response> {
    if (ctx.role !== 'service_role') {
      return json(403, { error: 'admin API requires the service_role key' })
    }
    const path = url.pathname.replace(/^\/admin\/v1\/?/, '')
    const method = req.method.toUpperCase()

    try {
      if (path === 'tables' && method === 'GET') return await this.listTables(url)
      if (path === 'sql' && method === 'POST') return await this.runSql(req)
      if (path === 'stats' && method === 'GET') return await this.stats()
      if (path === 'migrations' && method === 'GET') return await this.migrations()
      if (path === 'migrate' && method === 'POST') return await this.runMigrations(req)
      if (path === 'edge-functions' && method === 'GET') {
        const env = shown(this.info?.functionEnv ?? {})
        return json(200, {
          functions: this.info?.edgeFunctions ?? [],
          env,
          builtins: [...BUILTIN_SECRETS],
          digests: secretDigests(env),
        })
      }
      if (path === 'edge-functions/secrets' && method === 'PUT') return await this.putSecrets(req)
      if (path === 'edge-functions/secrets' && method === 'DELETE') return await this.deleteSecret(url)
      if (path === 'auth-config' && method === 'GET') {
        return json(200, {
          providers: this.info?.oauthProviders ?? [],
          inbox: this.info?.inbox ?? false,
          sms: {
            custom: this.info?.sms?.custom ?? false,
            apiUrl: this.info?.sms?.apiUrl ?? DEFAULT_TWILIO_API_URL,
          },
          settings: this.info?.authSettings ? redactSettings(this.info.authSettings) : null,
        })
      }
      if (path === 'auth-config' && method === 'PATCH') return await this.patchAuthSettings(req)
      if (path === 'storage' && method === 'GET') {
        if (!this.info?.storage) return json(404, { error: 'storage is not enabled' })
        return json(200, await this.info.storage.quotaStatus())
      }
      if (path === 'storage' && method === 'PUT') return await this.putStorageQuota(req)
      return json(404, { error: `unknown admin endpoint: ${path}` })
    } catch (e) {
      return adminError(e)
    }
  }

  /**
   * Set (or clear, with null) the project-wide storage quota. Takes effect on
   * the next write with no restart, and is persisted so a restart keeps it.
   * Body: `{ "quota_bytes": <non-negative integer> | null }`. Lowering the quota
   * below current usage deletes nothing; it only refuses writes that would grow
   * usage further.
   */
  private async putStorageQuota(req: Request): Promise<Response> {
    if (!this.info?.storage) return json(404, { error: 'storage is not enabled' })
    const body = (await req.json().catch(() => null)) as { quota_bytes?: unknown } | null
    if (!body || typeof body !== 'object' || !('quota_bytes' in body)) {
      return json(400, { error: 'body must be {"quota_bytes": <bytes> | null}' })
    }
    const q = body.quota_bytes
    if (q !== null && !(typeof q === 'number' && Number.isSafeInteger(q) && q >= 0)) {
      return json(400, { error: 'quota_bytes must be a non-negative integer or null' })
    }
    await this.info.storage.setQuota(q)
    return json(200, await this.info.storage.quotaStatus())
  }

  /**
   * Patch the shared runtime auth settings (signups / anonymous / autoconfirm /
   * password length / disabled providers). Mutates the object the auth handler
   * reads on every request - changes apply instantly - and persists it to
   * auth.config so a restart keeps them.
   */
  private async patchAuthSettings(req: Request): Promise<Response> {
    const settings = this.info?.authSettings
    if (!settings) return json(400, { error: 'auth settings are not configured' })
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object') return json(400, { error: 'a JSON object body is required' })
    // only known OAuth providers can be disabled - reject typos outright
    if (Array.isArray(body.disabledProviders)) {
      const known = this.info?.oauthProviders ?? []
      const unknown = body.disabledProviders.filter((p) => !known.includes(p as string))
      if (unknown.length > 0) return json(400, { error: `unknown provider(s): ${unknown.join(', ')}` })
    }
    const err = applyAuthSettingsPatch(settings, body)
    if (err) return json(400, { error: err })
    await saveAuthSettings(this.db, settings, this.info?.authSettingsBaseline)
    return json(200, { settings: redactSettings(settings) })
  }

  /**
   * Add or replace edge-function secrets. Mutates the live functionEnv object
   * a function's next call reads, so changes apply with no restart. It is kept (not in
   * supabase/functions/.env but beside it, as Studio's are), so a restart finds it. Built-in
   * SUPABASE_* vars are read-only and cannot be overwritten here.
   *
   * Body: { secrets: { NAME: value, ... } } - names must be valid env keys.
   */
  private async putSecrets(req: Request): Promise<Response> {
    const env = this.info?.functionEnv
    if (!env) return json(400, { error: 'edge functions are not configured' })
    const body = (await req.json().catch(() => null)) as { secrets?: Record<string, unknown> } | null
    const secrets = body?.secrets
    if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) {
      return json(400, { error: 'body must be { secrets: { NAME: value, ... } }' })
    }
    const names = Object.keys(secrets)
    if (names.length === 0) return json(400, { error: 'at least one secret is required' })
    for (const name of names) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        return json(400, { error: `invalid secret name "${name}" - use letters, digits, and underscores` })
      }
      if (BUILTIN_SECRETS.has(name)) return json(400, { error: `"${name}" is a built-in and cannot be changed` })
      if (steersRuntime(name)) return json(400, { error: `"${name}" changes how functions are run and can only be set on the server, in supabase/functions/.env` })
      if (typeof secrets[name] !== 'string') return json(400, { error: `value for "${name}" must be a string` })
    }
    for (const name of names) env[name] = secrets[name] as string
    await this.info?.persistSecrets?.({ set: Object.fromEntries(names.map((n) => [n, secrets[n] as string])) })
    return json(200, { ok: true, secrets: secretDigests(shown(env)) })
  }

  /** Delete one custom edge-function secret. Built-ins cannot be deleted. */
  private async deleteSecret(url: URL): Promise<Response> {
    const env = this.info?.functionEnv
    if (!env) return json(400, { error: 'edge functions are not configured' })
    const name = url.searchParams.get('name')
    if (!name) return json(400, { error: 'a secret name is required (?name=)' })
    if (BUILTIN_SECRETS.has(name)) return json(400, { error: `"${name}" is a built-in and cannot be deleted` })
    if (!(name in env)) return json(404, { error: `secret "${name}" not found` })
    delete env[name]
    await this.info?.persistSecrets?.({ remove: [name] })
    return json(200, { ok: true, secrets: secretDigests(shown(env)) })
  }

  /** List a schema's tables and views with columns, primary keys, row counts, and outbound foreign keys. */
  private async listTables(url: URL): Promise<Response> {
    const schema = url.searchParams.get('schema') ?? 'public'
    this.db.invalidateSchemaCache()
    const info = await this.db.getSchemaInfo(schema)
    // information_schema.columns includes views, so flag them.
    //
    // Guarded like the per-table count below: the pgmem preview engine has no
    // information_schema.views, and an unguarded throw here failed the whole
    // request, for a database full of tables. No views on that engine either, so an empty set
    // is the right answer rather than a degraded one.
    let views = new Set<string>()
    try {
      const viewRows = await this.db.query<{ table_name: string }>(
        `select table_name from information_schema.views where table_schema = $1`,
        [schema]
      )
      views = new Set(viewRows.rows.map((v) => v.table_name))
    } catch {
      // engine without information_schema.views - treat everything as a table
    }
    const tables = []
    for (const t of info.tables.values()) {
      // A single table whose count fails (e.g. an engine gap in an RLS policy's
      // correlated subquery on the pgmem preview engine) must not blank the whole
      // table list - fall back to an unknown count for just that table.
      let count: { rows: { n: number }[] }
      try {
        count = await this.db.query<{ n: number }>(
          `select count(*)::int as n from ${quoteIdent(schema)}.${quoteIdent(t.name)}`
        )
      } catch {
        count = { rows: [{ n: -1 }] }
      }
      // foreign keys originating from this table, for column hints
      const fks = info.foreignKeys
        .filter((fk) => fk.srcSchema === schema && fk.srcTable === t.name)
        .map((fk) => ({ columns: fk.srcColumns, target: `${fk.tgtSchema}.${fk.tgtTable}`, targetColumns: fk.tgtColumns }))
      tables.push({
        name: t.name,
        primaryKey: t.primaryKey,
        rowCount: count.rows[0]?.n ?? 0,
        isView: views.has(t.name),
        foreignKeys: fks,
        columns: t.columns.map((c) => ({
          name: c.name,
          type: c.udtName,
          nullable: c.isNullable,
          hasDefault: c.hasDefault,
          isPrimaryKey: c.isPrimaryKey,
        })),
      })
    }
    return json(200, { schema, tables })
  }

  /** Run an arbitrary SQL statement optionally under a SET LOCAL role + JWT claims to preview RLS as anon/authenticated. */
  private async runSql(req: Request): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as {
      query?: string
      /** run as this database role (SET ROLE) */
      role?: string
      /** JWT claims exposed as request.jwt.claims so auth.uid()/auth.jwt() resolve */
      claims?: Record<string, unknown>
    }
    if (!body.query?.trim()) return json(400, { error: 'query is required' })
    const role = body.role?.trim()
    if (role !== undefined && !/^[a-z_][a-z0-9_]{0,62}$/.test(role)) {
      return json(400, { error: 'invalid role name' })
    }
    const started = Date.now()
    try {
      // When a role is requested ("run as anon/authenticated"), execute inside a
      // transaction with SET LOCAL role + request.jwt.claims - the same mechanism
      // the REST layer uses - so role/claims never leak onto the shared connection
      // between concurrent requests. The claims value is passed as a bound
      // parameter, not interpolated.
      // The extended (parameterized) protocol accepts exactly one command per
      // message, so a pasted script used to come back as a 42601 syntax error.
      // Only route multi-statement input down the simple-query path, so a single
      // statement keeps its existing typed decoding untouched.
      const statements = splitStatements(body.query)
      const multi = statements.length > 1

      const res = role
        ? await this.db.withContext({ role, claims: body.claims ?? { role } }, async (q) => {
            // one statement at a time, so role + claims apply to all of them
            let last: EngineResults = { rows: [] }
            for (const stmt of statements) last = await q(stmt)
            return last
          }, { reset: true })
        : multi
          ? await this.runScript(body.query, statements)
          : await this.db.query(body.query, undefined, { reset: true })
      this.db.invalidateSchemaCache()
      return json(200, {
        rows: res.rows.slice(0, 2000),
        rowCount: res.rows.length,
        affectedRows: res.affectedRows ?? null,
        ms: Date.now() - started,
      })
    } catch (e) {
      return adminError(e)
    } finally {
      // On a single-connection engine the caller shares it with everyone, so a
      // bare `SET` here would leak into every later request and every other
      // client. A `SET` inside a transaction survives commit too, so this is
      // needed for the role path as well, not just the plain one.
      await this.db.resetSession().catch(() => {})
    }
  }

  /**
   * Run a multi-statement script and return the last command's result, the way
   * psql and the Supabase SQL editor both report a script.
   *
   * Prefers the engine's single-round-trip simple-query path; an engine without
   * one still works, just one statement per round trip.
   */
  private async runScript(sql: string, statements: string[]): Promise<EngineResults> {
    const viaEngine = await this.db.execMany(sql)
    if (viaEngine) return viaEngine.at(-1) ?? { rows: [] }
    let last: EngineResults = { rows: [] }
    for (const stmt of statements) last = await this.db.query(stmt)
    return last
  }

  /** List applied migrations from supabase_migrations.schema_migrations, ordered by version. */
  private async migrations(): Promise<Response> {
    const res = await this.db.query<{ version: string; name: string | null; applied_at: string }>(
      `select version, name, applied_at from supabase_migrations.schema_migrations order by version`
    )
    // `failed`: the migration the server could not apply at start (rolled back,
    // not in the list above), so a platform can tell the owner instead of
    // leaving them to find it in the log. null when everything applied.
    return json(200, { migrations: res.rows, failed: this.db.migrationFailure })
  }

  /**
   * Apply migrations through the running server.
   *
   * The wasm and pgmem engines cannot be opened by a second process - PGlite is
   * in-process, pgmem is in-memory - so `bunbase migrate` had no way to reach the
   * database a server was serving. It went to a separate one instead and reported
   * success: on wasm that left the ledger claiming a migration whose table did not
   * exist, unrepairable by re-running because the ledger already said applied.
   *
   * Delegating to {@link Database.runMigrations} rather than executing the SQL here
   * is the whole point: ordering, per-migration transactions, the search_path
   * reset, ledger bookkeeping, seed hashing and the pgmem skip-and-warn behaviour
   * all stay in one implementation, so this path cannot drift from the one `start`
   * uses.
   */
  private async runMigrations(req: Request): Promise<Response> {
    const body = (await req.json().catch(() => null)) as {
      migrations?: { name?: unknown; sql?: unknown }[]
      seedSql?: unknown
    } | null
    if (!body || !Array.isArray(body.migrations)) {
      return json(400, { error: 'a JSON body with a migrations array is required' })
    }
    const migrations: { name: string; sql: string }[] = []
    for (const m of body.migrations) {
      if (typeof m?.name !== 'string' || typeof m?.sql !== 'string') {
        return json(400, { error: 'each migration needs a string name and sql' })
      }
      migrations.push({ name: m.name, sql: m.sql })
    }
    const seedSql = typeof body.seedSql === 'string' ? body.seedSql : undefined
    const applied = await this.db.runMigrations(migrations, seedSql)
    return json(200, { applied })
  }

  /**
   * Summary counts (users, buckets, objects, migrations, tables) plus database size and version for
   * hosts, which poll this to meter a project's database size (`dbSizeBytes`),
   * so it stays a cheap read: catalog counts and pg_database_size, no writes.
   */
  private async stats(): Promise<Response> {
    const one = async (sql: string) => (await this.db.query<{ n: number }>(sql)).rows[0]?.n ?? 0
    const users = await one(`select count(*)::int as n from auth.users`)
    const buckets = await one(`select count(*)::int as n from storage.buckets`)
    const objects = await one(`select count(*)::int as n from storage.objects where not is_delete_marker`)
    const migrations = await one(`select count(*)::int as n from supabase_migrations.schema_migrations`)
    const tables = await one(
      `select count(*)::int as n from information_schema.tables where table_schema='public' and table_type='BASE TABLE'`
    )
    const size = await this.db.query<{ b: string | number | null; s: string; v: string }>(
      `select pg_database_size(current_database())::text as b,
              pg_size_pretty(pg_database_size(current_database())) as s, version() as v`
    )
    const row = size.rows[0]
    const bytes = row?.b == null ? NaN : Number(row.b)
    return json(200, {
      users,
      buckets,
      objects,
      migrations,
      tables,
      dbSize: row?.s ?? '?',
      // database size in bytes, for metering; null when the engine cannot report it
      dbSizeBytes: Number.isFinite(bytes) ? bytes : null,
      version: (row?.v ?? '').split(' on ')[0],
    })
  }
}
