/**
 * Idempotent bootstrap SQL that shapes a fresh database like a Supabase
 * project. Two variants: the full {@link BOOTSTRAP_SQL} for the real engines,
 * and the reduced {@link MINIMAL_BOOTSTRAP_SQL} below for the pg-mem subset.
 * Both are safe to re-run (create ... if not exists / create or replace).
 */

/**
 * Reduced bootstrap for subset engines (pg-mem) that can't run plpgsql, RLS
 * policies, extensions, or LISTEN/NOTIFY. Just the schemas, core tables, and
 * SQL-language auth helpers needed for the REST + auth CRUD surface. No RLS is
 * enforced here - this path is for local-dev/preview only.
 */
export const MINIMAL_BOOTSTRAP_SQL = `
create schema if not exists auth;
create schema if not exists storage;
create schema if not exists supabase_migrations;

create table if not exists storage.buckets (
  id text primary key,
  name text not null unique,
  owner uuid,
  owner_id text,
  public boolean default false,
  avif_autodetection boolean default false,
  file_size_limit bigint,
  allowed_mime_types text[],
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
alter table storage.buckets add column if not exists owner_id text;
alter table storage.buckets add column if not exists avif_autodetection boolean default false;
alter table storage.buckets add column if not exists type text not null default 'STANDARD';
alter table storage.buckets add column if not exists versioning_status text not null default 'DISABLED';
alter table storage.buckets add column if not exists lifecycle_configuration jsonb;
alter table storage.buckets add column if not exists lifecycle_configuration_generation uuid;

create table if not exists storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text not null,
  name text not null,
  owner uuid,
  owner_id text,
  version text,
  metadata jsonb default '{}'::jsonb,
  user_metadata jsonb,
  path_tokens text[] generated always as (string_to_array(name, '/')) stored,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  last_accessed_at timestamptz default now(),
  unique (bucket_id, name)
);
alter table storage.objects add column if not exists owner_id text;
alter table storage.objects add column if not exists user_metadata jsonb;
alter table storage.objects add column if not exists archived_at timestamptz;
alter table storage.objects add column if not exists is_delete_marker boolean not null default false;
alter table storage.objects add column if not exists is_versioned boolean not null default false;
do $$ begin
  alter table storage.objects add column path_tokens text[] generated always as (string_to_array(name, '/')) stored;
exception when duplicate_column then null; end $$;

-- runtime-mutable storage settings (the project-wide storage quota)
create table if not exists storage.config (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz default now()
);

create table if not exists supabase_migrations.schema_migrations (
  version text primary key,
  name text,
  statements text[],
  applied_at timestamptz default now()
);

create table if not exists supabase_migrations.seed_files (
  path text primary key,
  hash text,
  applied_at timestamptz default now()
);
`

/**
 * Full bootstrap for the real engines (PGlite / native embedded Postgres):
 * extensions, the anon/authenticated/service_role roles, GoTrue-compatible auth
 * schema, storage schema with default RLS policies, migration bookkeeping, and
 * the realtime CDC + broadcast plumbing.
 */
