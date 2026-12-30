/**
 * Pure-SQL emulations of Supabase's queue and cron extensions, so migrations
 * and app code that call pgmq.* / cron.* work with no C extension on either
 * engine. pgmq is fully self-contained SQL. cron records jobs here; the
 * in-process CronService (src/cron/service.ts) executes them.
 *
 * These match the real extensions' function signatures closely enough that
 * `pgmq.send(...)`, `pgmq.read(...)`, `select cron.schedule(...)` etc. behave
 * the same from the client's and a migration's point of view.
 */

// ── pgmq (message queue) ────────────────────────────────────────────────────

/**
 * Self-contained SQL emulation of the pgmq extension: per-queue `q_<name>` /
 * `a_<name>` tables plus create/send/read/pop/delete/archive/etc functions,
 * matching pgmq's signatures. No C extension, no background worker needed.
 */
export const PGMQ_SQL = `
-- Granted on first setup only: this runs on every start, and granting again
-- would undo a project's own revokes.
select set_config('bunbase.new_pgmq', (to_regnamespace('pgmq') is null)::text, false);
-- The functions run with the caller's rights, as pgmq's own do, so grants and row-level security on a queue count. In
-- older projects they ran with the owner's, and every user could call them: apps may rely on it, so there it stays.
select set_config('bunbase.pgmq_as_owner', coalesce((select prosecdef from pg_proc where oid = to_regprocedure('pgmq.send(text,jsonb,integer)')), false)::text, false);
create schema if not exists pgmq;
do $$ begin
  if current_setting('bunbase.new_pgmq') = 'true' then
    -- users get in when a migration lets them
    grant usage, create on schema pgmq to service_role; -- create: a queue is two tables
    alter default privileges in schema pgmq grant all on tables to service_role;
  end if;
end $$;

do $$ begin
  if not exists (select 1 from pg_type t join pg_namespace n on n.oid = t.typnamespace
                 where t.typname = 'message_record' and n.nspname = 'pgmq') then
    create type pgmq.message_record as (
      msg_id bigint, read_ct integer, enqueued_at timestamptz, vt timestamptz, message jsonb
    );
  end if;
end $$;

create or replace function pgmq.create(queue_name text) returns void language plpgsql set search_path = pgmq, pg_catalog, public as $pgmq$
begin
  execute format('create table if not exists pgmq.%I (
    msg_id bigint generated always as identity primary key,
    read_ct integer not null default 0,
    enqueued_at timestamptz not null default now(),
    vt timestamptz not null default now(),
    message jsonb)', 'q_' || queue_name);
  execute format('create table if not exists pgmq.%I (
    msg_id bigint primary key, read_ct integer not null default 0,
    enqueued_at timestamptz not null, archived_at timestamptz not null default now(),
    vt timestamptz, message jsonb)', 'a_' || queue_name);
end $pgmq$;

create or replace function pgmq.send(queue_name text, msg jsonb, delay integer default 0)
returns bigint language plpgsql set search_path = pgmq, pg_catalog, public as $pgmq$
declare id bigint;
begin
  if to_regclass(format('pgmq.%I', 'q_' || queue_name)) is null then perform pgmq.create(queue_name); end if;
  execute format('insert into pgmq.%I (vt, message) values (now() + make_interval(secs => $1), $2) returning msg_id', 'q_' || queue_name)
    into id using delay, msg;
  return id;
end $pgmq$;

create or replace function pgmq.read(queue_name text, vt integer, qty integer)
returns setof pgmq.message_record language plpgsql set search_path = pgmq, pg_catalog, public as $pgmq$
begin
  return query execute format($fmt$
    with cte as (
      select msg_id from pgmq.%I where vt <= now() order by msg_id limit $1 for update skip locked
    )
    update pgmq.%I m set vt = now() + make_interval(secs => $2), read_ct = read_ct + 1
    from cte where m.msg_id = cte.msg_id
    returning m.msg_id, m.read_ct, m.enqueued_at, m.vt, m.message
  $fmt$, 'q_' || queue_name, 'q_' || queue_name) using qty, vt;
end $pgmq$;

create or replace function pgmq.pop(queue_name text)
returns setof pgmq.message_record language plpgsql set search_path = pgmq, pg_catalog, public as $pgmq$
begin
  return query execute format($fmt$
    with cte as (select msg_id from pgmq.%I where vt <= now() order by msg_id limit 1 for update skip locked)
    delete from pgmq.%I m using cte where m.msg_id = cte.msg_id
    returning m.msg_id, m.read_ct, m.enqueued_at, m.vt, m.message
  $fmt$, 'q_' || queue_name, 'q_' || queue_name);
end $pgmq$;

create or replace function pgmq.delete(queue_name text, msg_id bigint)
returns boolean language plpgsql set search_path = pgmq, pg_catalog, public as $pgmq$
declare n integer;
begin
  execute format('delete from pgmq.%I where msg_id = $1', 'q_' || queue_name) using msg_id;
  get diagnostics n = row_count;
  return n > 0;
end $pgmq$;

create or replace function pgmq.archive(queue_name text, msg_id bigint)
returns boolean language plpgsql set search_path = pgmq, pg_catalog, public as $pgmq$
declare n integer;
begin
  execute format($fmt$
    with del as (delete from pgmq.%I where msg_id = $1 returning *)
    insert into pgmq.%I (msg_id, read_ct, enqueued_at, vt, message)
    select msg_id, read_ct, enqueued_at, vt, message from del
  $fmt$, 'q_' || queue_name, 'a_' || queue_name) using msg_id;
  get diagnostics n = row_count;
  return n > 0;
end $pgmq$;

create or replace function pgmq.drop_queue(queue_name text) returns boolean language plpgsql set search_path = pgmq, pg_catalog, public as $pgmq$
begin
  execute format('drop table if exists pgmq.%I', 'q_' || queue_name);
  execute format('drop table if exists pgmq.%I', 'a_' || queue_name);
  return true;
end $pgmq$;

create or replace function pgmq.purge_queue(queue_name text) returns bigint language plpgsql set search_path = pgmq, pg_catalog, public as $pgmq$
declare n bigint;
begin
  execute format('delete from pgmq.%I', 'q_' || queue_name);
  get diagnostics n = row_count;
  return n;
end $pgmq$;

create or replace function pgmq.list_queues()
returns table(queue_name text, is_partitioned boolean, is_unlogged boolean, created_at timestamptz)
language sql set search_path = pgmq, pg_catalog, public as $pgmq$
  select substring(tablename from 3), false, false, now()
  from pg_tables where schemaname = 'pgmq' and left(tablename, 2) = 'q_';
$pgmq$;

create or replace function pgmq.send_batch(queue_name text, msgs jsonb[], delay integer default 0)
returns setof bigint language plpgsql set search_path = pgmq, pg_catalog, public as $pgmq$
begin
  if to_regclass(format('pgmq.%I', 'q_' || queue_name)) is null then perform pgmq.create(queue_name); end if;
  return query execute format('insert into pgmq.%I (vt, message) select now() + make_interval(secs => $1), m from unnest($2) as m returning msg_id', 'q_' || queue_name)
    using delay, msgs;
end $pgmq$;

create or replace function pgmq.set_vt(queue_name text, msg_id bigint, vt integer)
returns setof pgmq.message_record language plpgsql set search_path = pgmq, pg_catalog, public as $pgmq$
begin
  return query execute format($fmt$
    update pgmq.%I set vt = now() + make_interval(secs => $2) where msg_id = $1
    returning msg_id, read_ct, enqueued_at, vt, message
  $fmt$, 'q_' || queue_name) using msg_id, vt;
end $pgmq$;

create or replace function pgmq.read_with_poll(queue_name text, vt integer, qty integer, max_poll_seconds integer default 5, poll_interval_ms integer default 100)
returns setof pgmq.message_record language plpgsql set search_path = pgmq, pg_catalog, public as $pgmq$
declare
  stop_at timestamptz := clock_timestamp() + make_interval(secs => max_poll_seconds);
  got integer;
begin
  loop
    return query select * from pgmq.read(queue_name, vt, qty);
    get diagnostics got = row_count;
    if got > 0 or clock_timestamp() >= stop_at then return; end if;
    perform pg_sleep(poll_interval_ms::double precision / 1000);
  end loop;
end $pgmq$;

create or replace function pgmq.delete(queue_name text, msg_ids bigint[])
returns setof bigint language plpgsql set search_path = pgmq, pg_catalog, public as $pgmq$
begin
  return query execute format('delete from pgmq.%I where msg_id = any($1) returning msg_id', 'q_' || queue_name) using msg_ids;
end $pgmq$;

create or replace function pgmq.archive(queue_name text, msg_ids bigint[])
returns setof bigint language plpgsql set search_path = pgmq, pg_catalog, public as $pgmq$
begin
  return query execute format($fmt$
    with del as (delete from pgmq.%I where msg_id = any($1) returning *)
    insert into pgmq.%I (msg_id, read_ct, enqueued_at, vt, message)
    select msg_id, read_ct, enqueued_at, vt, message from del returning msg_id
  $fmt$, 'q_' || queue_name, 'a_' || queue_name) using msg_ids;
end $pgmq$;

do $$ begin
  if not exists (select 1 from pg_type t join pg_namespace n on n.oid = t.typnamespace
                 where t.typname = 'metrics_result' and n.nspname = 'pgmq') then
    create type pgmq.metrics_result as (
      queue_name text, queue_length bigint, newest_msg_age_sec integer, oldest_msg_age_sec integer,
      total_messages bigint, scrape_time timestamptz, queue_visible_length bigint
    );
  end if;
end $$;

create or replace function pgmq.metrics(queue_name text)
returns setof pgmq.metrics_result language plpgsql set search_path = pgmq, pg_catalog, public as $pgmq$
begin
  return query execute format($fmt$
    select %L::text, count(*)::bigint,
           extract(epoch from now() - max(enqueued_at))::integer, extract(epoch from now() - min(enqueued_at))::integer,
           coalesce((select max(msg_id) from pgmq.%I), 0)::bigint, now(), count(*) filter (where vt <= now())::bigint
    from pgmq.%I
  $fmt$, queue_name, 'q_' || queue_name, 'q_' || queue_name);
end $pgmq$;

create or replace function pgmq.metrics_all()
returns setof pgmq.metrics_result language plpgsql set search_path = pgmq, pg_catalog, public as $pgmq$
declare q text;
begin
  for q in select l.queue_name from pgmq.list_queues() l loop
    return query select * from pgmq.metrics(q);
  end loop;
end $pgmq$;

-- A function added to a project that has the older ones gets the rights of the sibling it extends, not the default (every role may
-- run it): the next step may turn it into SECURITY DEFINER, and that must not widen who can call it.
do $$
declare pair record; sibling aclitem[]; g record;
begin
  for pair in
    select n.oid as new_oid, o.proacl as sibling_acl
    from (values ('send_batch', 'send'), ('read_with_poll', 'read'), ('set_vt', 'read'), ('metrics', 'list_queues'), ('metrics_all', 'list_queues')) as m(new_name, old_name)
    join pg_proc n on n.pronamespace = 'pgmq'::regnamespace and n.proname = m.new_name
    join pg_proc o on o.pronamespace = 'pgmq'::regnamespace and o.proname = m.old_name
    where n.proacl is null and o.proacl is not null
  loop
    execute format('revoke all on function %s from public', pair.new_oid::regprocedure);
    for g in select grantee from aclexplode(pair.sibling_acl) where privilege_type = 'EXECUTE' loop
      execute format('grant execute on function %s to %s', pair.new_oid::regprocedure, case when g.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(g.grantee)) end);
    end loop;
  end loop;
  -- the array forms of delete and archive: the same as the single-id ones
  for pair in
    select n.oid as new_oid, o.proacl as sibling_acl
    from pg_proc n join pg_proc o on o.pronamespace = n.pronamespace and o.proname = n.proname and o.oid <> n.oid
    where n.pronamespace = 'pgmq'::regnamespace and n.proname in ('delete', 'archive') and n.proargtypes::text like '%1016' and o.proargtypes::text not like '%1016'
      and n.proacl is null and o.proacl is not null
  loop
    execute format('revoke all on function %s from public', pair.new_oid::regprocedure);
    for g in select grantee from aclexplode(pair.sibling_acl) where privilege_type = 'EXECUTE' loop
      execute format('grant execute on function %s to %s', pair.new_oid::regprocedure, case when g.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(g.grantee)) end);
    end loop;
  end loop;
end $$;

do $$ begin
  if current_setting('bunbase.new_pgmq') = 'true' then
    grant execute on all functions in schema pgmq to service_role;
  end if;
  if current_setting('bunbase.pgmq_as_owner') = 'true' then
    declare f regprocedure;
    begin
      for f in select oid from pg_proc where pronamespace = 'pgmq'::regnamespace
        and proname in ('create', 'send', 'send_batch', 'read', 'read_with_poll', 'pop', 'set_vt', 'delete', 'archive', 'drop_queue', 'purge_queue', 'list_queues', 'metrics', 'metrics_all')
      loop execute format('alter function %s security definer', f); end loop;
    end;
  end if;
end $$;
`

