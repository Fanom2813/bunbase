/**
 * Schema snapshot + diff - the engine behind `bunbase db diff`.
 *
 * Snapshots a schema (tables, columns, constraints, indexes, enums) into a
 * structured form, then emits the DDL to turn one snapshot into another. Used
 * to capture changes made outside migrations (e.g. in the Studio SQL editor)
 * into a new migration, the way `supabase db diff` (migra) does.
 *
 * Covered: enums (create + add value), tables (create/drop), columns
 * (add/drop/alter type/nullability/default), and named constraints + indexes
 * (add/drop by definition). Not yet diffed: functions, triggers, policies,
 * views - noted so the output never silently claims completeness.
 */
import { quoteIdent } from './database.js'
import type { Database } from './database.js'

interface ColumnSnap {
  name: string
  /** fully-specified type from format_type (e.g. `character varying(255)`) */
  type: string
  nullable: boolean
  /** column default expression, or null when none */
  default: string | null
  /** `always` or `by default`, for an identity column */
  identity: string | null
  /** the expression of a generated column */
  generated: string | null
}
interface TableSnap {
  name: string
  columns: Map<string, ColumnSnap>
  /** column names in declaration order, so DDL is emitted deterministically */
  order: string[]
}

/** A structured snapshot of one schema, diffable into DDL by {@link diffSchemas}. */
export interface SchemaSnapshot {
  /** table name → its columns */
  tables: Map<string, TableSnap>
  /** table → (constraint name → definition from pg_get_constraintdef) */
  constraints: Map<string, Map<string, string>>
  /** table → (index name → definition from pg_get_indexdef), excluding constraint-backing indexes */
  indexes: Map<string, Map<string, string>>
  /** enum type name → its labels in sort order */
  enums: Map<string, string[]>
  /** extension → the schema it is in */
  extensions: Map<string, string>
  /** sequences that belong to no column */
  sequences: Map<string, string>
  /** signature → its definition, and whether it speaks of a table's row type, which must exist before it */
  functions: Map<string, { def: string; late: boolean; at: number; kind: string }>
  /** views, by the order they were made in: one may read another */
  views: Map<string, { def: string; kind: string; at: number }>
  /** table (with its schema) → (trigger → definition) */
  triggers: Map<string, Map<string, string>>
  /** table → whether row level security is on, and whether it holds for the owner too */
  rls: Map<string, string>
  /** table (with its schema) → (policy → definition) */
  policies: Map<string, Map<string, string>>
  /** `table public.x` or `function public.f()` → (role → its privileges) */
  grants: Map<string, Map<string, string>>
}

/** Snapshots travel as JSON between a server and `bunbase db pull`. */
export const snapshotToJson = (s: SchemaSnapshot): string => JSON.stringify(s, (_, v) => (v instanceof Map ? { map: [...v] } : v))
export const snapshotFromJson = (text: string): SchemaSnapshot => JSON.parse(text, (_, v) => (Array.isArray(v?.map) && Object.keys(v).length === 1 ? new Map(v.map) : v))

/** Whether an extension made it: such things come with `create extension`. */
const notFromExtension = (oid: string, catalog: string) => `not exists (select 1 from pg_depend x where x.classid = '${catalog}'::regclass and x.objid = ${oid} and x.deptype = 'e')`

