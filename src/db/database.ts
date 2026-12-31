/**
 * The Database facade over a DbEngine: bootstraps a fresh database into a
 * Supabase-shaped project, applies migrations/seeds the way the Supabase CLI
 * does, introspects schema/functions (with caching), and drives the realtime
 * CDC pipeline. Everything above the engine (REST, auth, storage, realtime)
 * goes through this class.
 */
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { sha256Hex } from '../crypto.js'
import { installAuth, minimalAuthSql } from '../auth/gotrue/install.js'
import { BOOTSTRAP_SQL, MINIMAL_BOOTSTRAP_SQL } from './bootstrap.js'
import { PGMQ_SQL, CRON_SQL, NET_SQL, EXT_COMPAT_SQL, VAULT_SQL, SUPABASE_DB_SQL } from './emulated.js'
import { rewriteMigrationSql } from './sql-compat.js'
import { checkPristine, initSnapshot, recordSnapshot } from './pristine.js'

// bunbase's default session search_path (matches bootstrap + Supabase's, with
// the extensions schema on the path). Reset to this before each migration so a
// migration's own `SET search_path` can't leak on a single-connection engine.
const DEFAULT_SEARCH_PATH_SQL = `set search_path to "$user", public, extensions`
import { claimSettings, installClaimFunctions } from './claims.js'
import { createPgliteEngine } from './pglite-engine.js'
import type { DbEngine, EngineResults, EngineTextResult, EngineTx, RunOptions } from './engine.js'
import { escapedLiteral, withLiterals } from './literals.js'
import type { MigrationFailure, MigrationFile, RequestContext } from '../types.js'

/** One column of an introspected table. */
export interface ColumnInfo {
  name: string
  /** underlying pg type name (pg_type.typname / information_schema.udt_name). */
  udtName: string
  isNullable: boolean
  hasDefault: boolean
  /** the default as SQL (an identity column's is `nextval('seq')`), for `Prefer: missing=default` */
  defaultExpr?: string
  isPrimaryKey: boolean
}

/** A foreign-key constraint, with source and target columns paired by position. */
export interface ForeignKey {
  constraintName: string
  srcSchema: string
  srcTable: string
  srcColumns: string[]
  tgtSchema: string
  tgtTable: string
  tgtColumns: string[]
  /** inherited by a view from its tables (a real table's key wins over this one) */
  viaView?: boolean
}

/** An introspected table: its columns and primary-key column names. */
export interface TableInfo {
  schema: string
  name: string
  columns: ColumnInfo[]
  primaryKey: string[]
  /**
   * Column-sets with a uniqueness guarantee (each PRIMARY KEY / UNIQUE
   * constraint, columns in definition order). Used to decide embed cardinality:
   * a foreign key whose columns are a unique key on the referencing side is a
   * one-to-one relationship (PostgREST serializes it as an object, not array).
   */
  uniqueKeys: string[][]
}

/** One argument of a database function. */
export interface FunctionArg {
  name: string
  type: string
}

/** An introspected database function (used to route RPC calls). */
export interface FunctionInfo {
  schema: string
  name: string
  returnsSet: boolean
  returnType: string
  /** pg_type.typtype: b=base, c=composite, p=pseudo, d=domain, e=enum */
  returnTypType: string
  /** pg_proc.provolatile: v=volatile, s=stable, i=immutable. Volatile calls may run DDL. */
  volatility: string
  args: FunctionArg[]
  /** how many of the last arguments have a default value (pg_proc.pronargdefaults) */
  defaults: number
}

/** Introspected shape of one schema: tables keyed by name, plus its foreign keys. */
export interface SchemaInfo {
  tables: Map<string, TableInfo>
  foreignKeys: ForeignKey[]
  /**
   * Functions taking one table's row as their only argument: PostgREST's computed relationships (they return a
   * table's rows, embeddable as `name(*)`) and computed columns (they return a scalar, selectable as `name`).
   */
  computed: ComputedFn[]
}

/** Thrown inside a transaction to roll it back while still handing its result to the caller. */
export class RolledBack extends Error {
  constructor(readonly value: unknown) {
    super('rolled back')
  }
}

export interface ComputedFn {
  name: string
  /** the table whose row it takes */
  table: string
  /** the table it returns rows of; absent for a computed column (scalar result) */
  target?: string
  setof: boolean
}

/** A function that runs a parameterized query, e.g. one bound to a transaction. */
export type Querier = (sql: string, params?: unknown[]) => Promise<EngineResults>

/**
 * A change-data-capture event for one row, shaped like Supabase Realtime's
 * `postgres_changes` payload. Emitted by the SQL trigger on the real engines
 * and synthesized in JS on pg-mem (see {@link Database.emitCdc}).
 */
export interface CdcEvent {
  schema: string
  table: string
  type: 'INSERT' | 'UPDATE' | 'DELETE'
  commit_timestamp: string
  /** post-image; null on DELETE (and on a payload that was too large). */
  record: Record<string, unknown> | null
  /** pre-image; null on INSERT (and on a payload that was too large). */
  old_record: Record<string, unknown> | null
  /** set when the row was dropped from the payload, e.g. 'Payload too large'. */
  errors?: string[]
}

/**
 * The database facade: wraps a {@link DbEngine} with bootstrap, migration
 * application, schema introspection (cached), and the realtime CDC pipeline.
 */
/**
 * A schema's foreign keys, one row per column pair. Straight from pg_catalog: the same listing through
 * information_schema (table_constraints x referential_constraints x key_column_usage twice) took 90 s on
 * PGlite for an app with 134 foreign keys. This returns the same rows in ~15 ms.
 */
export const FK_SQL_PG_CATALOG = `select
   c.conname as constraint_name,
   sn.nspname as src_schema, sc.relname as src_table,
   sa.attname as src_column,
   tn.nspname as tgt_schema, tc.relname as tgt_table,
   ta.attname as tgt_column,
   k.ord::int as ordinal
 from pg_constraint c
 join pg_class sc on sc.oid = c.conrelid
 join pg_namespace sn on sn.oid = sc.relnamespace
 join pg_class tc on tc.oid = c.confrelid
 join pg_namespace tn on tn.oid = tc.relnamespace
 cross join lateral unnest(c.conkey, c.confkey) with ordinality as k(src_att, tgt_att, ord)
 join pg_attribute sa on sa.attrelid = c.conrelid and sa.attnum = k.src_att
 join pg_attribute ta on ta.attrelid = c.confrelid and ta.attnum = k.tgt_att
 where c.contype = 'f'
   and (sn.nspname = $1 or tn.nspname = $1)
 order by c.conname, k.ord`

/** The same listing for pg-mem, which has information_schema but no pg_constraint key arrays. */
export const FK_SQL_INFORMATION_SCHEMA = `select
   tc.constraint_name,
   tc.table_schema as src_schema, tc.table_name as src_table,
   src.column_name as src_column,
   tgt.table_schema as tgt_schema, tgt.table_name as tgt_table,
   tgt.column_name as tgt_column,
   src.ordinal_position as ordinal
 from information_schema.table_constraints tc
 join information_schema.referential_constraints rc
   on rc.constraint_name = tc.constraint_name
  and rc.constraint_schema = tc.constraint_schema
 join information_schema.key_column_usage src
   on src.constraint_name = tc.constraint_name
  and src.constraint_schema = tc.constraint_schema
 join information_schema.key_column_usage tgt
   on tgt.constraint_name = rc.unique_constraint_name
  and tgt.constraint_schema = rc.unique_constraint_schema
  and tgt.ordinal_position = src.ordinal_position
 where tc.constraint_type = 'FOREIGN KEY'
   and (tc.table_schema = $1 or tgt.table_schema = $1)
 order by tc.constraint_name, src.ordinal_position`