// ── cron (scheduled jobs) ────────────────────────────────────────────────────

/**
 * pg_cron emulation: the `cron.job` / `cron.job_run_details` tables and
 * schedule/unschedule functions. This only records jobs; the in-process
 * CronService (src/cron/service.ts) reads the table and runs them.
 */
export const CRON_SQL = `
create schema if not exists cron;
-- cron.schedule executes arbitrary SQL as the (superuser) function owner, so it
-- must stay restricted to service_role - matching hosted Supabase, where
-- authenticated cannot schedule jobs.
grant usage on schema cron to service_role;

create table if not exists cron.job (
  jobid bigint generated always as identity primary key,
  schedule text not null,
  command text not null,
  jobname text unique,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

-- tells the scheduler that its list of jobs is out of date
create or replace function cron.jobs_changed() returns trigger language plpgsql as $cron$
begin perform pg_notify('bunbase_cron', ''); return null; end $cron$;
drop trigger if exists bunbase_jobs_changed on cron.job;
create trigger bunbase_jobs_changed after insert or update or delete or truncate on cron.job
  for each statement execute function cron.jobs_changed();

create table if not exists cron.job_run_details (
  runid bigint generated always as identity primary key,
  jobid bigint,
  command text,
  status text,
  return_message text,
  start_time timestamptz,
  end_time timestamptz
);

create or replace function cron.schedule(job_name text, schedule text, command text)
returns bigint language plpgsql security definer set search_path = cron, pg_catalog, public as $cron$
declare id bigint;
begin
  insert into cron.job (jobname, schedule, command) values (job_name, schedule, command)
  on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command, active = true
  returning jobid into id;
  return id;
end $cron$;

create or replace function cron.schedule(schedule text, command text)
returns bigint language plpgsql security definer set search_path = cron, pg_catalog, public as $cron$
begin
  return cron.schedule('job_' || floor(extract(epoch from clock_timestamp()) * 1000)::bigint::text, schedule, command);
end $cron$;

create or replace function cron.unschedule(job_name text)
returns boolean language plpgsql security definer set search_path = cron, pg_catalog, public as $cron$
declare n integer;
begin
  delete from cron.job where jobname = job_name;
  get diagnostics n = row_count;
  return n > 0;
end $cron$;

create or replace function cron.unschedule(job_id bigint)
returns boolean language plpgsql security definer set search_path = cron, pg_catalog, public as $cron$
declare n integer;
begin
  delete from cron.job where jobid = job_id;
  get diagnostics n = row_count;
  return n > 0;
end $cron$;

grant execute on function cron.schedule(text,text,text), cron.schedule(text,text), cron.unschedule(text), cron.unschedule(bigint) to service_role;
`