/** Snapshot what a migration can make in a schema. Policies on Storage's tables count as part of `public`: that is where apps put them. */
export async function snapshotSchema(db: Database, schema = 'public'): Promise<SchemaSnapshot> {
  const cols = await db.query<{ table: string; column: string; type: string; nullable: boolean; default: string | null; identity: string; generated: string }>(
    `select c.relname as table, a.attname as column,
            format_type(a.atttypid, a.atttypmod) as type,
            not a.attnotnull as nullable,
            pg_get_expr(d.adbin, d.adrelid) as default, a.attidentity::text as identity, a.attgenerated::text as generated
     from pg_attribute a
     join pg_class c on c.oid = a.attrelid
     join pg_namespace n on n.oid = c.relnamespace
     left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
     where n.nspname = $1 and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
     order by c.relname, a.attnum`,
    [schema]
  )
  const tables = new Map<string, TableSnap>()
  for (const c of cols.rows) {
    let t = tables.get(c.table)
    if (!t) {
      t = { name: c.table, columns: new Map(), order: [] }
      tables.set(c.table, t)
    }
    t.columns.set(c.column, { name: c.column, type: c.type, nullable: c.nullable, default: c.generated ? null : c.default, identity: c.identity === 'a' ? 'always' : c.identity === 'd' ? 'by default' : null, generated: c.generated ? c.default : null })
    t.order.push(c.column)
  }

  const cons = await db.query<{ table: string; name: string; def: string; conindid: number }>(
    `select c.relname as table, con.conname as name, pg_get_constraintdef(con.oid) as def, con.conindid::int as conindid
     from pg_constraint con
     join pg_class c on c.oid = con.conrelid
     join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = $1 and con.contype in ('p','u','f','c','x') order by c.relname, con.conname`,
    [schema]
  )
  const constraints = new Map<string, Map<string, string>>()
  const constraintIndexOids = new Set<number>()
  for (const c of cons.rows) {
    if (!constraints.has(c.table)) constraints.set(c.table, new Map())
    constraints.get(c.table)!.set(c.name, c.def)
    if (c.conindid) constraintIndexOids.add(c.conindid)
  }

  // indexes not backing a constraint (those are emitted via the constraint)
  const idx = await db.query<{ table: string; name: string; def: string; indexrelid: number }>(
    `select c.relname as table, ic.relname as name, pg_get_indexdef(i.indexrelid) as def, i.indexrelid::int as indexrelid
     from pg_index i
     join pg_class ic on ic.oid = i.indexrelid
     join pg_class c on c.oid = i.indrelid
     join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = $1`,
    [schema]
  )
  const indexes = new Map<string, Map<string, string>>()
  for (const r of idx.rows) {
    if (constraintIndexOids.has(r.indexrelid)) continue
    if (!indexes.has(r.table)) indexes.set(r.table, new Map())
    indexes.get(r.table)!.set(r.name, r.def)
  }

  const en = await db.query<{ name: string; labels: string[] }>(
    `select t.typname as name, array_agg(e.enumlabel order by e.enumsortorder) as labels
     from pg_type t join pg_enum e on e.enumtypid = t.oid
     join pg_namespace n on n.oid = t.typnamespace
     where n.nspname = $1 group by t.typname`,
    [schema]
  )
  const enums = new Map<string, string[]>()
  for (const r of en.rows) enums.set(r.name, r.labels)

  const pairs = async (sql: string) => new Map((await db.query<{ name: string; def: string }>(sql, [schema])).rows.map((r) => [r.name, r.def]))
  const nested = async (sql: string) => {
    const all = new Map<string, Map<string, string>>()
    for (const r of (await db.query<{ table: string; name: string; def: string }>(sql, [schema])).rows) {
      if (!all.has(r.table)) all.set(r.table, new Map())
      all.get(r.table)!.set(r.name, r.def)
    }
    return all
  }
  const extensions = await pairs(`select e.extname as name, n.nspname as def from pg_extension e join pg_namespace n on n.oid = e.extnamespace where $1 = 'public'`)
  const sequences = await pairs(
    `select c.relname as name, format('as %s increment %s minvalue %s maxvalue %s start %s%s', format_type(s.seqtypid, null), s.seqincrement, s.seqmin, s.seqmax, s.seqstart, case when s.seqcycle then ' cycle' else '' end) as def
     from pg_sequence s join pg_class c on c.oid = s.seqrelid join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = $1 and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype in ('a', 'i', 'e')) order by 1`
  )
  const fns = await db.query<{ name: string; def: string; late: boolean; at: string; kind: string }>(
    `select format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) as name, pg_get_functiondef(p.oid) as def,
            case p.prokind when 'p' then 'procedure' else 'function' end as kind, p.oid::text as at,
            exists (select 1 from pg_type t left join pg_type e on e.oid = t.typelem
                    where t.oid = any (p.proargtypes::oid[] || p.prorettype || coalesce(p.proallargtypes, '{}'))
                      and exists (select 1 from pg_class c where c.oid in (t.typrelid, e.typrelid) and c.relkind <> 'c')) as late
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = $1 and p.prokind in ('f', 'p') and ${notFromExtension('p.oid', 'pg_proc')} order by p.oid`,
    [schema]
  )
  const functions = new Map(fns.rows.map((r) => [r.name, { def: r.def.trimEnd(), late: r.late, at: Number(r.at), kind: r.kind }]))
  const vs = await db.query<{ name: string; def: string; kind: string; at: string }>(
    `select c.relname as name, c.oid::text as at, case c.relkind when 'm' then 'materialized view' else 'view' end as kind,
            coalesce(' with (' || array_to_string(c.reloptions, ', ') || ')', '') || E' as\n' || rtrim(pg_get_viewdef(c.oid), '; ') as def
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = $1 and c.relkind in ('v', 'm') and ${notFromExtension('c.oid', 'pg_class')} order by c.oid`,
    [schema]
  )
  const views = new Map(vs.rows.map((r) => [r.name, { def: r.def, kind: r.kind, at: Number(r.at) }]))
  // also those on another schema's table that call a function of this one, as an app's trigger on auth.users does
  const triggers = await nested(
    `select format('%I.%I', n.nspname, c.relname) as table, t.tgname as name, pg_get_triggerdef(t.oid) as def
     from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
     join pg_proc p on p.oid = t.tgfoid join pg_namespace pn on pn.oid = p.pronamespace
     where not t.tgisinternal and (n.nspname = $1 or pn.nspname = $1) order by 1, 2`
  )
  const rls = await pairs(
    `select c.relname as name, case when c.relrowsecurity then 'enable' else 'disable' end || case when c.relforcerowsecurity then ' force' else '' end as def
     from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relkind in ('r', 'p')`
  )
  const policies = await nested(
    `select format('%I.%I', schemaname, tablename) as table, policyname as name,
            format('as %s for %s to %s', permissive, cmd, (select string_agg(case r when 'public' then 'public' else quote_ident(r) end, ', ') from unnest(roles) r))
              || coalesce(' using (' || qual || ')', '') || coalesce(' with check (' || with_check || ')', '') as def
     from pg_policies where schemaname = $1 or ($1 = 'public' and schemaname = 'storage') order by 1, 2`
  )
  const grants = await nested(
    `select o.name as table, case when x.grantee = 0 then 'public' else quote_ident(r.rolname) end as name, string_agg(x.privilege_type, ', ' order by x.privilege_type) as def
     from (
       select format('table %I.%I', n.nspname, c.relname) as name, coalesce(c.relacl, acldefault('r', c.relowner)) as acl, c.relowner as owner
       from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relkind in ('r', 'p', 'v', 'm') and ${notFromExtension('c.oid', 'pg_class')}
       union all
       select format('%s %I.%I(%s)', case p.prokind when 'p' then 'procedure' else 'function' end, n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)), coalesce(p.proacl, acldefault('f', p.proowner)), p.proowner
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = $1 and p.prokind in ('f', 'p') and ${notFromExtension('p.oid', 'pg_proc')}
     ) o cross join lateral aclexplode(o.acl) x left join pg_roles r on r.oid = x.grantee
     where x.grantee <> o.owner and (x.grantee = 0 or r.rolname in ('anon', 'authenticated', 'service_role')) group by 1, 2 order by 1, 2`
  )
  return { tables, constraints, indexes, enums, extensions, sequences, functions, views, triggers, rls, policies, grants }
}