/**
 * DDL epoch: a sequence an event trigger bumps after every DDL command that changed something, so a
 * caller can tell whether
 * something it ran changed the schema without re-introspecting. Trigger commands don't count: they
 * don't change what REST serves, nor do temp tables, and realtime installs its CDC triggers while requests are flowing.
 * Sequences aren't transactional, so a rolled-back DDL still bumps it (a spare refresh, never a stale
 * cache). Needs a superuser (event triggers); where it can't be installed (pg-mem, a restricted role)
 * callers fall back to dropping the caches every time.
 */
const DDL_EPOCH_SQL = `
create schema if not exists bunbase;
create sequence if not exists bunbase.ddl_epoch;
-- security definer: it fires for DDL by any role (a temp table in an ordinary user's function),
-- and those roles have no rights on this schema
create or replace function bunbase.bump_ddl_epoch() returns event_trigger
language plpgsql security definer set search_path = pg_catalog as $$
declare changed boolean;
begin
  if tg_event = 'sql_drop' then
    -- (drops are not listed by pg_event_trigger_ddl_commands)
    changed := exists (select from pg_event_trigger_dropped_objects()
                       where not is_temporary and object_type <> 'trigger');
  else
    -- (no commands collected: an \`if not exists\` that found the object, which changed nothing)
    changed := tg_tag not in ('CREATE TRIGGER', 'ALTER TRIGGER')
      and exists (select from pg_event_trigger_ddl_commands()
                  where schema_name is distinct from 'pg_temp');
  end if;
  if changed then
    perform nextval('bunbase.ddl_epoch');
  end if;
end $$;
do $$ begin
  if not exists (select from pg_event_trigger where evtname = 'bunbase_ddl_epoch') then
    create event trigger bunbase_ddl_epoch on ddl_command_end execute function bunbase.bump_ddl_epoch();
  end if;
  if not exists (select from pg_event_trigger where evtname = 'bunbase_ddl_epoch_drop') then
    create event trigger bunbase_ddl_epoch_drop on sql_drop execute function bunbase.bump_ddl_epoch();
  end if;
end $$;`

/**
 * One read as a request's user, in one trip: sets the role and claims for this
 * transaction, then runs `q`, which gives `body` and `n`. The caller makes sure `q`
 * is a single statement, see {@link Database.readJson}.
 */
const READ_JSON_SQL = `
create or replace function bunbase.read_json(
  role text, claims text, q text, count_q text, out body json, out n int, out total int
) language plpgsql as $$
begin
  perform set_config('role', role, true), set_config('request.jwt.claims', claims, true);
  execute q into body, n;
  if count_q is not null then execute count_q into total; end if;
end $$;
revoke all on function bunbase.read_json from public;`

/**
 * Whether each of many users can see one row, as a string of 1s and 0s. `q` gives
 * true when they can. Every check runs in a block that always fails, so that all it
 * did is undone: a policy may keep something about its user in a setting, which the
 * next user must not find. A check that breaks counts as "no".
 */
const VISIBLE_TO_SQL = `
create or replace function bunbase.visible_to(q text, roles text[], claims text[]) returns text
language plpgsql as $$
declare ok boolean; res text := '';
begin
  for i in 1 .. cardinality(roles) loop
    ok := false;
    begin
      perform set_config('role', roles[i], true), set_config('request.jwt.claims', claims[i], true);
      execute q into ok;
      raise exception using errcode = 'TB001';
    exception
      when sqlstate 'TB001' then null;
      when others then ok := false;
    end;
    res := res || case when ok then '1' else '0' end;
  end loop;
  return res;
end $$;
revoke all on function bunbase.visible_to from public;`

/** How long {@link Database.getChangeAccess} may go by what it read. */
const CHANGE_ACCESS_MS = 1000

/** What decides who gets a table's changes. */
export interface ChangeTable {
  rls: boolean
  /** `replica identity full`: changes tell the whole old row, not just its key */
  fullOld: boolean
  pk: string[]
  /** `all`: every column is readable */
  roles: Map<string, { bypass: boolean; all: boolean; columns: Set<string> }>
}

/** JSON.parse, but integers too big for a JavaScript number stay exact, as strings: a key must still find its row. */
function parseExact(json: string): unknown {
  if (!/\d{16}/.test(json)) return JSON.parse(json)
  const exact = (_key: string, v: unknown, at?: { source?: string }): unknown =>
    typeof v === 'number' && at?.source && /^-?\d{16,}$/.test(at.source) && !Number.isSafeInteger(v) ? at.source : v
  return JSON.parse(json, exact)
}

/** Users per trip of {@link Database.visibleTo}, so that none holds a connection for long. */
const VISIBLE_BATCH = 100

/**
 * {@link VISIBLE_TO_SQL} for several rows: `$1` their reads, `$2` their tables, then for each
 * user the place of the row in those, the role and the claims. `open`: every policy is plainly `true`.
 */
const VISIBLE_ROWS_SQL = `
select not exists (
    select from pg_policy where polrelid = to_regclass(($2::text[])[n]) and polcmd in ('r', '*')
      and pg_get_expr(polqual, polrelid) is distinct from 'true'
  ) as open,
  bunbase.visible_to(($1::text[])[n], roles, claims) as v
from (
  select n, array_agg(role order by k) as roles, array_agg(claims order by k) as claims
  from (select n::int, role, claims, k from unnest($3::text[], $4::text[], $5::text[]) with ordinality u(n, role, claims, k)) u
  group by n
) r order by n`

/** A row, by its primary key, and the users who ask to see it. */
export interface RowCheck<U> {
  schema: string
  name: string
  key: Record<string, unknown>
  users: U[]
}

/** What a read gave: JSON text as Postgres wrote it, never parsed here. */
export interface JsonResult {
  body: Uint8Array | string | null
  /** how many rows `body` holds */
  n: number
  /** the exact count, when asked for */
  total: number | null
}

const DDL_EPOCH = `last_value::text || ':' || is_called::text`

/** JSON from a query as text; pg-mem can only hand it over parsed. */
export const jsonText = (v: unknown): string | null =>
  v === null || v === undefined ? null : typeof v === 'string' ? v : JSON.stringify(v)

/** The role and claims a request runs with. */
const contextSql = (ctx: RequestContext): [role: string, claims: string] => [
  ctx.role,
  ctx.claims ? JSON.stringify(ctx.claims) : '',
]

/**
 * The statements that set them. pg_stat_statements keeps the text of a statement that changes the role as it was sent,
 * not with `$1` for its values, so the role has a statement of its own and nobody's claims end up there.
 */