/**
 * pg_net emulation - the `net.http_get/post/delete` SQL surface. The functions
 * only enqueue into net.http_request_queue; the in-process NetService
 * (src/net/service.ts) performs the HTTP and records the reply in
 * net._http_response, exactly like pg_net's background worker. This lets the
 * common Supabase pattern - a cron job that calls net.http_post to hit an Edge
 * Function - run unchanged, with no C extension on either engine.
 */
export const NET_SQL = `
create schema if not exists net;
-- net.http_* can reach arbitrary URLs from the server (SSRF surface), so keep it
-- restricted to service_role like hosted Supabase - not authenticated.
grant usage on schema net to service_role;

create table if not exists net.http_request_queue (
  id bigint generated always as identity primary key,
  method text not null,
  url text not null,
  headers jsonb not null default '{}'::jsonb,
  body text,
  timeout_milliseconds int not null default 5000,
  created timestamptz not null default now()
);

-- wakes the sender
create or replace function net.request_queued() returns trigger language plpgsql as $net$
begin perform pg_notify('bunbase_net', ''); return null; end $net$;
drop trigger if exists bunbase_request_queued on net.http_request_queue;
create trigger bunbase_request_queued after insert on net.http_request_queue
  for each statement execute function net.request_queued();

create table if not exists net._http_response (
  id bigint primary key,
  status_code int,
  content_type text,
  headers jsonb,
  content text,
  timed_out boolean,
  error_msg text,
  created timestamptz not null default now()
);
grant select on net._http_response to service_role;

-- fold a jsonb param object into the URL as a query string (pg_net semantics)
create or replace function net._merge_params(url text, params jsonb)
returns text language sql immutable as $net$
  select case
    when params is null or params = '{}'::jsonb then url
    else url || (case when position('?' in url) > 0 then '&' else '?' end) ||
      (select string_agg(key || '=' || (value #>> '{}'), '&') from jsonb_each(params))
  end;
$net$;

create or replace function net.http_get(url text, params jsonb default '{}'::jsonb, headers jsonb default '{}'::jsonb, timeout_milliseconds int default 5000)
returns bigint language plpgsql security definer set search_path = net, pg_catalog, public as $net$
declare req_id bigint;
begin
  insert into net.http_request_queue (method, url, headers, body, timeout_milliseconds)
  values ('GET', net._merge_params(url, params), coalesce(headers, '{}'::jsonb), null, timeout_milliseconds)
  returning id into req_id;
  return req_id;
end $net$;

create or replace function net.http_post(url text, body jsonb default '{}'::jsonb, params jsonb default '{}'::jsonb, headers jsonb default '{}'::jsonb, timeout_milliseconds int default 5000)
returns bigint language plpgsql security definer set search_path = net, pg_catalog, public as $net$
declare req_id bigint; hdrs jsonb;
begin
  hdrs := coalesce(headers, '{}'::jsonb);
  -- default the content type to JSON, matching pg_net, unless the caller set one
  if not (hdrs ? 'Content-Type' or hdrs ? 'content-type') then
    hdrs := hdrs || jsonb_build_object('Content-Type', 'application/json');
  end if;
  insert into net.http_request_queue (method, url, headers, body, timeout_milliseconds)
  values ('POST', net._merge_params(url, params), hdrs, body::text, timeout_milliseconds)
  returning id into req_id;
  return req_id;
end $net$;

create or replace function net.http_delete(url text, params jsonb default '{}'::jsonb, headers jsonb default '{}'::jsonb, timeout_milliseconds int default 5000)
returns bigint language plpgsql security definer set search_path = net, pg_catalog, public as $net$
declare req_id bigint;
begin
  insert into net.http_request_queue (method, url, headers, body, timeout_milliseconds)
  values ('DELETE', net._merge_params(url, params), coalesce(headers, '{}'::jsonb), null, timeout_milliseconds)
  returning id into req_id;
  return req_id;
end $net$;

grant execute on function net.http_get(text,jsonb,jsonb,int), net.http_post(text,jsonb,jsonb,jsonb,int), net.http_delete(text,jsonb,jsonb,int) to service_role;
`