export const BOOTSTRAP_SQL = [`
-- ── Extensions ─────────────────────────────────────────────────────────────
-- Supabase enables these by default and migrations lean on them
-- (uuid_generate_v4(), crypt(), citext, pg_trgm, …). Each is created into the
-- 'extensions' schema like hosted Supabase; any not available in this engine
-- build is skipped rather than aborting the whole bootstrap.
create schema if not exists extensions;
do $$
declare ext text;
begin
  foreach ext in array array['uuid-ossp','pgcrypto','citext','pg_trgm','ltree','hstore','fuzzystrmatch'] loop
    begin
      execute format('create extension if not exists %I with schema extensions', ext);
    exception when others then
      -- extension not bundled in this engine build; continue
    end;
  end loop;
  -- Studio's Query Performance page reads it; it only works when loaded at startup
  begin
    if current_setting('shared_preload_libraries') like '%pg_stat_statements%' then
      create extension if not exists pg_stat_statements with schema extensions;
      -- up to 0.2.1 the settings of a request were kept there as they were sent, with the caller's token
      perform extensions.pg_stat_statements_reset(userid, dbid, queryid) from extensions.pg_stat_statements
        where query like 'select set_config(%' and query like '%request.jwt.claims%' and query not like '%$1%';
    end if;
  exception when others then
    -- not allowed on this server; everything else works without it
  end;
end $$;

-- uuid-ossp isn't in every Postgres build (it needs an external UUID lib at
-- build time - e.g. the theseus Linux binaries omit it). uuid_generate_v4() is
-- the single most-used function from it, so shim it onto core gen_random_uuid()
-- (also a v4 UUID) whenever the real extension isn't present, so migrations
-- that call it work identically on every engine and platform.
do $$
begin
  if not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where p.proname = 'uuid_generate_v4' and n.nspname in ('public', 'extensions')
  ) then
    create function extensions.uuid_generate_v4() returns uuid
      language sql volatile as 'select gen_random_uuid()';
  end if;
end $$;

-- Make extension functions resolvable unqualified (uuid_generate_v4(), …) on
-- the current session (migrations run here) and for future connections.
do $$
begin
  execute 'alter database ' || quote_ident(current_database()) ||
          ' set search_path to "$user", public, extensions';
exception when others then
  -- some engines disallow altering the current database; session SET below still applies
end $$;
set search_path to "$user", public, extensions;
-- hosted Supabase has pg_stat_statements, which turns query ids on: EXPLAIN (VERBOSE) shows a "Query Identifier"
do $$
begin
  execute 'alter database ' || quote_ident(current_database()) || ' set compute_query_id to on';
exception when others then null;
end $$;

-- ── Roles ────────────────────────────────────────────────────────────────
do $$
begin
  if not exists (select from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
  -- The other roles a Supabase database has, so migrations written for it (alter role authenticator …, grant … to
  -- supabase_auth_admin for a hook function, …) run unchanged. None has a password; Bunbase does not log in as them.
  if not exists (select from pg_roles where rolname = 'authenticator') then
    create role authenticator noinherit nologin;
  end if;
  grant anon, authenticated, service_role to authenticator;
  if not exists (select from pg_roles where rolname = 'supabase_auth_admin') then
    create role supabase_auth_admin noinherit nologin;
  end if;
  if not exists (select from pg_roles where rolname = 'supabase_storage_admin') then
    create role supabase_storage_admin noinherit nologin;
  end if;
  if not exists (select from pg_roles where rolname = 'supabase_admin') then
    create role supabase_admin nologin;
  end if;
  if not exists (select from pg_roles where rolname = 'dashboard_user') then
    create role dashboard_user nologin;
  end if;
end $$;

grant usage on schema extensions to anon, authenticated, service_role;
alter role anon set search_path to "$user", public, extensions;
alter role authenticated set search_path to "$user", public, extensions;
alter role service_role set search_path to "$user", public, extensions;

-- Marks a database that starts with Supabase's defaults (1000 rows at most, no unfiltered update or delete, no query plans,
-- no anonymous sign-ins). One that an older Bunbase made, known by the tables only Bunbase has, does not get it.
do $$
begin
  if to_regclass('storage.config') is null and to_regclass('auth.config') is null then
    create schema if not exists bunbase;
    create table if not exists bunbase.supabase_defaults (since timestamptz not null default now());
  end if;
end $$;

-- Only when the database is first set up (auth.users is created further down).
-- This script runs on every start, and granting again would silently undo every
-- revoke the project's migrations made.
do $$
begin
  if to_regclass('auth.users') is null then
    grant usage on schema public to anon, authenticated, service_role;
    grant all on all tables in schema public to anon, authenticated, service_role;
    grant all on all sequences in schema public to anon, authenticated, service_role;
    grant execute on all functions in schema public to anon, authenticated, service_role;

    alter default privileges in schema public
      grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public
      grant all on sequences to anon, authenticated, service_role;
    alter default privileges in schema public
      grant execute on functions to anon, authenticated, service_role;

    -- What Supabase sets on its roles, for new databases only: an older project's app may count on being without.
    -- A migration changes them as there, e.g. alter role anon set statement_timeout = '10s'.
    declare
      s text[];
    begin
      foreach s slice 1 in array array[
        ['anon', 'statement_timeout', '3s'],
        ['authenticated', 'statement_timeout', '8s'],
        ['authenticator', 'statement_timeout', '8s'], -- for the roles without one of their own: service_role
        ['authenticator', 'lock_timeout', '8s']
      ] loop
        -- a database that was a Supabase one keeps what it has
        if not exists (select from pg_roles, unnest(rolconfig) c where rolname = s[1] and starts_with(c, s[2] || '=')) then
          execute format('alter role %I set %s = %L', s[1], s[2], s[3]);
        end if;
      end loop;
    exception when insufficient_privilege then raise warning 'no right to set query time limits on the API roles: there are none';
    end;
  end if;
end $$;
`,
`-- ── Storage schema (storage-api-compatible subset) ───────────────────────
create schema if not exists storage;

-- runtime-mutable storage settings (the project-wide storage quota)
create table if not exists storage.config (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz default now()
);
-- How far this project's storage schema is. This script runs on every start, but grants, policies and row security
-- are set once: what a project's own migrations change about them stays changed. 1 is a project from before this.
insert into storage.config (key, value)
  select 'schema', jsonb_build_object('version', case when to_regclass('storage.objects') is null then 0 else 1 end)
  on conflict (key) do nothing;

do $$ begin
  create type storage.buckettype as enum ('STANDARD', 'ANALYTICS', 'VECTOR');
exception when duplicate_object then null; end $$;

create table if not exists storage.buckets (
  id text primary key,
  name text not null unique,
  owner uuid,
  owner_id text,
  public boolean default false,
  avif_autodetection boolean default false,
  file_size_limit bigint,
  allowed_mime_types text[],
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
alter table storage.buckets add column if not exists owner_id text;
alter table storage.buckets add column if not exists avif_autodetection boolean default false;
alter table storage.buckets add column if not exists type storage.buckettype not null default 'STANDARD';
alter table storage.buckets add column if not exists versioning_status text not null default 'DISABLED';
alter table storage.buckets add column if not exists lifecycle_configuration jsonb;
alter table storage.buckets add column if not exists lifecycle_configuration_generation uuid;

create table if not exists storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text not null references storage.buckets(id),
  name text not null,
  owner uuid,
  owner_id text,
  version text,
  metadata jsonb default '{}'::jsonb,
  user_metadata jsonb,
  path_tokens text[] generated always as (string_to_array(name, '/')) stored,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  last_accessed_at timestamptz default now()
);
alter table storage.objects add column if not exists owner_id text;
alter table storage.objects add column if not exists user_metadata jsonb;
-- versions of an object: the current one has no archived_at, one made while the bucket kept no versions is not is_versioned
alter table storage.objects add column if not exists archived_at timestamptz;
alter table storage.objects add column if not exists is_delete_marker boolean not null default false;
alter table storage.objects add column if not exists is_versioned boolean not null default false;
do $$ begin
  alter table storage.objects add column path_tokens text[] generated always as (string_to_array(name, '/')) stored;
exception when duplicate_column then null; end $$;

create index if not exists objects_bucket_name_idx on storage.objects(bucket_id, name);
create unique index if not exists idx_objects_current_version on storage.objects (bucket_id, name collate "C") where archived_at is null;
create unique index if not exists idx_objects_null_version on storage.objects (bucket_id, name collate "C") where not is_versioned;
create unique index if not exists objects_bucket_id_name_version_key on storage.objects (bucket_id, name collate "C", version) nulls not distinct;
-- Folders are listed by prefix, whatever its case. Under row-level security Postgres only looks into an index with functions
-- that are marked as telling nothing about what they are given; lower() tells nothing but is not marked, so this is lower()
-- with the mark. Only a superuser may set it: elsewhere the listing is as right, but reads the whole bucket for such users.
do $$ begin
  if to_regprocedure('storage.fold_case(text)') is null then
    begin
      create function storage.fold_case(text) returns text language internal immutable strict leakproof parallel safe as 'lower';
    exception when insufficient_privilege then
      create function storage.fold_case(text) returns text language sql immutable strict parallel safe as 'select lower($1)';
    end;
  end if;
end $$;
create index if not exists idx_objects_folder on storage.objects (bucket_id, storage.fold_case(name) collate "C") where archived_at is null;
create index if not exists idx_objects_archived on storage.objects (bucket_id, archived_at, name collate "C") where archived_at is not null;

-- Vector buckets and their indexes (src/storage/vectors.ts); each index's vectors are in a table of their own.
create table if not exists storage.buckets_vectors (
  id text not null primary key,
  type storage.buckettype not null default 'VECTOR',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists storage.vector_indexes (
  id text primary key default gen_random_uuid(),
  name text collate "C" not null,
  bucket_id text not null references storage.buckets_vectors(id),
  data_type text not null,
  dimension integer not null,
  distance_metric text not null,
  metadata_configuration jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists vector_indexes_name_bucket_id_idx on storage.vector_indexes (name, bucket_id);

-- Versioning can't be taken back once it has been on, only suspended.
create or replace function storage.enforce_versioning_status_transition() returns trigger
language plpgsql as $$
begin
  if new.versioning_status <> old.versioning_status
     and (new.versioning_status = 'DISABLED' or (old.versioning_status = 'DISABLED' and new.versioning_status = 'SUSPENDED')) then
    raise exception 'Cannot transition bucket versioning status from % to %', old.versioning_status, new.versioning_status;
  end if;
  return new;
end $$;
create or replace trigger enforce_versioning_status_transition before update of versioning_status on storage.buckets
  for each row execute function storage.enforce_versioning_status_transition();

-- Lifecycle rules are set through the storage API, which checks them; a policy on the bucket is not enough to write them.
create or replace function storage.protect_bucket_lifecycle() returns trigger
language plpgsql as $$
begin
  if current_user in ('anon', 'authenticated') then
    if tg_op = 'INSERT' and new.lifecycle_configuration is null and new.lifecycle_configuration_generation is null then return null; end if;
    if tg_op = 'UPDATE' and (old.lifecycle_configuration, old.lifecycle_configuration_generation)
         is not distinct from (new.lifecycle_configuration, new.lifecycle_configuration_generation) then return null; end if;
    raise exception 'bucket control columns may only be changed by the configured storage service role' using errcode = '42501';
  end if;
  return null;
end $$;
create or replace trigger protect_bucket_lifecycle after insert or update on storage.buckets
  for each row execute function storage.protect_bucket_lifecycle();

grant usage on schema storage to anon, authenticated, service_role;

create or replace function storage.foldername(name text) returns text[]
language sql immutable as $$
  select (string_to_array(name, '/'))[1 : array_length(string_to_array(name, '/'), 1) - 1]
$$;

create or replace function storage.filename(name text) returns text
language sql immutable as $$
  select (string_to_array(name, '/'))[array_length(string_to_array(name, '/'), 1)]
$$;

create or replace function storage.extension(name text) returns text
language sql immutable as $$
  select reverse(split_part(reverse(storage.filename(name)), '.', 1))
$$;

-- The public buckets, for policies: a caller's own rights show no bucket unless a policy on storage.buckets does.
create schema if not exists bunbase;
create or replace function bunbase.public_buckets() returns setof text
language sql stable security definer set search_path = '' as $$
  select id from storage.buckets where public
$$;

do $$
declare had int := (select (value ->> 'version')::int from storage.config where key = 'schema');
begin
  if had < 1 then
    alter table storage.objects enable row level security;
    grant all on storage.objects to service_role;
    grant select, insert, update, delete on storage.objects to anon, authenticated;
    -- As on Supabase there are no policies to begin with: files are private until a migration says who may do what.
    -- (Projects made before this keep bunbase_authenticated_all and bunbase_public_read, which let every user do anything.)
  end if;
  if had < 2 then
    -- as on Supabase: who may see or change a bucket is up to policies on storage.buckets, and there are none to begin with
    alter table storage.buckets enable row level security;
    grant all on storage.buckets to service_role;
    grant select, insert, update, delete on storage.buckets to anon, authenticated;
    -- the default policy of an older project looked at storage.buckets with the caller's rights
    if exists (select from pg_policies where schemaname = 'storage' and tablename = 'objects'
               and policyname = 'bunbase_public_read' and qual like '%FROM storage.buckets%' and qual not like '% AND %') then
      alter policy bunbase_public_read on storage.objects using (bucket_id in (select bunbase.public_buckets()));
    end if;
    revoke truncate, references, trigger on storage.objects from anon, authenticated;
  end if;
  if had < 3 then
    alter table storage.buckets
      add constraint buckets_versioning_status_check check (versioning_status in ('DISABLED', 'ENABLED', 'SUSPENDED')),
      add constraint buckets_versioning_standard_only_check check (type = 'STANDARD' or versioning_status = 'DISABLED'),
      add constraint buckets_lifecycle_configuration_pair_check
        check ((lifecycle_configuration is null) = (lifecycle_configuration_generation is null));
    -- one row per name no longer holds; the indexes above say what does
    alter table storage.objects drop constraint if exists objects_bucket_id_name_key;
    -- lifecycle rules used to be kept beside the bucket
    update storage.buckets b set lifecycle_configuration = c.value, lifecycle_configuration_generation = gen_random_uuid()
      from storage.config c where c.key = 'bucket-lifecycle:' || b.id;
    delete from storage.config where key like 'bucket-lifecycle:%';
  end if;
  if had < 4 then
    alter table storage.buckets_vectors enable row level security;
    alter table storage.vector_indexes enable row level security;
    grant select on storage.buckets_vectors, storage.vector_indexes to anon, authenticated, service_role;
  end if;
  update storage.config set value = '{"version": 4}', updated_at = now() where key = 'schema' and had < 4;
end $$;

-- ── Migration bookkeeping (same table the Supabase CLI uses) ─────────────
create schema if not exists supabase_migrations;

create table if not exists supabase_migrations.schema_migrations (
  version text primary key,
  name text,
  statements text[],
  applied_at timestamptz default now()
);

create table if not exists supabase_migrations.seed_files (
  path text primary key,
  hash text,
  applied_at timestamptz default now()
);

-- ── Realtime CDC plumbing ─────────────────────────────────────────────────
create schema if not exists bunbase;

-- ── Uploads in pieces that are not finished yet (src/storage/uploads.ts) ────
create table if not exists bunbase.uploads (
  id text primary key,
  kind text not null,
  state jsonb not null,
  started_at timestamptz not null default now()
);
create table if not exists bunbase.upload_pieces (
  upload_id text not null references bunbase.uploads on delete cascade,
  n int not null,
  staged text not null,
  size bigint not null,
  etag text not null,
  stored_at timestamptz not null default now(),
  primary key (upload_id, n)
);

-- NOTIFY carries at most 8 kB, so anything longer goes in numbered pieces, which
-- Database.listenLarge puts together again. They arrive in order and unmixed.
create or replace function bunbase.notify_large(channel text, payload text) returns void
language plpgsql as $$
declare
  id text;
  size int;
  n int;
begin
  if octet_length(payload) < 7900 then
    perform pg_notify(channel, payload);
    return;
  end if;
  size := case when octet_length(payload) = length(payload) then 7800 else 1950 end;
  n := (length(payload) + size - 1) / size;
  id := gen_random_uuid();
  for i in 1 .. n loop
    perform pg_notify(channel, '#' || id || ' ' || i || '/' || n || ' ' || substr(payload, (i - 1) * size + 1, size));
  end loop;
end $$;
revoke all on function bunbase.notify_large from public;

create or replace function bunbase.cdc_notify() returns trigger
language plpgsql security definer as $$
declare
  new_row json := case when TG_OP <> 'DELETE' then row_to_json(NEW) end;
  old_row json := case when TG_OP <> 'INSERT' then row_to_json(OLD) end;
  errors json;
begin
  -- like Supabase: of a change over 1 MB, only the small fields
  if octet_length(new_row::text) > 1048576 or octet_length(old_row::text) > 1048576 then
    new_row := (select json_object_agg(key, value) from json_each(new_row) where octet_length(value::text) <= 64);
    old_row := (select json_object_agg(key, value) from json_each(old_row) where octet_length(value::text) <= 64);
    errors := json_build_array('Error 413: Payload Too Large');
  end if;
  perform bunbase.notify_large('bunbase_cdc', json_build_object(
    'schema', TG_TABLE_SCHEMA,
    'table', TG_TABLE_NAME,
    'type', TG_OP,
    'commit_timestamp', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'record', new_row,
    'old_record', old_row,
    'errors', errors
  )::text);
  return null;
end $$;

-- Supabase projects have it, and their migrations add tables to it.
do $$ begin
  if not exists (select from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
exception when insufficient_privilege then null;
end $$;

-- ── Realtime Authorization + broadcast-from-database ──────────────────────
-- Mirrors Supabase Realtime: developers write RLS policies on
-- realtime.messages using realtime.topic(); a SELECT policy grants a private
-- channel's subscribers the right to *receive*, an INSERT policy the right to
-- *broadcast*. realtime.send() lets the database push a broadcast to a topic.
create schema if not exists realtime;

create table if not exists realtime.messages (
  id uuid not null default gen_random_uuid(),
  topic text not null,
  extension text not null,
  event text,
  payload jsonb,
  private boolean default false,
  inserted_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (id)
);
alter table realtime.messages enable row level security;
alter table realtime.messages add column if not exists binary_payload bytea;
alter table realtime.messages add column if not exists expires_at timestamptz;
-- the moment of writing, not of the transaction's start, so replay keeps the order messages were sent in
alter table realtime.messages alter column inserted_at set default clock_timestamp();
create index if not exists messages_replay_idx on realtime.messages (topic, inserted_at desc) where private;

grant usage on schema realtime to anon, authenticated, service_role;
do $$
begin
  -- it used to be everything, and row-level security does not hold back a truncate
  if has_table_privilege('anon', 'realtime.messages', 'truncate') then
    revoke all on realtime.messages from anon, authenticated;
  end if;
end $$;
grant select, insert, update on realtime.messages to anon, authenticated;
grant all on realtime.messages to service_role;

-- the topic currently being authorized/broadcast (set per operation)
create or replace function realtime.topic() returns text
  language sql stable as $$ select nullif(current_setting('realtime.topic', true), '') $$;

-- A row here is a broadcast, whoever inserts it, except those the server stores after sending them itself.
create or replace function realtime.message_inserted() returns trigger
language plpgsql security definer as $$
begin
  if NEW.extension = 'broadcast' and coalesce(current_setting('bunbase.stored_only', true), '') <> 'on' then
    perform bunbase.notify_large('bunbase_realtime_broadcast', json_build_object(
      'id', NEW.id, 'topic', NEW.topic, 'event', NEW.event, 'payload', NEW.payload, 'private', coalesce(NEW.private, false),
      'binary', encode(NEW.binary_payload, 'base64')
    )::text);
  end if;
  return null;
end $$;
drop trigger if exists bunbase_message_inserted on realtime.messages;
create trigger bunbase_message_inserted after insert on realtime.messages
  for each row execute function realtime.message_inserted();

-- Public messages can't be replayed, so they are sent without being stored.
create or replace function realtime.send_public(payload jsonb, bytes bytea, event text, topic text) returns void
language plpgsql security definer as $$
begin
  perform bunbase.notify_large('bunbase_realtime_broadcast', json_build_object(
    'id', gen_random_uuid(), 'topic', topic, 'event', event, 'payload', payload, 'private', false, 'binary', encode(bytes, 'base64')
  )::text);
end $$;

-- Push a broadcast to everyone on <topic> from SQL. A private one takes the caller's
-- right to insert into realtime.messages, as on Supabase. Never fails the caller's transaction.
create or replace function realtime.send(payload jsonb, event text, topic text, private boolean default true)
  returns void language plpgsql as $$
begin
  if private then
    perform set_config('realtime.topic', topic, true);
    insert into realtime.messages (payload, event, topic, private, extension) values (payload, event, topic, true, 'broadcast');
  else
    perform realtime.send_public(payload, null, event, topic);
  end if;
exception when others then
  raise warning 'ErrorSendingBroadcastMessage: %', sqlerrm;
end $$;

create or replace function realtime.send_binary(payload bytea, event text, topic text, private boolean default true)
  returns void language plpgsql as $$
begin
  if private then
    perform set_config('realtime.topic', topic, true);
    insert into realtime.messages (binary_payload, event, topic, private, extension) values (payload, event, topic, true, 'broadcast');
  else
    perform realtime.send_public(null, payload, event, topic);
  end if;
exception when others then
  raise warning 'ErrorSendingBroadcastMessage: %', sqlerrm;
end $$;

-- For triggers: sends the changed row to a private topic.
create or replace function realtime.broadcast_changes(
  topic_name text, event_name text, operation text, table_name text, table_schema text, new record, old record, level text default 'ROW'
) returns void language plpgsql as $$
begin
  if level = 'STATEMENT' then
    raise exception 'function can only be triggered for each row, not for each statement';
  end if;
  perform realtime.send(
    jsonb_build_object('old_record', old, 'record', new, 'operation', operation, 'table', table_name, 'schema', table_schema),
    event_name, topic_name
  );
end $$;

-- What a user may do on a private topic, by trying it: 'r:' and 'w:' for each extension
-- whose policies let them select and insert. Everything it does is undone.
create or replace function bunbase.realtime_access(as_role text, claims text, on_topic text) returns text
language plpgsql as $$
declare
  kinds text[] := '{broadcast,presence,persistence}';
  kind text;
  ids uuid[];
  seen text[];
  res text := '';
begin
  begin
    perform set_config('realtime.topic', on_topic, true), set_config('bunbase.stored_only', 'on', true);
    with probe as (
      insert into realtime.messages (topic, extension, event, payload, private)
      select on_topic, k, 'authz', '{}', true from unnest(kinds) k returning id
    ) select array_agg(id) into ids from probe;
    perform set_config('role', as_role, true), set_config('request.jwt.claims', claims, true);
    select coalesce(array_agg(m.extension), '{}') into seen from realtime.messages m where m.id = any(ids);
    foreach kind in array kinds loop
      if kind = any(seen) then res := res || 'r:' || kind || ' '; end if;
      begin
        insert into realtime.messages (topic, extension, event, payload, private) values (on_topic, kind, 'authz', '{}', true);
        res := res || 'w:' || kind || ' ';
      exception when others then null;
      end;
    end loop;
    raise exception using errcode = 'TB001';
  exception
    when sqlstate 'TB001' then null;
    when others then res := '';
  end;
  return res;
end $$;
revoke all on function bunbase.realtime_access from public;

-- Studio's read-only queries: from an assistant connected with ?read_only=true, and to the
-- logs. Setting a role is not enough, as the query could set it back. PostgreSQL refuses
-- that inside a security definer function, and a loop over a query takes only one that
-- returns rows: no do, no copy. Where the roles can't be made, these queries are refused.
do $$
begin
  if not exists (select from pg_roles where rolname = 'bunbase_reader') then
    create role bunbase_reader nologin bypassrls;
  end if;
  if not exists (select from pg_roles where rolname = 'bunbase_log_reader') then
    create role bunbase_log_reader nologin;
  end if;
  grant pg_read_all_data to bunbase_reader;
  create or replace function bunbase.read_only(query text) returns setof json
    language plpgsql security definer as $f$
  declare r record;
  begin
    for r in execute query loop return next to_json(r); end loop;
  end $f$;
  create or replace function bunbase.read_logs(query text, logs jsonb) returns setof json
    language plpgsql security definer as $f$
  declare r record;
  begin
    for r in execute query using logs loop return next to_json(r); end loop;
  end $f$;
  revoke all on function bunbase.read_only, bunbase.read_logs from public;
  grant usage, create on schema bunbase to bunbase_reader, bunbase_log_reader;
  alter function bunbase.read_only owner to bunbase_reader;
  alter function bunbase.read_logs owner to bunbase_log_reader;
  revoke create on schema bunbase from bunbase_reader, bunbase_log_reader;
exception when insufficient_privilege then
  drop function if exists bunbase.read_only(text);
  drop function if exists bunbase.read_logs(text, jsonb);
end $$;

grant execute on function realtime.topic() to anon, authenticated, service_role;
grant execute on function realtime.send(jsonb, text, text, boolean) to anon, authenticated, service_role;
grant execute on function realtime.send_binary(bytea, text, text, boolean) to anon, authenticated, service_role;
`]