const contextSetup = (ctx: RequestContext): string => {
  const [role, claims] = contextSql(ctx)
  return `select ${claimSettings(claims, ctx.claims)}; set local role = ${escapedLiteral(role)}`
}

export class Database {
  private schemaCache = new Map<string, SchemaInfo>()
  private fnCache = new Map<string, FunctionInfo[]>()
  private cdcListeners = new Set<(e: CdcEvent) => void>()
  private cdcStarted = false
  /**
   * The migration the last {@link runMigrations} call could not apply, or null
   * when every pending migration applied. Set on every engine except pgmem
   * (which skips unsupported migrations with a warning instead).
   */
  migrationFailure: MigrationFailure | null = null

  /** Whether this engine has the DDL epoch (event triggers); see DDL_EPOCH_SQL. */
  private ddlTracked = false
  /** whether bunbase.read_json and bunbase.visible_to are there */
  private oneTripReads = false
  /** The DDL epoch read before the current caches were built; undefined while they're empty. */
  private cacheEpoch: string | undefined

  private constructor(
    public engine: DbEngine,
    private vaultKey?: string
  ) {}

  /** Create a Database on PGlite (default) or any custom DbEngine. */
  static async create(dataDirOrEngine?: string | DbEngine, opts?: { vaultKey?: string }): Promise<Database> {
    const engine =
      dataDirOrEngine && typeof dataDirOrEngine === 'object'
        ? dataDirOrEngine
        : await createPgliteEngine(dataDirOrEngine)
    if (engine.minimalBootstrap) {
      // subset engine (pg-mem): schemas + tables only, no plpgsql/RLS/extensions
      await engine.exec(MINIMAL_BOOTSTRAP_SQL)
      await engine.exec(minimalAuthSql())
    } else {
      await engine.exec(BOOTSTRAP_SQL[0])
      await installAuth(engine)
      // only faster: a database where we may not change them keeps the functions it has
      await installClaimFunctions(engine).catch(() => {})
      await engine.exec(BOOTSTRAP_SQL[1])
      // emulated extensions (pgmq queues, cron, pg_net) - pure SQL, so
      // pgmq.*/cron.*/net.* work with no C extension on either engine
      await engine.exec(PGMQ_SQL)
      await engine.exec(CRON_SQL)
      await engine.exec(NET_SQL)
      await engine.exec(EXT_COMPAT_SQL)
      await engine.exec(VAULT_SQL)
      await engine.exec(SUPABASE_DB_SQL)
      // Vault encryption key, held only in this session GUC (never in a table).
      // Set at the session level so it survives migrations' search_path resets.
      if (opts?.vaultKey) {
        // Where this process runs the server: the key goes in a file beside its data directory, not in it (so not in an archive
        // of it) and in no table, setting or SQL text. Only a superuser can read it, and only through vault._key(). As Supabase keeps
        // its Vault key in a file on the database host, so a connection made straight to Postgres, such as psql, has Vault too.
        let inFile = false
        if (engine.onLog) {
          try {
            const dir = String((await engine.query<{ d: string }>(`select current_setting('data_directory') as d`)).rows[0].d)
            const file = `${dir.replace(/\/+$/, '')}/../bunbase_vault.key`
            // private from the first byte, and replacing what is there, even a link
            const tmp = `${file}.${process.pid}.tmp`
            try {
              writeFileSync(tmp, opts.vaultKey, { mode: 0o600, flag: 'wx' })
              renameSync(tmp, file)
            } catch (e) {
              rmSync(tmp, { force: true })
              throw e
            }
            inFile = true
          } catch {
            // the setting of this program's own connections is all there is then
          }
        }
        if (!inFile) {
          if (engine.setSessionDefaults) await engine.setSessionDefaults({ 'app.settings.vault_key': opts.vaultKey })
          else await engine.query(`select set_config('app.settings.vault_key', $1, false)`, [opts.vaultKey])
        }
      }
      // Seed snapshot bookkeeping is advisory: it must never stop a database from opening.
      await initSnapshot(engine).catch((e) => console.warn(`  seed snapshot: ${(e as Error)?.message ?? e}`))
    }
    const db = new Database(engine, opts?.vaultKey)
    if (!engine.minimalBootstrap) {
      try {
        await engine.exec(DDL_EPOCH_SQL)
        await db.readDdlEpoch()
        db.ddlTracked = true
      } catch {
        // no event triggers here: invalidateIfSchemaChanged always drops the caches
      }
      try {
        await engine.exec(`create schema if not exists bunbase; ${READ_JSON_SQL} ${VISIBLE_TO_SQL}`)
        db.oneTripReads = true
      } catch {
        // not allowed to create it here: reads take a transaction each
      }
    }
    return db
  }

  /**
   * Return the shared connection to a clean session state.
   *
   * PGlite runs everything over one long-lived connection, so a bare `SET`
   * from an ad-hoc query (`/admin/v1/sql`) would otherwise persist into every
   * later request, and into every other client. The case that makes this more
   * than cosmetic is `session_replication_role = 'replica'`, which silently
   * disables foreign-key and trigger enforcement for everyone until restart.
   *
   * `reset all` clears custom GUCs too, which would take the vault key with it
   * (it lives only in this session, never in a table), so re-apply it after.
   */
  /** Run `fn` in one transaction as the engine's own role, with no request context (server-side work such as an auth hook). */
  transaction<T>(fn: (q: Querier) => Promise<T>): Promise<T> {
    return this.engine.transaction((tx) => fn((sql, params) => tx.query(sql, params)))
  }

  async resetSession(): Promise<void> {
    // subset engines (pg-mem) have no session GUCs to leak and no RESET support;
    // pooled engines wipe the connection themselves before it is reused
    if (this.engine.minimalBootstrap || this.engine.pooled) return
    await this.engine.exec('reset all; reset role;')
    if (this.vaultKey) {
      await this.engine.query(`select set_config('app.settings.vault_key', $1, false)`, [this.vaultKey])
    }
  }

  /** Superuser query - used by auth/storage internals and introspection. */
  query<T = any>(sql: string, params?: unknown[], opts?: RunOptions): Promise<EngineResults<T>> {
    return this.engine.query<T>(sql, params, opts)
  }

  /**
   * The first row of a query of our own (superuser) that many requests need, planned once where the engine can do that:
   * see {@link DbEngine.lookup} for what may use it. Times are text or dates, depending on the engine.
   */
  async lookup<T extends object>(sql: string, params: string[]): Promise<T | undefined> {
    const row = await this.engine.lookup?.(`select to_json(q) from (${sql}) q`, params)
    if (row === undefined) return (await this.engine.query<T>(sql, params)).rows[0]
    return row === null ? undefined : (JSON.parse(row) as T)
  }

  /** Run one or more SQL statements with no params (superuser). */
  exec(sql: string): Promise<unknown> {
    return this.engine.exec(sql)
  }

  /**
   * Run a multi-statement script, returning one result per statement.
   * Undefined when the engine has no multi-statement path.
   */
  execMany(sql: string): Promise<EngineResults[]> | undefined {
    return this.engine.execMany?.(sql)
  }

  /** Like {@link execMany}, with every value left as text. Undefined when the engine can't. */
  execText(sql: string): Promise<EngineTextResult[]> | undefined {
    return this.engine.execText?.(sql)
  }

