/** Gives a database GoTrue's own auth schema. */
import type { DbEngine } from '../../db/engine.js'
import { GOTRUE_SCHEMA_SQL, OWN_AUTH_SQL } from './schema.js'

const STATE = `select to_regclass('auth.users') is not null as users, to_regclass('auth.schema_migrations') is not null as migrations`

export async function installAuth(engine: DbEngine): Promise<void> {
  const [{ users, migrations }] = (await engine.query<{ users: boolean; migrations: boolean }>(STATE)).rows
  const applied = migrations ? (await engine.query<{ version: string }>('select version from auth.schema_migrations')).rows.map((r) => r.version) : []
  await engine.transaction(async (tx) => {
    // (two servers may open one database at the same moment)
    await tx.query(`select pg_advisory_xact_lock(hashtext('bunbase.auth'))`)
    if (applied.length > 0) await migrate(tx, applied)
    else if (users) throw new Error('This database has an auth.users table that Supabase Auth did not make (auth.schema_migrations is missing or empty), so sign-in cannot use it. Rename its auth schema or use another database.')
    else await tx.exec(`create schema if not exists auth;\n${GOTRUE_SCHEMA_SQL}`)
    await tx.exec(OWN_AUTH_SQL)
  })
}
type Tx = Parameters<Parameters<DbEngine['transaction']>[0]>[0]

/** A database that GoTrue itself has set up, perhaps an older one: the migrations it has not had yet. */
async function migrate(tx: Tx, applied: string[]): Promise<void> {
  const last = GOTRUE_SCHEMA_SQL.match(/'(\d+)'\);\s*$/)![1]
  if (applied.includes(last)) return
  const { default: migrations } = (await import('./migrations.json', { with: { type: 'json' } })) as { default: Record<string, string> }
  const done = new Set(applied)
  for (const version of Object.keys(migrations).sort()) {
    if (done.has(version)) continue
    await tx.exec(`set local search_path to auth, public, extensions;\n${migrations[version]}`)
    await tx.query('insert into auth.schema_migrations (version) values ($1)', [version])
  }
  await tx.exec('set local search_path to default')
}

/** What pg-mem can hold of it: the tables with their keys, without checks, patterns and security. */
export function minimalAuthSql(): string {
  const sql = GOTRUE_SCHEMA_SQL.replace(/CREATE FUNCTION[\s\S]*?\$\$;\n/g, '')
    .replace(/^COMMENT ON .*;\n|^ALTER TABLE \S+ ENABLE ROW LEVEL SECURITY;\n|^CREATE INDEX .*;\n/gm, '')
    .replace(/^CREATE UNIQUE INDEX .* WHERE .*;\n/gm, '')
    .replace(/(CREATE TABLE auth\.refresh_tokens \([^;]*?\bid) bigint/, '$1 bigserial')
    .replace(/(CREATE|ALTER) SEQUENCE [^;]*;\n|ALTER TABLE ONLY auth\.refresh_tokens ALTER COLUMN id SET DEFAULT [^;]*;\n/g, '')
    .replace(/,\n {4}CONSTRAINT .* CHECK .*(?=,?\n)/g, '')
  return `create schema if not exists auth;\n${sql}\n${OWN_AUTH_SQL.replace(/^(alter|grant) .*;\n/gm, '')}`
}
