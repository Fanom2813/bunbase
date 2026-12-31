# Database, REST, realtime, extensions

Anything not listed here works as in Supabase.

## Engines

Three engines, chosen by `--engine` or the default (`native` on darwin/linux x64/arm64, else `wasm`).

- `native`: real PostgreSQL 17.7. Full fidelity, pgvector 0.8.2, and direct TCP access (below).
- `wasm`: PGlite. Full SQL, no direct TCP port, and a time limit that does not stop a query.
- `pgmem` (`--engine memory`): pure-JS subset. No RLS (policies are skipped), no PL/pgSQL, no cron or pgmq,
  realtime and webhooks unfiltered, reduced introspection. Dev and previews only; `--prod` refuses it.

## Direct Postgres (native engine only)

Listens on `127.0.0.1:54322` (`[db] port`), user `postgres`, password random per project in `.bunbase/db-password`.
Not Supabase's fixed `postgres`/`postgres`.

```bash
psql "postgresql://postgres:$(cat .bunbase/db-password)@127.0.0.1:54322/postgres"
```

Functions get `SUPABASE_DB_URL` (a socket URL on native, your URL with `--database-url`).

## Extensions

- In migrations and seeds, `create extension` of one that Supabase has and this engine lacks (`postgis`, `pg_graphql`...) is
  **skipped with a NOTICE**, so a Supabase migration runs. A name Supabase does not have is an error, as there. Functions of a
  skipped one fail later: check `pg_available_extensions` first.
- `pg_cron`, `pg_net`, `supabase_vault`, `pgmq` are plain SQL (schemas `cron`, `net`, `vault`, `pgmq`); on native they are
  listed and `create extension` works, elsewhere it is a no-op.
- `index_advisor` 0.2.1 and `hypopg` 1.4.6 (native only) suggest the index a slow query lacks. Switch them on in Studio, or:

```sql
create extension if not exists hypopg with schema extensions;
create extension if not exists index_advisor with schema extensions;
select * from extensions.index_advisor('select * from public.orders where customer = $1');
```

## Cron (`cron.*`)

Runs in-process, only while Bunbase is running. Schedules are UTC. `'N seconds'` is accepted. Service role only.

```sql
select cron.schedule('ping', '*/5 * * * *', $$ select net.http_post('https://example.com/hook', '{}'::jsonb) $$);
select cron.schedule('tick', '30 seconds', 'insert into log(note) values (now()::text)');
```

## HTTP from SQL (`net.*`)

`net.http_get`, `net.http_post`, `net.http_delete` queue the request; a worker sends it and writes the reply to
`net._http_response`. Default timeout 5000 ms.

Any address works, this machine's own included (a cron job can call `http://127.0.0.1:54321/functions/v1/x`). Only link-local
addresses (`169.254.x.x`, `fe80::`, where a cloud host hands out its credentials) are refused.

## Queues (`pgmq.*`)

Subset of pgmq 1.5: `create`, `send`, `send_batch`, `read`, `read_with_poll`, `pop`, `set_vt`, `delete`, `archive`, `drop_queue`,
`purge_queue`, `list_queues`, `metrics`, `metrics_all`. **Missing**: partitioned and unlogged queues, message headers.

```sql
select pgmq.create('jobs');
select pgmq.send('jobs', '{"id": 1}'::jsonb);
```

## Vault

Same API (`vault.create_secret`, `vault.decrypted_secrets`). Encryption key differs:

- A new project makes its own random key, kept in `.bunbase/vault-key` (mode 600), apart from the JWT secret, as Supabase keeps its root key
  apart. Set your own with `BUNBASE_VAULT_KEY` (or `VAULT_ENC_KEY`, as self-hosted Supabase). A project made before this keeps the key
  derived from its JWT secret, so its secrets still open (embedders: `createBackend({ vaultKey })`).
- Native engine: stored in `bunbase_vault.key` beside the data directory (mode 600), not in the database. So a direct `psql`
  connection has Vault too, and the key is not in backups of the data directory.

## Realtime

Same client and protocol. Differences:

- `realtime.send(payload jsonb, event text, topic text, private boolean default true)` is in SQL, as on Supabase.
- Limits in `[realtime]` of `config.toml`: `private_only`, `max_channels_per_client`, `max_concurrent_users`.

## REST (`/rest/v1`)

PostgREST v14.18. Differences:

- `[api] schemas`, `max_rows` and `auto_expose_new_tables` are read from `config.toml` while serving; no restart.

## Settings that apply live

| Setting | Applied |
|---|---|
| `[api] schemas`, `max_rows` in `config.toml` | live (file watched) |
| Function files in `supabase/functions/` | live (reloaded on change) |
| `supabase/functions/.env`, `[edge_runtime.secrets]` | live; a running function restarts with the new values |
| Storage quota (`PUT /admin/v1/storage`) | live, persisted |
| Everything else in `config.toml` | restart |