  /**
   * Run `fn` inside a transaction with the request's Postgres role and JWT
   * claims applied via SET LOCAL - this is what makes RLS behave exactly
   * like hosted Supabase.
   */
  async withContext<T>(ctx: RequestContext, fn: (q: Querier) => Promise<T>, opts?: RunOptions): Promise<T> {
    const [role, claims] = contextSql(ctx)
    if (this.engine.pooled) {
      return this.engine.transaction((tx) => fn((sql, params) => tx.query(sql, params)), { ...opts, begin: contextSetup(ctx) })
    }
    return this.engine.transaction(async (tx: EngineTx) => {
      if (this.engine.minimalBootstrap) await tx.query(`select set_config('role', $1, true), set_config('request.jwt.claims', $2, true)`, [role, claims])
      else await tx.exec(contextSetup(ctx))
      return fn((sql, params) => tx.query(sql, params))
    }, opts)
  }

  /**
   * Find out which users row-level security lets see each of some rows. One trip asks
   * about many rows and users at once.
   *
   * @param reached called with those who can see `rows[i]`, a batch at a time and in the
   *   order of `rows`; the batches after it wait for it
   * @param parallel trips to have under way at once
   */
  async visibleTo<U extends { ctx: RequestContext }>(rows: RowCheck<U>[], reached: (i: number, users: U[]) => Promise<void>, parallel: number): Promise<void> {
    const reads = rows.map(({ schema, name, key }) => {
      const relation = `${quoteIdent(schema)}.${quoteIdent(name)}`
      const where = Object.keys(key).map((c, i) => `${quoteIdent(c)} = $${i + 1}`)
      const sql = `select true from ${relation} where ${where.join(' and ')} limit 1`
      const values = Object.values(key)
      return { relation, sql, values, q: this.oneTripReads ? withLiterals(sql, values) : null }
    })
    type Pair = { i: number; user: U }

    /** Which of the pairs may, and the rows whose policies are all plainly `true`. */
    const ask = async (pairs: Pair[]): Promise<{ yes: Set<Pair>; open: Set<number> }> => {
      const yes = new Set<Pair>()
      const open = new Set<number>()
      const perRow = Map.groupBy(pairs, (p) => p.i)
      const at = [...perRow.keys()]
      try {
        if (reads[at[0]].q === null) {
          for (const p of pairs) if ((await this.queryAs(p.user.ctx, reads[p.i].sql, reads[p.i].values).catch(() => null))?.rows.length) yes.add(p)
          return { yes, open }
        }
        const place = new Map(at.map((i, n) => [i, n + 1]))
        const res = await this.engine.query<{ open: boolean; v: string }>(VISIBLE_ROWS_SQL, [
          at.map((i) => reads[i].q),
          at.map((i) => reads[i].relation),
          pairs.map((p) => String(place.get(p.i))),
          pairs.map((p) => p.user.ctx.role),
          pairs.map((p) => contextSql(p.user.ctx)[1]),
        ])
        at.forEach((i, n) => {
          if (res.rows[n].open) open.add(i)
          perRow.get(i)!.forEach((p, k) => res.rows[n].v[k] === '1' && yes.add(p))
        })
      } catch (e) {
        // one row must not cost the others their answer
        if (at.length === 1) console.warn(`realtime: change event dropped: ${(e as Error)?.message ?? e}`)
        else
          for (const one of perRow.values()) {
            const answer = await ask(one)
            for (const p of answer.yes) yes.add(p)
            for (const i of answer.open) open.add(i)
          }
      }
      return { yes, open }
    }

    // First one user of each role. Policies that are all plainly `true` treat everyone in a
    // role alike, so then that is all. Read from the catalog each time, so a changed policy
    // counts at once.
    const firsts = rows.map(({ users }, i) => (reads[i].q === null ? [] : [...new Map(users.map((u) => [u.ctx.role, u])).values()].map((user) => ({ i, user }))))
    const started = firsts.flat()
    const known = started.length > 0 ? await ask(started) : { yes: new Set<Pair>(), open: new Set<number>() }

    // Then the others, in trips that may be about several rows.
    const trips: Pair[][] = []
    let filling: Pair[] | undefined
    const answered = rows.map(({ users }, i) => {
      const may = firsts[i].filter((p) => known.yes.has(p)).map((p) => p.user)
      if (known.open.has(i)) {
        const roles = new Set(may.map((u) => u.ctx.role))
        return users.filter((u) => roles.has(u.ctx.role))
      }
      const asked = new Set(firsts[i].map((p) => p.user))
      for (const user of users) {
        if (asked.has(user)) continue
        if (reads[i].q === null) trips.push([{ i, user }])
        else if (filling && filling.length < VISIBLE_BATCH) filling.push({ i, user })
        else trips.push((filling = [{ i, user }]))
      }
      if (reads[i].q === null) filling = undefined // trips stay in the order of the rows
      return may
    })

    let next = 0
    const tellUpTo = async (i: number): Promise<void> => {
      for (; next <= i; next++) if (answered[next].length > 0) await reached(next, answered[next])
    }
    let taken = 0
    let told: Promise<void> = Promise.resolve()
    const work = async (): Promise<void> => {
      while (taken < trips.length) {
        const pairs = trips[taken++]
        const before = told
        const asked = ask(pairs)
        await (told = (async () => {
          const [{ yes }] = await Promise.all([asked, before])
          for (const [i, list] of Map.groupBy(pairs, (p) => p.i)) {
            await tellUpTo(i)
            const users = list.filter((p) => yes.has(p)).map((p) => p.user)
            if (users.length > 0) await reached(i, users)
          }
        })())
      }
    }
    await Promise.all(Array.from({ length: Math.min(parallel, trips.length) }, work))
    await tellUpTo(rows.length - 1)
  }

  /** Run one statement as the request's user: {@link withContext} in a single trip where possible. */
  queryAs<T = any>(ctx: RequestContext, sql: string, params: unknown[] = []): Promise<EngineResults<T>> {
    return (
      this.engine.queryAfter?.<T>(contextSetup(ctx), sql, params) ??
      this.withContext(ctx, (query) => query(sql, params) as Promise<EngineResults<T>>)
    )
  }

