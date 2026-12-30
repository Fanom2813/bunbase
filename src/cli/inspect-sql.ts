/** `bunbase inspect db <name>`: what the Supabase CLI's reports of the same names show, as far as PostgreSQL alone can tell. */
const SCHEMAS = `n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_toast'`
const sizes = (kind: string, size: string) => `select n.nspname || '.' || c.relname as name, pg_size_pretty(${size}(c.oid)) as size
from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in (${kind}) and ${SCHEMAS} order by ${size}(c.oid) desc limit 100`

export const INSPECT: Record<string, string> = {
  'db-stats': `select datname as database, pg_size_pretty(pg_database_size(datid)) as size, numbackends as connections, xact_commit as commits, xact_rollback as rollbacks, deadlocks, temp_files,
round(100.0 * blks_hit / nullif(blks_hit + blks_read, 0), 2) as cache_hit_percent, stats_reset::text from pg_stat_database where datname = current_database()`,
  'cache-hit': `select 'index' as what, round(100.0 * sum(idx_blks_hit) / nullif(sum(idx_blks_hit + idx_blks_read), 0), 2) as percent from pg_statio_user_indexes
union all select 'table', round(100.0 * sum(heap_blks_hit) / nullif(sum(heap_blks_hit + heap_blks_read), 0), 2) from pg_statio_user_tables`,
  'table-sizes': sizes(`'r', 'p', 'm'`, 'pg_table_size'),
  'index-sizes': sizes(`'i'`, 'pg_relation_size'),
  'total-table-sizes': sizes(`'r', 'p', 'm'`, 'pg_total_relation_size'),
  'total-index-size': `select pg_size_pretty(coalesce(sum(pg_relation_size(c.oid)), 0)) as size from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'i' and ${SCHEMAS}`,
  'table-record-counts': `select schemaname || '.' || relname as name, n_live_tup as estimated_rows from pg_stat_user_tables order by n_live_tup desc limit 100`,
  'index-usage': `select schemaname || '.' || relname as name, round(100.0 * idx_scan / nullif(seq_scan + idx_scan, 0), 1) as percent_of_times_index_used, n_live_tup as rows from pg_stat_user_tables order by n_live_tup desc limit 100`,
  'unused-indexes': `select s.schemaname || '.' || s.relname as table, s.indexrelname as index, pg_size_pretty(pg_relation_size(s.indexrelid)) as size, s.idx_scan as scans
from pg_stat_user_indexes s join pg_index i on i.indexrelid = s.indexrelid where s.idx_scan < 50 and not i.indisunique order by pg_relation_size(s.indexrelid) desc limit 100`,
  'seq-scans': `select schemaname || '.' || relname as name, seq_scan as count from pg_stat_user_tables order by seq_scan desc limit 100`,
  'vacuum-stats': `select schemaname || '.' || relname as name, last_vacuum::text, last_autovacuum::text, n_live_tup as rows, n_dead_tup as dead_rows from pg_stat_user_tables order by n_dead_tup desc limit 100`,
  locks: `select l.pid, c.relname as table, l.mode, l.granted, left(a.query, 60) as query, (now() - a.query_start)::text as age
from pg_locks l join pg_stat_activity a on a.pid = l.pid left join pg_class c on c.oid = l.relation where l.mode ~ 'Exclusive' and l.pid <> pg_backend_pid() order by a.query_start limit 100`,
  blocking: `select a.pid as blocked_pid, left(a.query, 60) as blocked, b.pid as blocking_pid, left(b.query, 60) as blocking, (now() - a.query_start)::text as waiting
from pg_stat_activity a cross join lateral unnest(pg_blocking_pids(a.pid)) as p(pid) join pg_stat_activity b on b.pid = p.pid`,
  'long-running-queries': `select pid, (now() - query_start)::text as duration, left(query, 60) as query from pg_stat_activity where state <> 'idle' and query <> '' and now() - query_start > interval '5 minutes' order by query_start`,
  'role-connections': `select rolname as role, count(a.pid) as connections, rolconnlimit as limit from pg_roles r left join pg_stat_activity a on a.usename = r.rolname group by rolname, rolconnlimit order by 2 desc, 1`,
  'role-configs': `select rolname as role, array_to_string(rolconfig, ', ') as settings from pg_roles where rolconfig is not null order by 1`,
  'replication-slots': `select slot_name, active, coalesce(pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)), '') as behind from pg_replication_slots`,
  'xid-age': `select n.nspname || '.' || c.relname as name, age(c.relfrozenxid) as age from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'r' order by 2 desc limit 20`,
}