/** Roles whose rights an app sets: {@link diffGrants} says how `from` gets those of `to`, for things both have. */
export function diffGrants(from: SchemaSnapshot, to: SchemaSnapshot): string[] {
  const out: string[] = []
  for (const [thing, wanted] of new Map([...to.grants, ...[...from.grants.keys()].filter((k) => !to.grants.has(k)).map((k) => [k, new Map<string, string>()] as const)])) {
    const now = from.grants.get(thing) ?? new Map<string, string>()
    for (const role of new Set([...now.keys(), ...wanted.keys()])) {
      if (now.get(role) === wanted.get(role)) continue
      if (now.has(role)) out.push(`revoke all on ${thing} from ${role};`)
      if (wanted.has(role)) out.push(`grant ${wanted.get(role)!.toLowerCase()} on ${thing} to ${role};`)
    }
  }
  return out
}

/** DDL to turn `from` into `to`, scoped to one schema. Empty array = no changes. */
export function diffSchemas(from: SchemaSnapshot, to: SchemaSnapshot, schema = 'public'): string[] {
  const out: string[] = []
  const q = (n: string) => quoteIdent(n)
  const tbl = (t: string) => `${q(schema)}.${q(t)}`

  // ── what stands on other things goes first, and comes back last ──
  const gone = (table: string) => [...from.tables.keys()].some((t) => !to.tables.has(t) && tbl(t) === table)
  const policy = (t: string, name: string, def: string) => `create policy ${q(name)} on ${t} ${def};`
  const late: string[] = []
  diffNamed(from.policies, to.policies, {
    drop: (t, name) => void (gone(t) || out.push(`drop policy ${q(name)} on ${t};`)),
    add: (t, name, def) => void late.push(policy(t, name, def)),
  })
  const triggers: string[] = []
  diffNamed(from.triggers, to.triggers, {
    drop: (t, name) => void (gone(t) || out.push(`drop trigger ${q(name)} on ${t};`)),
    add: (_t, _name, def) => void triggers.push(`${def};`),
  })
  for (const [name, v] of [...from.views].reverse()) if (to.views.get(name)?.def !== v.def) out.push(`drop ${v.kind} ${tbl(name)};`)
  for (const [name, f] of from.functions) if (!to.functions.has(name)) out.push(`drop ${f.kind} ${name};`)

  for (const [name, at] of to.extensions) {
    if (!from.extensions.has(name)) out.push(`create extension if not exists ${q(name)}${at === 'pg_catalog' ? '' : ` with schema ${q(at)}`};`)
  }

  // ── enums ──
  for (const [name, labels] of to.enums) {
    if (!from.enums.has(name)) {
      out.push(`create type ${q(schema)}.${q(name)} as enum (${labels.map((l) => `'${l.replace(/'/g, "''")}'`).join(', ')});`)
    } else {
      const before = from.enums.get(name)!
      for (const label of labels) {
        if (!before.includes(label)) out.push(`alter type ${q(schema)}.${q(name)} add value '${label.replace(/'/g, "''")}';`)
      }
    }
  }

  for (const [name, def] of to.sequences) if (!from.sequences.has(name)) out.push(`create sequence ${tbl(name)} ${def};`)

  // Early, as defaults and checks may call them; a body may speak of what comes later. Those that give or take a table's rows wait for it.
  const changed = [...to.functions].filter(([name, f]) => from.functions.get(name)?.def !== f.def)
  if (changed.length) out.push('set check_function_bodies = off;')
  for (const [, f] of changed) if (!f.late) out.push(`${f.def};`)

  // ── new tables ──
  for (const [name, t] of to.tables) {
    if (from.tables.has(name)) continue
    const colDefs = t.order.map((cn) => columnClause(t.columns.get(cn)!, q))
    out.push(`create table ${tbl(name)} (\n${colDefs.map((c) => `  ${c}`).join(',\n')}\n);`)
  }

  // ── column-level diffs on shared tables ──
  for (const [name, toT] of to.tables) {
    const fromT = from.tables.get(name)
    if (!fromT) continue
    for (const cn of toT.order) {
      const toC = toT.columns.get(cn)!
      const fromC = fromT.columns.get(cn)
      if (!fromC) {
        out.push(`alter table ${tbl(name)} add column ${columnClause(toC, q)};`)
        continue
      }
      if (fromC.type !== toC.type) out.push(`alter table ${tbl(name)} alter column ${q(cn)} type ${toC.type};`)
      if (fromC.nullable !== toC.nullable)
        out.push(`alter table ${tbl(name)} alter column ${q(cn)} ${toC.nullable ? 'drop not null' : 'set not null'};`)
      if (fromC.generated !== toC.generated) {
        out.push(`alter table ${tbl(name)} drop column ${q(cn)};`, `alter table ${tbl(name)} add column ${columnClause(toC, q)};`)
        continue
      }
      if (fromC.identity !== toC.identity) {
        const alter = `alter table ${tbl(name)} alter column ${q(cn)}`
        out.push(!toC.identity ? `${alter} drop identity;` : fromC.identity ? `${alter} set generated ${toC.identity};` : `${alter} add generated ${toC.identity} as identity;`)
      }
      if ((fromC.default ?? null) !== (toC.default ?? null)) {
        out.push(
          toC.default === null
            ? `alter table ${tbl(name)} alter column ${q(cn)} drop default;`
            : `alter table ${tbl(name)} alter column ${q(cn)} set default ${toC.default};`
        )
      }
    }
    for (const cn of fromT.order) {
      if (!toT.columns.has(cn)) out.push(`alter table ${tbl(name)} drop column ${q(cn)};`)
    }
  }

  // ── dropped tables ──
  // `drop table` cascades the table's own constraints and indexes, so the
  // constraint/index diffs below must skip anything on a table dropped here -
  // otherwise they emit `alter table … drop constraint` against a table that no
  // longer exists, and the generated migration fails to apply.
  const droppedTables = new Set<string>()
  for (const name of from.tables.keys()) {
    if (!to.tables.has(name)) {
      out.push(`drop table ${tbl(name)} cascade;`)
      droppedTables.add(name)
    }
  }

  // ── constraints (drop changed/removed, then add new) ──
  // (a foreign key needs the key it points at: added after it, dropped before it)
  const isForeign = (def: string) => /^foreign key/i.test(def)
  const drops: [string, boolean][] = []
  const adds: [string, boolean][] = []
  diffNamed(from.constraints, to.constraints, {
    drop: (table, cname, def) => {
      if (!droppedTables.has(table)) drops.push([`alter table ${tbl(table)} drop constraint if exists ${q(cname)};`, isForeign(def)])
    },
    add: (table, cname, def) => adds.push([`alter table ${tbl(table)} add constraint ${q(cname)} ${def};`, isForeign(def)]),
  })
  out.push(...drops.sort((a, b) => Number(b[1]) - Number(a[1])).map(([sql]) => sql), ...adds.sort((a, b) => Number(a[1]) - Number(b[1])).map(([sql]) => sql))

  // ── indexes (drop changed/removed, then add new) ──
  diffNamed(from.indexes, to.indexes, {
    drop: (table, iname) => {
      if (!droppedTables.has(table)) out.push(`drop index ${q(schema)}.${q(iname)};`)
    },
    add: (_table, _iname, def) => out.push(`${def};`),
  })

  // ── views, and functions about tables, in the order they were made ──
  const made = [
    ...[...to.views].filter(([name, v]) => from.views.get(name)?.def !== v.def).map(([name, v]) => ({ at: v.at, sql: `create ${v.kind} ${tbl(name)}${v.def};` })),
    ...changed.filter(([, f]) => f.late).map(([, f]) => ({ at: f.at, sql: `${f.def};` })),
  ]
  for (const m of made.sort((a, b) => a.at - b.at)) out.push(m.sql)

  out.push(...triggers)
  for (const [name, def] of to.rls) {
    const before = from.rls.get(name) ?? 'disable'
    if (before === def) continue
    if (before.split(' ')[0] !== def.split(' ')[0]) out.push(`alter table ${tbl(name)} ${def.split(' ')[0]} row level security;`)
    if (before.endsWith('force') !== def.endsWith('force')) out.push(`alter table ${tbl(name)} ${def.endsWith('force') ? 'force' : 'no force'} row level security;`)
  }
  out.push(...late)
  return out
}