  /**
   * Run a query as the request's user and pass its JSON on as Postgres wrote it.
   *
   * @param sql gives one row: `body` (json) and `n` (how many rows that holds)
   * @param countSql gives the exact count, if wanted
   * @param mayRunDdl the query calls a volatile function: drop the schema caches if it changed the schema
   */
  async readJson(ctx: RequestContext, sql: string, countSql?: string, mayRunDdl = false, rollback = false, limit?: [number, (n: number) => Error]): Promise<JsonResult> {
    // plpgsql's EXECUTE would run a second statement smuggled into `sql`. Without a
    // semicolon there can't be one; with one, even inside a value, Postgres gets to refuse it.
    if (this.oneTripReads && !rollback && !limit && !sql.includes(';') && !countSql?.includes(';')) {
      const epoch = mayRunDdl && this.ddlTracked && this.cacheEpoch !== undefined
      // the epoch is read after the function has run, and with our rights, not the user's
      const text = `select r.body::text, r.n, r.total${epoch ? `, (select ${DDL_EPOCH} from bunbase.ddl_epoch)` : ''} from bunbase.read_json($1, $2, $3, $4) r`
      const params = [...contextSql(ctx), sql, countSql ?? null]
      let row: unknown[]
      if (this.engine.queryRaw) {
        row = await this.engine.queryRaw(text, params)
      } else {
        row = Object.values((await this.engine.query<Record<string, unknown>>(text, params)).rows[0])
      }
      if (epoch) {
        if (String(row[3]) !== this.cacheEpoch) this.invalidateSchemaCache()
      } else if (mayRunDdl) await this.invalidateIfSchemaChanged()
      return {
        body: row[0] as JsonResult['body'],
        n: Number(row[1]),
        total: row[2] === null ? null : Number(row[2]),
      }
    }
    const full = !this.engine.minimalBootstrap
    const run = this.withContext(ctx, async (query) => {
      const res = await query(full ? `select body::text, n from (${sql}) _q` : sql, [])
      const { body, n } = res.rows[0] as { body: unknown; n: number }
      const total = countSql ? (((await query(countSql, [])).rows[0] as { count: number }).count) : null
      const result = { body: jsonText(body), n, total }
      if (limit && n > limit[0]) throw limit[1](n) // rolls the call back
      if (rollback) throw new RolledBack(result) // `Prefer: tx=rollback`: answer as if it ran, keep nothing
      return result
    }).catch((e) => {
      if (e instanceof RolledBack) return e.value as JsonResult
      throw e
    })
    return mayRunDdl ? run.finally(() => this.invalidateIfSchemaChanged()) : run
  }

  // ── Migrations (Supabase CLI conventions) ────────────────────────────