/**
 * Small pure-SQL stand-ins for contrib extensions Supabase migrations lean on
 * but which aren't in the PGlite / native builds. `moddatetime` (a BEFORE
 * UPDATE trigger that stamps a timestamp column) is the common one - projects
 * attach it as the updated_at trigger. Created only if absent, so a real
 * extension (where present) still wins.
 */
export const EXT_COMPAT_SQL = `
create schema if not exists extensions;
do $ensure_moddatetime$
begin
  if not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'extensions' and p.proname = 'moddatetime'
  ) then
    execute $fn$
      create function extensions.moddatetime() returns trigger language plpgsql as $mod$
      begin
        if TG_NARGS >= 1 then
          NEW := jsonb_populate_record(NEW, jsonb_build_object(TG_ARGV[0], now()));
        end if;
        return NEW;
      end
      $mod$
    $fn$;
  end if;
end
$ensure_moddatetime$;
`

/**
 * Supabase Vault emulation. Real Vault (supabase_vault + pgsodium) encrypts
 * secrets at rest; we can't ship those C extensions. This stand-in keeps the
 * same surface (vault.secrets, vault.decrypted_secrets, vault.create_secret /
 * update_secret) but stores the secret encrypted with pgcrypto's authenticated
 * symmetric encryption (pgp_sym_encrypt) under a key held in the GUC
 * app.settings.vault_key, set at boot and never stored in the database.
 *
 * SECURITY: the stored `secret` column holds ciphertext; decrypted_secrets
 * decrypts on read. If pgcrypto or the key is unavailable the functions raise,
 * rather than silently falling back to cleartext.
 */