/**
 * Render a column definition. A `serial`-style column introspects as an integer
 * with a `nextval('..._seq')` default and an owned sequence; re-emit it as
 * serial/bigserial/smallserial so the sequence is recreated with the table
 * (a bare `default nextval(...)` would reference a sequence that doesn't exist yet).
 */
function columnClause(c: ColumnSnap, q: (n: string) => string): string {
  const isSerialDefault = c.default !== null && /^nextval\(/i.test(c.default)
  if (isSerialDefault) {
    const serial = c.type === 'bigint' ? 'bigserial' : c.type === 'smallint' ? 'smallserial' : 'serial'
    return `${q(c.name)} ${serial}` + (c.nullable ? '' : ' not null')
  }
  let s = `${q(c.name)} ${c.type}`
  if (c.generated !== null) return `${s} generated always as (${c.generated}) stored${c.nullable ? '' : ' not null'}`
  if (c.identity) return `${s} generated ${c.identity} as identity`
  if (!c.nullable) s += ' not null'
  if (c.default !== null) s += ` default ${c.default}`
  return s
}

function diffNamed(
  from: Map<string, Map<string, string>>,
  to: Map<string, Map<string, string>>,
  ops: { drop: (table: string, name: string, def: string) => void; add: (table: string, name: string, def: string) => void }
): void {
  // drops (and changed → drop first)
  for (const [table, defs] of from) {
    const toDefs = to.get(table) ?? new Map()
    for (const [name, def] of defs) {
      const toDef = toDefs.get(name)
      if (toDef === undefined || toDef !== def) ops.drop(table, name, def)
    }
  }
  // adds (and changed → re-add)
  for (const [table, defs] of to) {
    const fromDefs = from.get(table) ?? new Map()
    for (const [name, def] of defs) {
      const fromDef = fromDefs.get(name)
      if (fromDef === undefined || fromDef !== def) ops.add(table, name, def)
    }
  }
}
