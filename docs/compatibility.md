# Compatibility with Supabase

What is there, how far it goes, and what differs. [Back to the README](../README.md)

## What is implemented

| Service | Endpoint | Coverage |
| --- | --- | --- |
| REST (PostgREST) | `/rest/v1` | select with embedded resources (to-one, to-many, many-to-many via junction, nested, `!inner`, aliases, hints, casts, JSON paths), all common filter operators incl. `or`/`and` trees, full-text search, order/limit/offset (top-level and per-embed), `single`/`maybeSingle`, `count`, insert/bulk insert, upsert (merge/ignore), update, delete, `Prefer` handling, RPC (scalar, `setof`, void, filters on results), PostgREST-shaped errors |
| Auth (GoTrue) | `/auth/v1` | email/password signup + sign-in, anonymous sign-in, email OTP / magic links / recovery, phone (SMS OTP) sign-in, signup and phone change through Supabase's `[auth.sms.twilio]` provider, session refresh with rotation, `getUser`, `updateUser`, sign-out, admin user CRUD (service key), GoTrue-shaped errors. JWTs are HS256, or ES256/RS256 with your own keys; passwords are bcrypt, as on Supabase |
| Storage | `/storage/v1` | bucket CRUD, upload (raw + multipart), download (with byte ranges), public objects, signed URLs, signed upload URLs, list with folder entries, move/copy, remove, size/MIME limits, a project-wide storage quota. Metadata lives in `storage.objects` with RLS enforced; bytes go through a pluggable driver (files on disk, S3, or memory) |
| Storage over S3 | `/storage/v1/s3` | Supabase's S3 protocol on the same buckets and objects: AWS Signature V4 (header and presigned URLs, signed and unsigned aws-chunked bodies), bucket CRUD, Put/Get/Head/Delete/DeleteObjects, ListObjects(V2), CopyObject, multipart uploads (incl. UploadPartCopy). Works with the AWS SDKs, `@aws-sdk/lib-storage` and the AWS CLI. See [S3 protocol](storage.md#s3-protocol) |
| Edge Functions | `/functions/v1` | `supabase.functions.invoke()` - plain Bun code in `supabase/functions/<name>/index.ts`, each function in a process of its own; see [Edge Functions](functions.md). Or handlers passed via `createBackend({ functions })` |
| Queues (pgmq) | `pgmq.*` | Message queues via a pure-SQL pgmq subset (create/send/read/pop/delete/archive, visibility timeouts). Call from SQL, or over the API once `pgmq` is an exposed schema and users have been granted it. No extension |
| Cron | `cron.*` | Scheduled jobs, drop-in with pg_cron's API — `cron.schedule(name, '*/5 * * * *', 'sql')` (also the `'N seconds'` form), `cron.unschedule(...)`, and the `cron.job` / `cron.job_run_details` tables. Schedules match in **UTC**, like hosted pg_cron; an in-process scheduler runs due jobs and logs to `cron.job_run_details`. Jobs run while bunbase is up, with service-role privileges. No extension |
| HTTP from SQL (pg_net) | `net.*` | `net.http_post` / `net.http_get` / `net.http_delete(...)` enqueue a request that an in-process worker sends, recording the reply in `net._http_response`. Lets a cron job or trigger call an Edge Function or any URL — the common Supabase `cron.schedule(..., $$ select net.http_post(...) $$)` pattern works unchanged. No extension |
| Database Webhooks | config | Fire HTTP requests on table INSERT/UPDATE/DELETE with Supabase's exact payload (`type`/`table`/`schema`/`record`/`old_record`). Configured via `createBackend({ webhooks })`, `backend.webhooks.register()`, or `supabase/webhooks.json`. Built on the CDC pipeline — no extension needed |
| Supabase Studio | port 54323 | The real Studio, always on; see [Studio](studio.md) |
| Realtime | `/realtime/v1` | Without the database: broadcast (JSON and bytes, over WebSocket or HTTP) and presence, on Bun's own publish/subscribe. From the database: `postgres_changes` with every Supabase filter, checked against each subscriber's grants and policies, plus `realtime.send()`, `broadcast_changes()` and replay. Private channels follow the policies on `realtime.messages`. Protocols 1.0.0 and 2.0.0 |

## How complete it is

Rough coverage of the supabase-js SDK surface, measured against what each sub-library can express (all "supported" claims are exercised by the test suite):