export const VAULT_SQL = `
create schema if not exists vault;
grant usage on schema vault to service_role;

create table if not exists vault.secrets (
  id uuid primary key default gen_random_uuid(),
  name text unique,
  description text not null default '',
  secret text not null,
  key_id uuid,
  nonce bytea,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
grant select, insert, update, delete on vault.secrets to service_role;

-- the encryption key: the session setting made at boot, else the server's key file (empty string if neither)
create or replace function vault._key() returns text
language sql stable security definer set search_path = pg_catalog as $vault$
  select coalesce(
    nullif(current_setting('app.settings.vault_key', true), ''),
    -- the server's own key file beside its data directory: only a superuser can read it, so only through this function
    nullif(trim(pg_read_file(current_setting('data_directory') || '/../bunbase_vault.key', 0, 4096, true)), ''),
    ''
  )
$vault$;
revoke all on function vault._key() from public;

create or replace function vault._encrypt(plain text) returns text
language plpgsql security definer set search_path = vault, extensions, pg_catalog, public as $vault$
declare k text := vault._key();
begin
  if plain is null then return null; end if;
  if k = '' then raise exception 'vault key is not configured'; end if;
  return encode(pgp_sym_encrypt(plain, k), 'base64');
end $vault$;

create or replace function vault._decrypt(cipher text) returns text
language plpgsql security definer set search_path = vault, extensions, pg_catalog, public as $vault$
declare k text := vault._key();
begin
  if cipher is null then return null; end if;
  if k = '' then raise exception 'vault key is not configured'; end if;
  return pgp_sym_decrypt(decode(cipher, 'base64'), k);
end $vault$;

create or replace view vault.decrypted_secrets as
  select id, name, description, secret, vault._decrypt(secret) as decrypted_secret, key_id, nonce, created_at, updated_at
  from vault.secrets;
grant select on vault.decrypted_secrets to service_role;

create or replace function vault.create_secret(new_secret text, new_name text default null, new_description text default '', new_key_id uuid default null)
returns uuid language plpgsql security definer set search_path = vault, pg_catalog, public as $vault$
declare rec_id uuid;
begin
  insert into vault.secrets (name, description, secret, key_id)
  values (new_name, coalesce(new_description, ''), vault._encrypt(new_secret), new_key_id)
  returning id into rec_id;
  return rec_id;
end $vault$;

create or replace function vault.update_secret(secret_id uuid, new_secret text default null, new_name text default null, new_description text default null, new_key_id uuid default null)
returns void language plpgsql security definer set search_path = vault, pg_catalog, public as $vault$
begin
  update vault.secrets set
    secret = case when new_secret is null then secret else vault._encrypt(new_secret) end,
    name = coalesce(new_name, name),
    description = coalesce(new_description, description),
    key_id = coalesce(new_key_id, key_id),
    updated_at = now()
  where id = secret_id;
end $vault$;

grant execute on function vault.create_secret(text,text,text,uuid), vault.update_secret(uuid,text,text,text,uuid) to service_role;
`

