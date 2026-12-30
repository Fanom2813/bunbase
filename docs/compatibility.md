# Differences from Supabase

Anything not listed here works as in Supabase. Details: [database](database.md), [storage](storage.md),
[functions](functions.md), [studio](studio.md). [Back to the README](../README.md)

| Area | What differs | What to do |
|---|---|---|
| Edge Functions | Bun, not Deno. `Deno.*`, `npm:`/`jsr:` imports, `Supabase.ai` do not work | Write `export default { fetch }`; see [functions.md](functions.md) |
| Functions lifecycle | One process per function; stops after 30 s idle | Nothing; a crash does not affect the server |
| Storage size | No size limit until set | `[storage] file_size_limit`, per bucket too |
| Storage quota | Per-project cap, 413 `storage_quota_exceeded` | `[storage] quota` or `PUT /admin/v1/storage` |
| Storage backend | Per bucket: disk or S3/R2 | `storage = "s3"` and `S3_*` env; then `bunbase storage sync` |
| Storage CDN | No built-in CDN; Cloudflare purge via your own token | `BUNBASE_CLOUDFLARE_*` or `CDN_PURGE_ENDPOINT_URL` |
| S3 protocol | Path-style only; keys from `bunbase keys --s3` | `forcePathStyle: true` |
| Vector buckets | Max 4,000 dimensions; stored in your database | See [storage.md](storage.md) |
| Engines | `memory` (pg-mem): no RLS, no PL/pgSQL, no cron/pgmq | Use `native` or `wasm` for anything real |
| Engine `wasm` | Time limits do not stop a query | Use `native` for timeouts |
| Extensions | Unknown `create extension` is skipped with a NOTICE, not an error | Check `pg_available_extensions` |
| pg_cron | In-process; UTC; only while Bunbase runs | Keep the server up for jobs |
| pg_net (`net.*`) | Refuses localhost and private addresses | Call public URLs only |
| pgmq | Subset: no `send_batch`, `set_vt`, `metrics`, partitioned queues | Send one message at a time |
| Vault key | Default derived from the JWT secret | `createBackend({ vaultKey })` in production |
| Direct Postgres | TCP port only on native; random password | `.bunbase/db-password`, port 54322 |
| Realtime limits | Set in `[realtime]` | `private_only`, `max_channels_per_client`, `max_concurrent_users` |
| REST, pgmq | `pgmq.send_batch` missing, and with it Studio's "Expose Queues" | Use `pgmq.send` in a loop |
| Studio | Login is the service_role key off this computer | Set `login = true` behind a proxy |
| Studio logs | In memory, last 1,000 requests | Ship logs elsewhere |
| Studio pages | No AI assistant, log drains, analytics, billing, branches | Not available here |
| Auth mail / SMS | Dev inbox unless `mailer` / `smsSender` is given to `createBackend` | Pass your own sender in code |
| Config changes | `[api]` schemas and `max_rows` apply live; everything else needs a restart | Restart after other `config.toml` edits |
| Live settings | Function files, function `.env` and secrets, storage quota | No restart needed |