| Module | Coverage | Supported | Missing |
| --- | --- | --- | --- |
| Database (`postgrest-js`) | ~100% | a port of PostgREST v14.18 that passes 1,297 of the 1,299 tests of its spec (one its authors left undecided, and one wants a query plan without the `effective_cache_size` that Supabase's database sets): full filter grammar, embeds, spreads, aggregates, JSON paths, upsert, counts, RPC, `.explain()`, `.csv()`, geojson (with PostGIS) | the pg-mem engine has a smaller REST |
| Auth (`auth-js`) | ~100% | a port of GoTrue v2.200, checked with its own API tests: password, anonymous, OTP, magic links, recovery, phone, OAuth with PKCE, custom OAuth2/OIDC providers, ID tokens, wallets, identity linking, MFA (TOTP, phone, WebAuthn, recovery codes), passkeys, SAML SSO, the OAuth 2.1 server, hooks, captcha, the admin API | the pg-mem engine has only the basic sign-ins |
| Storage (`storage-js`) | nearly all | buckets, upload/download, signed URLs + signed uploads, resumable (TUS) uploads that also go on after a restart, image transformations, list/move/copy/remove, size/MIME limits, the S3 protocol, files on disk or in S3 / R2, clearing a CDN in front, vector buckets | Iceberg buckets, on purpose |
| Realtime (`realtime-js`) | nearly all | broadcast (WebSocket, HTTP, database, replay), presence, `postgres_changes` with grants, RLS, all filters and `select`, private channels, both protocols, a "private channels only" switch and limits (`[realtime]` in config.toml) | |
| Edge Functions (`functions-js`) | ~100% of the client | `invoke()`, streaming, WebSockets, background work, secrets, `verify_jwt`, `functions deploy`. **Functions are Bun code, not Deno** | Deno's own APIs and `deno.land` / JSR imports, on purpose; `Supabase.ai` |
| Type generation | ~85% | `bunbase gen types typescript` → `Database` type (Tables/Views/Functions/Enums/Relationships) | composite-type args, multi-schema output |

These come from running Supabase's own test suites against Bunbase; what is known to be missing is in the last column.

Beyond the client SDK, the local platform features real projects depend on also work: **type generation**, **RLS** (enforced on REST, Storage, and realtime), **database webhooks**, **cron**, **queues (pgmq)**, the real [Supabase Studio](studio.md), and Supabase-CLI migration conventions (`db reset` / `db diff`). **pgvector** comes with both main engines (`create extension vector with schema extensions`; 0.8.2, as on Supabase, on the native one). With your own PostgreSQL (`BUNBASE_PG_DIR`, `--database-url`) it is that server's.

## The limits a new project starts with

These are Supabase's, so what works here works there.

| | At the start | To change it |
|---|---|---|
| Rows in one REST answer | 1000 | `[api] max_rows` in config.toml |
| Time for one REST query | 3 s for `anon`, 8 s for signed-in users and the secret key | `alter role anon set statement_timeout = '10s'` |
| `update` and `delete` through REST without a filter | refused | `alter role authenticator set safeupdate.enabled = '0'` |
| `.explain()` | off | `alter role authenticator set pgrst.db_plan_enabled = 'true'` |
| Anonymous sign-ins | off | `[auth] enable_anonymous_sign_ins = true` |
| Queues (`pgmq`) | for the secret key only | `grant usage on schema pgmq`, plus grants and policies on the queue's tables |
| New tables in `public` | in the API at once: turn row-level security on | `[api] auto_expose_new_tables = false` (tables only: as on Supabase, anyone may still call a new function until you `revoke execute … from public`) |

After an `alter role`, run `notify pgrst, 'reload config'`. The API's description of itself (`/rest/v1/`) needs the secret key.

## Row-level security

Every REST/storage request runs inside a transaction with `SET LOCAL role` and `request.jwt.claims`, so policies like this behave identically to hosted Supabase:

```sql
create policy "own rows" on todos
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
```

## Extensions

The extensions Supabase enables by default are available out of the box, so migrations that call `uuid_generate_v4()`, `gen_random_uuid()`, `crypt()`, `citext`, `pg_trgm`, and friends just work: **uuid-ossp, pgcrypto, citext, pg_trgm, ltree, hstore, fuzzystrmatch**. They live in the `extensions` schema (like hosted Supabase) and are on the search path, so both qualified and unqualified calls resolve.

## Known gaps

- `postgres_changes` applies RLS per subscriber for INSERT/UPDATE (the row is re-checked by primary key as that user). DELETE events can't be re-queried (the row is gone), so they are delivered to authenticated/service subscribers but not filtered per-row — hosted Supabase does this via WAL-level policy evaluation (WALRUS).
- Auth emails go through a pluggable `mailer`, SMS codes through a pluggable `smsSender` (both default to the dev inbox). OAuth providers are configured in `[auth.external.*]` or via `BUNBASE_OAUTH_<PROVIDER>_CLIENT_ID`/`_CLIENT_SECRET`.
- Of a changed row over 1 MB, realtime sends only the fields up to 64 bytes and an `errors` entry, as Supabase does.
- PGlite and pg-mem handle one query at a time: fine for development, not for many users. On real Postgres, requests run side by side over a `Bun.SQL` connection pool: your CPU count (2 to 6, at most 3 under 2 GB of RAM) for the embedded server, 5 for `--database-url`. Set `[db] pool_size` in `supabase/config.toml`, `--db-pool` or `BUNBASE_DB_POOL_SIZE` to change it (the variable wins, then the flag); connections open when needed and close after 20 s idle.
- `--database-url` needs an `sslmode` for any server that is not on this machine: `?sslmode=verify-full` for a hosted database (`require` encrypts but does not check the certificate), or `?sslmode=disable` on a trusted network such as Docker's.
- **Unfiltered `UPDATE`/`DELETE` inside a database function** run. Supabase refuses them when the function is called through the API;
  Bunbase refuses only the direct REST calls.
- **`pgmq.send_batch` is missing**, and with it Studio's "Expose Queues via PostgREST".
- **On the wasm engine, time limits are set but do not stop a query**: it has no clock to do so. The native engine stops them.
