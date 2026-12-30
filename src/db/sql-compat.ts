/**
 * Compatibility rewrites for user migration / seed SQL.
 *
 * bunbase can't install C extensions (pg_cron, pg_net, http, supabase_vault,
 * hypopg, …) into the PGlite or embedded-native Postgres build, and several of
 * them are emulated in pure SQL instead (cron, pg_net, pgmq - see
 * db/emulated.ts). A real Supabase project's first migration typically runs a
 * batch of `CREATE EXTENSION` statements; on stock Postgres a missing one
 * aborts the whole migration with `extension "…" is not available`.
 *
 * `tolerateExtensionStatements` wraps every *top-level* CREATE/DROP EXTENSION
 * statement in a `DO … EXCEPTION WHEN OTHERS` block (the same trick the
 * bootstrap uses for its own extension list), so an unavailable extension is
 * skipped with a NOTICE rather than aborting the migration, when it is one Supabase has (a name it does not have is an
 * error, as there). Extensions the
 * engine does bundle are still created normally, and the emulated schemas
 * created at bootstrap remain in place.
 *
 * It also strips `CONCURRENTLY` from index statements: bunbase applies each
 * migration inside a transaction (for atomicity + rollback), and
 * `CREATE/DROP INDEX CONCURRENTLY` / `REINDEX … CONCURRENTLY` are illegal in a
 * transaction block. On a single-connection local dev database CONCURRENTLY
 * buys nothing over a plain index, so we drop the keyword - the resulting index
 * is identical.
 *
 * The scan is quote/comment-aware so it never touches these keywords when they
 * appear inside a dollar-quoted function body, a string literal, or a comment.
 */

/**
 * Rewrite user migration / seed SQL for the local engine: make CREATE/DROP
 * EXTENSION tolerant, and strip CONCURRENTLY from index statements.
 */
export function rewriteMigrationSql(sql: string, emulatedOnly = false): string {
  const out: string[] = []
  const n = sql.length
  let i = 0
  let stmtStart = 0

  while (i < n) {
    const c = sql[i]

    // line comment
    if (c === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i)
      i = nl === -1 ? n : nl + 1
      continue
    }
    // block comment
    if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
      continue
    }
    // single-quoted string ('' escapes a quote)
    if (c === "'") {
      i++
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2
            continue
          }
          i++
          break
        }
        i++
      }
      continue
    }
    // double-quoted identifier ("" escapes a quote)
    if (c === '"') {
      i++
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2
            continue
          }
          i++
          break
        }
        i++
      }
      continue
    }
    // dollar-quoted string $tag$ … $tag$
    if (c === '$') {
      const m = /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(i))
      if (m) {
        const tag = m[0]
        const end = sql.indexOf(tag, i + tag.length)
        i = end === -1 ? n : end + tag.length
        continue
      }
    }
    // top-level statement terminator
    if (c === ';') {
      out.push(rewriteStatement(sql.slice(stmtStart, i + 1), emulatedOnly))
      i++
      stmtStart = i
      continue
    }
    i++
  }
  if (stmtStart < n) out.push(rewriteStatement(sql.slice(stmtStart), emulatedOnly))
  return out.join('')
}

const LEADING_TRIVIA = /^(?:\s|--[^\n]*\n?|\/\*[\s\S]*?\*\/)*/

/** The extensions Bunbase has as plain SQL, so asking for them as an extension has nothing left to do. */
export const EMULATED_EXTENSION = /^(?:create|drop)\s+extension\s+(?:if\s+(?:not\s+)?exists\s+)?"?(?:pg_cron|pg_net|supabase_vault|pgmq)"?(?![\w-])/i

/**
 * The extensions Supabase offers. A migration written for Supabase asks for these, so where the engine does not have one
 * the statement is skipped with a notice. Any other name is a mistake (or not on Supabase either): Postgres says so, as it does there.
 */
const SUPABASE_EXTENSIONS = new Set(
  `address_standardizer address_standardizer_data_us amcheck autoinc bloom btree_gin btree_gist citext cube dblink dict_int dict_xsyn earthdistance
  file_fdw fuzzystrmatch hstore http hypopg index_advisor insert_username intarray isn lo ltree moddatetime orioledb pageinspect pg_backtrace
  pg_buffercache pg_cron pg_freespacemap pg_graphql pg_hashids pg_hint_plan pg_ivm pg_jsonschema pg_net pg_partman pg_prewarm pg_repack
  pg_stat_kcache pg_stat_monitor pg_stat_statements pg_surgery pg_tle pg_trgm pg_visibility pg_walinspect pgaudit pgcrypto pgjwt pgmq pgroonga
  pgrouting pgsodium pgstattuple pgtap pgvector plcoffee pljava plls plpgsql plpgsql_check plrust plv8 postgres_fdw refint rum seg sslinfo
  supabase_vault supautils tablefunc tcn timescaledb tsm_system_rows tsm_system_time unaccent uuid-ossp vector wrappers xml2 mysql_fdw tds_fdw`.split(/\s+/)
)
const extensionName = (stmt: string) => /^(?:create|drop)\s+extension\s+(?:if\s+(?:not\s+)?exists\s+)?"?([\w-]+)"?/i.exec(stmt)?.[1]?.toLowerCase()
const knownToSupabase = (name: string) => SUPABASE_EXTENSIONS.has(name) || name.startsWith('postgis')

function rewriteStatement(stmt: string, emulatedOnly = false): string {
  const trivia = LEADING_TRIVIA.exec(stmt)?.[0] ?? ''
  const rest = stmt.slice(trivia.length)
  // in what a person typed into Studio or `db query`, only these are skipped: another name that is not there is an error they should see
  if (emulatedOnly && !EMULATED_EXTENSION.test(rest)) return stmt

  // CREATE/DROP EXTENSION → wrap so an unavailable extension is skipped
  if (/^(?:create|drop)\s+extension\b/i.test(rest)) {
    const wanted = extensionName(rest)
    if (!wanted || !knownToSupabase(wanted)) return stmt // not an extension of Supabase's: an error is the right answer
    const semi = rest.lastIndexOf(';')
    const bare = (semi !== -1 && rest.slice(semi + 1).trim() === '' ? rest.slice(0, semi) : rest).trim()
    if (!bare) return stmt
    const inner = pickTag(bare, 'tb_ext_stmt')
    const outer = pickTag(bare, 'tb_ext')
    return (
      `${trivia}DO ${outer} BEGIN EXECUTE ${inner}${bare}${inner}; ` +
      `EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'bunbase: skipped extension statement (%)', SQLERRM; END ${outer};`
    )
  }

  // CREATE/DROP INDEX / REINDEX … CONCURRENTLY → drop CONCURRENTLY (illegal in
  // a transaction; a plain index is equivalent on a local dev database)
  if (/^(?:create\s+(?:unique\s+)?index|drop\s+index|reindex)\b/i.test(rest)) {
    return trivia + rest.replace(/\s+concurrently\b/i, ' ')
  }

  return stmt
}

/** A dollar-quote tag guaranteed not to occur in `text`. */
function pickTag(text: string, base: string): string {
  let tag = `$${base}$`
  let k = 0
  while (text.includes(tag)) tag = `$${base}_${k++}$`
  return tag
}