  /**
   * Apply any not-yet-recorded migrations (in lexicographic version order) and
   * an optional seed, each in its own transaction, then invalidate the schema
   * cache. Returns the names of what was applied this run.
   *
   * A migration that fails rolls back, is not recorded, and is kept in
   * {@link migrationFailure}. With `stopOnFailure` (what server start uses) the
   * call then stops applying migrations and returns normally, so the database
   * keeps serving the schema that did apply; later migrations wait, because they
   * may depend on the one that failed and must apply in version order. The seed
   * is still attempted: it is non-fatal and transactional either way.
   *
   * @throws whatever a migration throws, unless `stopOnFailure` is set or the
   *   engine is pg-mem, where an unsupported migration is skipped with a warning.
   */
  async runMigrations(
    migrations: MigrationFile[],
    seedSql?: string,
    opts: { stopOnFailure?: boolean } = {}
  ): Promise<string[]> {
    const applied: string[] = []
    let failure: MigrationFailure | null = null
    // A database still holding only what the files produced stays that way after
    // more of the files apply, so its seed snapshot moves forward with them.
    const wasPristine = this.engine.minimalBootstrap
      ? false
      : await checkPristine(this.engine).then((s) => s.pristine, () => false)
    // Plain code-unit comparison (not localeCompare, which is locale-dependent
    // and can reorder `_`/digits) so migrations apply in the same order on every
    // machine, matching the Supabase CLI's lexicographic version ordering.
    const sorted = [...migrations].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const [i, m] of sorted.entries()) {
      const version = m.name.match(/^(\d+)/)?.[1] ?? m.name
      const seen = await this.engine.query(
        `select 1 from supabase_migrations.schema_migrations where version = $1`,
        [version]
      )
      if (seen.rows.length > 0) continue
      const applyMigration = () =>
        this.engine.transaction(async (tx) => {
          // The Supabase CLI applies each migration on a fresh connection, so a
          // top-level `SET search_path TO ''` in one file never leaks to the next.
          // bunbase runs every migration on one connection, so reset to the
          // default first - otherwise a hardened migration's search_path change
          // breaks unqualified calls (e.g. gen_random_bytes) in later files.
          await tx.exec(DEFAULT_SEARCH_PATH_SQL)
          await tx.exec(rewriteMigrationSql(m.sql))
          await tx.query(
            `insert into supabase_migrations.schema_migrations (version, name, statements)
             values ($1, $2, $3)`,
            [version, m.name, [m.sql]]
          )
        })
      try {
        await applyMigration()
        applied.push(m.name)
      } catch (e) {
        // The pgmem preview engine is a Postgres subset; a migration may use a
        // feature it doesn't implement. Skip it (with a warning) rather than
        // aborting startup, so the rest of the schema still comes up for local dev.
        if (this.engine.minimalBootstrap) {
          console.warn(
            `  [pgmem] skipped migration ${m.name}: ${(e as Error)?.message?.split('\n')[0] ?? e}`
          )
          continue
        }
        const pending: string[] = []
        for (const later of sorted.slice(i + 1)) {
          const v = later.name.match(/^(\d+)/)?.[1] ?? later.name
          const done = await this.engine.query(
            `select 1 from supabase_migrations.schema_migrations where version = $1`,
            [v]
          )
          if (done.rows.length === 0) pending.push(later.name)
        }
        failure = {
          name: m.name,
          error: (e as Error)?.message?.split('\n')[0] ?? String(e),
          code: typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : undefined,
          skipped: pending,
          at: new Date().toISOString(),
        }
        this.migrationFailure = failure
        if (!opts.stopOnFailure) throw e
        // A migration that fails on the data already in the database (a CHECK
        // the existing rows violate, a NOT NULL on a column with nulls) must not
        // take the database down. It used to: the error aborted startup, the
        // process exited, the container restarted into the same migration, and
        // the app was unreachable until someone edited the file - with the
        // schema that did apply, and every row, perfectly healthy all along.
        // The transaction rolled back and nothing was recorded, so a corrected
        // file applies on the next start. The caller reports it (see createBackend).
        break
      }
    }
    if (!failure) this.migrationFailure = null
    if (seedSql) {
      const hash = sha256Hex(seedSql)
      const seen = await this.engine.query(
        `select 1 from supabase_migrations.seed_files where path = 'supabase/seed.sql' and hash = $1`,
        [hash]
      )
      if (seen.rows.length === 0) {
        try {
          await this.engine.transaction(async (tx) => {
            await tx.exec(DEFAULT_SEARCH_PATH_SQL)
            await tx.exec(rewriteMigrationSql(seedSql))
            await tx.query(
              `insert into supabase_migrations.seed_files (path, hash) values ('supabase/seed.sql', $1)
               on conflict (path) do update set hash = excluded.hash, applied_at = now()`,
              [hash]
            )
          })
          applied.push('seed.sql')
        } catch (e) {
          // A failed seed must not take the server down. Seeding runs whenever
          // seed.sql's hash changes, so an edited seed meets a database that
          // already holds the old rows and dies on a duplicate key — and a
          // migration failure aborts startup, so the seed then references
          // tables that were never created. Neither says anything about the
          // database's health: the schema is applied, the data is intact, and
          // every request would have been served fine. Aborting turned an
          // untidy seed file into a permanently unreachable project.
          //
          // The transaction rolled back, and the hash is deliberately NOT
          // recorded, so fixing seed.sql makes the next start apply it.
          console.warn(
            `  seed skipped: ${(e as Error)?.message?.split('\n')[0] ?? e}\n` +
              `  (supabase/seed.sql did not apply; the database is otherwise up to date)`
          )
        }
      }
    }
    if (applied.length > 0) {
      // a migration/seed may have left the session search_path at '' - restore
      // the default so runtime queries resolve extension functions unqualified
      await this.engine.exec(DEFAULT_SEARCH_PATH_SQL)
      this.invalidateSchemaCache()
      if (wasPristine) {
        await recordSnapshot(this.engine).catch((e) => console.warn(`  seed snapshot: ${(e as Error)?.message ?? e}`))
      }
    }
    return applied
  }

  /** Every migration recorded as applied, oldest version first. */
  async listAppliedMigrations(): Promise<{ version: string; name: string | null }[]> {
    const res = await this.engine.query<{ version: string; name: string | null }>(
      `select version, name from supabase_migrations.schema_migrations order by version`
    )
    return res.rows
  }

  // ── Introspection ────────────────────────────────────────────────────

  /** Goes up whenever {@link invalidateSchemaCache} drops the caches, for those kept elsewhere. */
  schemaVersion = 0

  /** SQL for the DDL epoch, to run after something that may have changed the schema; then tell {@link sawEpoch}. */
  epochSql(): string | undefined {
    return this.ddlTracked && this.cacheEpoch !== undefined ? `select ${DDL_EPOCH} from bunbase.ddl_epoch` : undefined
  }

  sawEpoch(epoch: string): void {
    if (epoch !== this.cacheEpoch) this.invalidateSchemaCache()
  }

  /** Drop all cached introspection; call after any DDL changes the schema. */
  invalidateSchemaCache(): void {
    this.schemaVersion++
    this.schemaCache.clear()
    this.fnCache.clear()
    this.changeAccess.clear()
    this.cacheEpoch = undefined
  }

  /**
   * On a cache miss, before introspecting: note the DDL epoch the caches are being built against
   * (read first, so DDL that lands during the introspection counts as a change, never as cached).
   */
  async noteCacheEpoch(): Promise<void> {
    if (!this.ddlTracked || this.cacheEpoch !== undefined) return
    try {
      this.cacheEpoch = await this.readDdlEpoch()
    } catch {
      this.ddlTracked = false
    }
  }

  private async readDdlEpoch(): Promise<string> {
    const res = await this.engine.query<{ v: string }>(
      `select ${DDL_EPOCH} as v from bunbase.ddl_epoch`
    )
    return res.rows[0].v
  }

  /**
   * After something that MAY have run DDL (a VOLATILE RPC): drop the introspection caches only when
   * the schema did change. Dropping them on every call made each RPC cost the next REST request a full
   * re-introspection: ~40 s on a 649-migration schema (RingCode, 2026-11-19). Engines without the DDL
   * epoch drop them every time, as before.
   */
  async invalidateIfSchemaChanged(): Promise<void> {
    if (!this.ddlTracked) return this.invalidateSchemaCache()
    // nothing cached: nothing can be stale
    if (this.cacheEpoch === undefined) return
    let now: string
    try {
      now = await this.readDdlEpoch()
    } catch {
      return this.invalidateSchemaCache()
    }
    if (now !== this.cacheEpoch) this.invalidateSchemaCache()
  }

  /** Introspect a schema's tables, columns, PKs, and FKs. Cached per schema. */
  async getSchemaInfo(schema: string): Promise<SchemaInfo> {
    const cached = this.schemaCache.get(schema)
    if (cached) return cached
    await this.noteCacheEpoch()

    const cols = await this.engine.query<{
      table_name: string
      column_name: string
      udt_name: string
      is_nullable: string
      has_default: boolean
    }>(
      `select table_name, column_name, udt_name, is_nullable,
              (column_default is not null or is_identity = 'YES') as has_default
       from information_schema.columns
       where table_schema = $1
       order by ordinal_position`,
      [schema]
    )

    const pks = await this.engine.query<{ table_name: string; column_name: string }>(
      `select kcu.table_name, kcu.column_name
       from information_schema.table_constraints tc
       join information_schema.key_column_usage kcu
         on kcu.constraint_name = tc.constraint_name
        and kcu.constraint_schema = tc.constraint_schema
       where tc.constraint_type = 'PRIMARY KEY' and tc.table_schema = $1`,
      [schema]
    )

    // PRIMARY KEY + UNIQUE constraints, grouped per constraint (in column order)
    // so embed cardinality can tell one-to-one from one-to-many.
    const uniq = await this.engine.query<{
      table_name: string
      constraint_name: string
      column_name: string
      ordinal: number
    }>(
      `select kcu.table_name, kcu.constraint_name, kcu.column_name, kcu.ordinal_position as ordinal
       from information_schema.table_constraints tc
       join information_schema.key_column_usage kcu
         on kcu.constraint_name = tc.constraint_name
        and kcu.constraint_schema = tc.constraint_schema
       where tc.constraint_type in ('PRIMARY KEY', 'UNIQUE') and tc.table_schema = $1
       order by kcu.constraint_name, kcu.ordinal_position`,
      [schema]
    )
    // table -> constraint -> ordered column list
    const uniqByTable = new Map<string, Map<string, string[]>>()
    for (const u of uniq.rows) {
      if (!uniqByTable.has(u.table_name)) uniqByTable.set(u.table_name, new Map())
      const byConstraint = uniqByTable.get(u.table_name)!
      if (!byConstraint.has(u.constraint_name)) byConstraint.set(u.constraint_name, [])
      byConstraint.get(u.constraint_name)!.push(u.column_name)
    }

    const fks = await this.engine.query<{
      constraint_name: string
      src_schema: string
      src_table: string
      src_column: string
      tgt_schema: string
      tgt_table: string
      tgt_column: string
      ordinal: number
    }>(
      this.engine.minimalBootstrap ? FK_SQL_INFORMATION_SCHEMA : FK_SQL_PG_CATALOG,
      [schema]
    )

    const pkSet = new Map<string, Set<string>>()
    for (const pk of pks.rows) {
      if (!pkSet.has(pk.table_name)) pkSet.set(pk.table_name, new Set())
      pkSet.get(pk.table_name)!.add(pk.column_name)
    }

    const tables = new Map<string, TableInfo>()
    for (const c of cols.rows) {
      if (!tables.has(c.table_name)) {
        tables.set(c.table_name, {
          schema,
          name: c.table_name,
          columns: [],
          primaryKey: [...(pkSet.get(c.table_name) ?? [])],
          uniqueKeys: [...(uniqByTable.get(c.table_name)?.values() ?? [])],
        })
      }
      tables.get(c.table_name)!.columns.push({
        name: c.column_name,
        udtName: c.udt_name,
        isNullable: c.is_nullable === 'YES',
        hasDefault: c.has_default,
        isPrimaryKey: pkSet.get(c.table_name)?.has(c.column_name) ?? false,
      })
    }

    // the defaults as SQL: PostgREST evaluates them for every row of a `missing=default` insert
    const defaults = await this.engine
      .query<{ table_name: string; column_name: string; def: string | null }>(
        `select table_name, column_name,
                case when is_identity = 'YES' then format('nextval(%L)', pg_get_serial_sequence(format('%I.%I', table_schema, table_name), column_name))
                     else column_default end as def
         from information_schema.columns
         where table_schema = $1 and is_generated = 'NEVER' and (column_default is not null or (is_identity = 'YES' and identity_generation = 'BY DEFAULT'))`,
        [schema]
      )
      .then((r) => r.rows)
      .catch(() => [] as { table_name: string; column_name: string; def: string | null }[]) // pg-mem: no catalogs to ask
    for (const d of defaults) {
      const col = tables.get(d.table_name)?.columns.find((c) => c.name === d.column_name)
      if (col && d.def) col.defaultExpr = d.def
    }

    const fkMap = new Map<string, ForeignKey>()
    for (const fk of fks.rows) {
      let entry = fkMap.get(fk.constraint_name)
      if (!entry) {
        entry = {
          constraintName: fk.constraint_name,
          srcSchema: fk.src_schema,
          srcTable: fk.src_table,
          srcColumns: [],
          tgtSchema: fk.tgt_schema,
          tgtTable: fk.tgt_table,
          tgtColumns: [],
        }
        fkMap.set(fk.constraint_name, entry)
      }
      if (!entry.srcColumns.includes(fk.src_column)) entry.srcColumns.push(fk.src_column)
      if (!entry.tgtColumns.includes(fk.tgt_column)) entry.tgtColumns.push(fk.tgt_column)
    }

    const computed = await this.engine
      .query<{ name: string; setof: boolean; tbl: string; target: string | null }>(
        `select p.proname as name, (p.proretset and p.prorows <> 1) as setof, ac.relname as tbl, rc.relname as target
         from pg_proc p
         join pg_namespace n on n.oid = p.pronamespace
         join pg_type a on a.oid = p.proargtypes[0]
         join pg_class ac on ac.oid = a.typrelid and ac.relkind in ('r', 'v', 'm', 'p', 'f')
         join pg_type r on r.oid = p.prorettype
         left join pg_class rc on rc.oid = r.typrelid and rc.relkind in ('r', 'v', 'm', 'p', 'f')
         where n.nspname = $1 and p.pronargs = 1 and p.prorettype <> 'trigger'::regtype
           and (r.typtype = 'c' and rc.oid is not null or r.typtype in ('b', 'd', 'e'))`,
        [schema]
      )
      .then((r) => r.rows.map((x): ComputedFn => ({ name: x.name, table: x.tbl, target: x.target ?? undefined, setof: x.setof })))
      .catch(() => [] as ComputedFn[]) // an engine without these catalogs (pg-mem): no computed fields
    // PostgREST follows a view back to its tables: a view that carries a key's columns inherits that foreign key
    const foreignKeys = [...fkMap.values()]
    const usage = await this.engine
      .query<{ view_name: string; table_name: string }>(
        `select distinct view_name, table_name from information_schema.view_column_usage where view_schema = $1 and table_schema = $1`,
        [schema]
      )
      .then((r) => r.rows)
      .catch(() => [] as { view_name: string; table_name: string }[]) // pg-mem has no views to follow
    for (const { view_name: view, table_name: table } of usage) {
      const cols = new Set(tables.get(view)?.columns.map((c) => c.name))
      for (const fk of [...fkMap.values()]) {
        if (fk.srcTable === table && fk.srcTable !== view && fk.srcColumns.every((c) => cols.has(c))) foreignKeys.push({ ...fk, srcTable: view, viaView: true })
        if (fk.tgtTable === table && fk.tgtTable !== view && fk.tgtColumns.every((c) => cols.has(c))) foreignKeys.push({ ...fk, tgtTable: view, viaView: true })
      }
    }
    const info: SchemaInfo = { tables, foreignKeys, computed }
    this.schemaCache.set(schema, info)
    return info
  }

  /**
   * All overloads of a function by schema + name (cached). Multiple rows mean
   * the name is overloaded on argument types.
   */
  async getFunctions(schema: string, name: string): Promise<FunctionInfo[]> {
    const key = `${schema}.${name}`
    const cached = this.fnCache.get(key)
    if (cached) return cached
    await this.noteCacheEpoch()
    const res = await this.engine.query<{
      name: string
      returns_set: boolean
      return_type: string
      return_typtype: string
      volatility: string
      identity_args: string
      defaults: number
    }>(
      `select p.proname as name, p.proretset as returns_set,
              t.typname as return_type, t.typtype as return_typtype,
              p.provolatile as volatility,
              pg_get_function_identity_arguments(p.oid) as identity_args, p.pronargdefaults::int as defaults
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       join pg_type t on t.oid = p.prorettype
       where n.nspname = $1 and p.proname = $2`,
      [schema, name]
    )
    const fns = res.rows.map((r) => ({
      schema,
      name: r.name,
      returnsSet: r.returns_set,
      returnType: r.return_type,
      returnTypType: r.return_typtype,
      volatility: r.volatility,
      args: parseIdentityArgs(r.identity_args),
      defaults: Number(r.defaults ?? 0),
    }))
    this.fnCache.set(key, fns)
    return fns
  }

  // ── Realtime ─────────────────────────────────────────────────────────

  /**
   * What a user may do on a private channel, by the policies on realtime.messages:
   * `r:broadcast`, `w:broadcast`, `r:presence`, `w:presence`, `w:persistence`.
   * Nothing when it can't be told.
   */
  async realtimeAccess(ctx: RequestContext, topic: string): Promise<Set<string>> {
    const [role, claims] = contextSql(ctx)
    try {
      const res = await this.engine.query<{ v: string }>(`select bunbase.realtime_access($1, $2, $3) as v`, [role, claims, topic])
      return new Set(res.rows[0].v.split(' '))
    } catch {
      return new Set()
    }
  }

  private changeAccess = new Map<string, { at: number; table: ChangeTable | null }>()

  /**
   * What decides who gets a table's changes: row-level security, its key, and the
   * columns each role may read. Read again after a second, so a right taken away
   * soon counts, whoever took it.
   *
   * @returns null when the table is gone
   */
  async getChangeAccess(schema: string, table: string, roles: string[]): Promise<ChangeTable | null> {
    const id = JSON.stringify([schema, table])
    const known = this.changeAccess.get(id)
    const fresh = known && performance.now() - known.at < CHANGE_ACCESS_MS
    if (fresh && (!known.table || roles.every((r) => known.table!.roles.has(r)))) return known.table
    const all = [...new Set([...roles, ...(fresh ? known.table!.roles.keys() : [])])]
    const { rows } = await this.engine.query<{ rls: boolean; full_old: boolean; pk: string[]; readable: Record<string, { bypass: boolean; columns: string[]; all: boolean }> | null }>(
      `select c.relrowsecurity as rls, c.relreplident = 'f' as full_old,
         to_json(array(select a.attname::text from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
               where i.indrelid = c.oid and i.indisprimary)) as pk,
         (select json_object_agg(r.rolname, json_build_object('bypass', r.rolbypassrls or r.rolsuper, 'columns', x.columns,
                   'all', cardinality(x.columns) = (select count(*) from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped)))
          from pg_roles r cross join lateral (select array(select a.attname::text from pg_attribute a
                 where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
                   and has_schema_privilege(r.oid, n.oid, 'usage') and has_column_privilege(r.oid, c.oid, a.attnum, 'select')) as columns) x
          where r.rolname = any($3)) as readable
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = $1 and c.relname = $2`,
      [schema, table, all]
    )
    const row = rows[0]
    const access: ChangeTable | null = row
      ? {
          rls: row.rls,
          fullOld: row.full_old,
          pk: row.pk,
          roles: new Map(
            all.map((r) => {
              const v = row.readable?.[r]
              return [r, { bypass: v?.bypass ?? false, all: v?.all ?? false, columns: new Set(v?.columns) }]
            })
          ),
        }
      : null
    this.changeAccess.set(id, { at: performance.now(), table: access })
    return access
  }

  /**
   * Have changes reported for a table, or all of a schema's (`*`), or everyone's.
   *
   * @returns how many of them the role may read; the others are left alone
   */
  async watchTables(role: string, schema: string, table: string): Promise<number> {
    if (this.jsCdc) return 1
    const { rows } = await this.engine.query<{ schema: string; name: string; ready: boolean }>(
      `select n.nspname as schema, c.relname as name,
         exists (select from pg_trigger t where t.tgrelid = c.oid and t.tgname = 'bunbase_cdc') as ready
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where c.relkind in ('r', 'p') and c.relpersistence <> 't'
         and n.nspname !~ '^pg_' and n.nspname not in ('information_schema', 'bunbase')
         and ($2 = '*' or n.nspname = $2) and ($3 = '*' or c.relname = $3)
         and has_schema_privilege($1, n.oid, 'usage') and has_any_column_privilege($1, c.oid, 'select')
       order by c.relispartition`,
      [role, schema, table]
    )
    for (const t of rows) if (!t.ready) await this.ensureCdcTrigger(t.schema, t.name)
    return rows.length
  }

  /** Whether a table is there, whoever may read it. */
  async tableExists(schema: string, table: string): Promise<boolean> {
    const { rows } = await this.engine.query(
      `select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where c.relkind in ('r', 'p') and n.nspname = $1 and c.relname = $2`,
      [schema, table]
    )
    return rows.length > 0
  }

  /** LISTEN to a channel that bunbase.notify_large writes to. */
  async listenLarge(channel: string, cb: (payload: string) => void): Promise<() => void> {
    let id = ''
    let pieces: string[] = []
    return this.engine.listen(channel, (payload: string) => {
      const m = payload[0] === '#' ? /^#(\S+) (\d+)\/(\d+) /.exec(payload) : null
      if (!m) return cb(payload)
      if (m[1] !== id) [id, pieces] = [m[1], []]
      pieces.push(payload.slice(m[0].length))
      if (pieces.length !== Number(m[3])) return
      const whole = pieces.join('')
      pieces = []
      cb(whole)
    })
  }


  /** Idempotently attach the CDC notify trigger to a table (real engines only). */
  async ensureCdcTrigger(schema: string, table: string): Promise<void> {
    const s = quoteIdent(schema)
    const t = quoteIdent(table)
    await this.engine.exec(`
      do $$ begin
        -- two first subscribers to a table must not both create it
        perform pg_advisory_xact_lock(hashtext('bunbase_cdc'));
        if not exists (
          select from pg_trigger tg
          join pg_class c on c.oid = tg.tgrelid
          join pg_namespace n on n.oid = c.relnamespace
          where tg.tgname = 'bunbase_cdc'
            and n.nspname = ${quoteLiteral(schema)}
            and c.relname = ${quoteLiteral(table)}
        ) then
          create trigger bunbase_cdc
            after insert or update or delete on ${s}.${t}
            for each row execute function bunbase.cdc_notify();
        end if;
      end $$;
    `)
  }

  /**
   * Register a CDC listener; the first call starts the single LISTEN on the
   * shared `bunbase_cdc` channel. Returns an unsubscribe fn.
   */
  async onCdcEvent(cb: (e: CdcEvent) => void): Promise<() => void> {
    this.cdcListeners.add(cb)
    if (!this.cdcStarted) {
      this.cdcStarted = true
      await this.listenLarge('bunbase_cdc', (payload: string) => {
        try {
          const event = parseExact(payload) as CdcEvent
          for (const listener of this.cdcListeners) listener(event)
        } catch {
          // malformed payload - drop
        }
      })
    }
    return () => this.cdcListeners.delete(cb)
  }

  /**
   * True when the engine can't run the trigger + `pg_notify` CDC pipeline
   * (pg-mem has no triggers/LISTEN/NOTIFY). For those engines the REST layer
   * synthesizes change events in JS via {@link emitCdc}, since every write goes
   * through it in-process.
   */
  get jsCdc(): boolean {
    return !!this.engine.minimalBootstrap
  }

  /**
   * Feed synthetic CDC events into the same listener set the trigger path uses,
   * so realtime `postgres_changes` and database webhooks fire on engines without
   * triggers/NOTIFY (pg-mem). Called by the REST handler after a committed
   * mutation, one event per affected row.
   *
   * NOTE: these engines have no RLS, so events are delivered unfiltered - the
   * per-subscriber row check in the realtime layer is a no-op here.
   */
  emitCdc(
    meta: { schema: string; table: string; type: CdcEvent['type'] },
    rows: Record<string, unknown>[]
  ): void {
    if (this.cdcListeners.size === 0 || rows.length === 0) return
    const commit_timestamp = new Date().toISOString()
    for (const row of rows) {
      const record = meta.type === 'DELETE' ? null : row
      const old_record = meta.type === 'DELETE' ? row : null
      const event: CdcEvent = { ...meta, commit_timestamp, record, old_record }
      for (const listener of this.cdcListeners) listener(event)
    }
  }

  /** Close the underlying engine and its connection. */
  async close(): Promise<void> {
    await this.engine.close()
  }
}