/**
 * The rest of a Supabase database that Bunbase has no C extension for: the extra roles, the
 * `supabase_functions` schema (database webhooks - `supabase_functions.http_request()` on top of the
 * `net.*` emulation), GoTrue's bookkeeping tables, Storage's SQL functions, and the empty `graphql`
 * schemas (pg_graphql itself is not available). Idempotent; runs after NET_SQL on every start.
 */
export const SUPABASE_DB_SQL = `
do $$
declare r text;
begin
  foreach r in array array['pgbouncer', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin'] loop
    if not exists (select from pg_roles where rolname = r) then
      execute format('create role %I nologin', r);
    end if;
  end loop;
exception when insufficient_privilege then null;
end $$;

create schema if not exists graphql;
create schema if not exists graphql_public;
grant usage on schema graphql, graphql_public to anon, authenticated, service_role;

create table if not exists storage.migrations (
  id integer primary key, name varchar(100) unique not null, hash varchar(40) not null, executed_at timestamp default current_timestamp
);

create or replace function storage.get_size_by_bucket() returns table (size bigint, bucket_id text)
language sql stable as $$
  select coalesce(sum((metadata->>'size')::bigint), 0)::bigint, bucket_id from storage.objects group by bucket_id
$$;

create or replace function storage.can_insert_object(bucketid text, name text, owner uuid, metadata jsonb) returns void
language plpgsql as $$
begin
  insert into storage.objects (bucket_id, name, owner, metadata) values (bucketid, name, owner, metadata);
  raise exception 'ROLLBACK';
exception when raise_exception then null;
end $$;

create or replace function storage.search(
  prefix text, bucketname text, limits int default 100, levels int default 1, offsets int default 0,
  search text default '', sortcolumn text default 'name', sortorder text default 'asc'
) returns table (name text, id uuid, updated_at timestamptz, created_at timestamptz, last_accessed_at timestamptz, metadata jsonb)
language plpgsql stable as $$
begin
  return query
  with files as (
    select o.name as full_name, o.id, o.updated_at, o.created_at, o.last_accessed_at, o.metadata,
           split_part(substr(o.name, length(prefix) + 1), '/', 1) as leaf,
           position('/' in substr(o.name, length(prefix) + 1)) > 0 as is_folder
    from storage.objects o
    where o.archived_at is null and not o.is_delete_marker
      and o.bucket_id = bucketname and o.name like prefix || '%' and o.name ilike prefix || '%' || search || '%'
  )
  select case when f.is_folder then f.leaf else f.full_name end, case when f.is_folder then null else f.id end,
         max(f.updated_at), min(f.created_at), max(f.last_accessed_at), case when f.is_folder then null else min(f.metadata::text)::jsonb end
  from files f
  group by case when f.is_folder then f.leaf else f.full_name end, case when f.is_folder then null else f.id end, f.is_folder
  order by 1
  limit limits offset offsets;
end $$;

create schema if not exists supabase_functions;
grant usage on schema supabase_functions to anon, authenticated, service_role;
create table if not exists supabase_functions.migrations (version text primary key, inserted_at timestamptz not null default now());
insert into supabase_functions.migrations (version) values ('initial') on conflict do nothing;
create table if not exists supabase_functions.hooks (
  id bigserial primary key, hook_table_id integer not null, hook_name text not null,
  created_at timestamptz not null default now(), request_id bigint
);
create index if not exists supabase_functions_hooks_request_id_idx on supabase_functions.hooks (request_id);
create index if not exists supabase_functions_hooks_h_table_id_h_name_idx on supabase_functions.hooks (hook_table_id, hook_name);

create or replace function supabase_functions.http_request() returns trigger
language plpgsql security definer set search_path = supabase_functions, net, extensions, pg_catalog, public as $fn$
declare
  request_id bigint;
  payload jsonb;
  url text := TG_ARGV[0]::text;
  method text := TG_ARGV[1]::text;
  headers jsonb default '{}'::jsonb;
  params jsonb default '{}'::jsonb;
  timeout_ms integer default 1000;
begin
  if url is null or url = 'null' then raise exception 'url argument is missing'; end if;
  if method is null or method = 'null' then raise exception 'method argument is missing'; end if;
  if TG_ARGV[2] is null or TG_ARGV[2] = 'null' then headers = '{"Content-Type": "application/json"}'::jsonb; else headers = TG_ARGV[2]::jsonb; end if;
  if TG_ARGV[3] is null or TG_ARGV[3] = 'null' then params = '{}'::jsonb; else params = TG_ARGV[3]::jsonb; end if;
  if TG_ARGV[4] is null or TG_ARGV[4] = 'null' then timeout_ms = 1000; else timeout_ms = TG_ARGV[4]::integer; end if;
  case
    when method = 'GET' then
      select http_get into request_id from net.http_get(url, params, headers, timeout_ms);
    when method = 'POST' then
      payload = jsonb_build_object('old_record', OLD, 'record', NEW, 'type', TG_OP, 'table', TG_TABLE_NAME, 'schema', TG_TABLE_SCHEMA);
      select http_post into request_id from net.http_post(url, payload, params, headers, timeout_ms);
    else raise exception 'method argument % is invalid', method;
  end case;
  insert into supabase_functions.hooks (hook_table_id, hook_name, request_id) values (TG_RELID, TG_NAME, request_id);
  return NEW;
end
$fn$;
`