/** Parse pg_get_function_identity_arguments output: "a integer, b text[]". */
export function parseIdentityArgs(identity: string): FunctionArg[] {
  if (!identity.trim()) return []
  const parts: string[] = []
  let depth = 0
  let current = ''
  for (const ch of identity) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) {
      parts.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  if (current.trim()) parts.push(current)
  return parts.map((part) => {
    const tokens = part.trim().split(/\s+/)
    while (tokens.length > 1 && ['IN', 'OUT', 'INOUT', 'VARIADIC'].includes(tokens[0])) {
      tokens.shift()
    }
    if (tokens.length === 1) return { name: '', type: tokens[0] }
    const name = tokens[0].replace(/^"|"$/g, '')
    return { name, type: tokens.slice(1).join(' ') }
  })
}

/** Double-quote an identifier, without checking what is in it. */
export function quoteIdentifier(name: string): string {
  return name.includes('"') ? `"${name.replaceAll('"', '""')}"` : `"${name}"`
}

/**
 * Double-quote an identifier for safe interpolation into SQL.
 * @throws if the name contains a NUL, which Postgres identifiers can't hold.
 */
export function quoteIdent(name: string): string {
  if (name.includes('\0')) throw new Error('invalid identifier')
  return quoteIdentifier(name)
}

/** Single-quote a string literal for safe interpolation into SQL. */
export function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}
