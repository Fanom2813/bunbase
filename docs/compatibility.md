# Differences from Supabase

Anything not listed here works as in Supabase. Details: [database](database.md), [storage](storage.md),
[functions](functions.md), [studio](studio.md). [Back to the README](../README.md)

| Area | What differs | What to do |
|---|---|---|
| Edge Functions | Bun, not Deno. `Deno.*`, `npm:`/`jsr:` imports, `Supabase.ai` do not work | Write `export default { fetch }`; see [functions.md](functions.md) |
| Functions lifecycle | One process per function; stops after 30 s idle | Nothing; a crash does not affect the server |
| Storage quota | Per-project cap, 413 `storage_quota_exceeded` | `[storage] quota` or `PUT /admin/v1/storage` |
| Storage backend | Per bucket: disk or S3/R2 | `storage = "s3"` and `S3_*` env; then `bunbase storage sync` |
| Storage CDN | No built-in CDN; Cloudflare purge via your own token | `BUNBASE_CLOUDFLARE_*` or `CDN_PURGE_ENDPOINT_URL` |
| S3 protocol | Path-style only; keys from `bunbase keys --s3` | `forcePathStyle: true` |
| Vector buckets | Max 4,000 dimensions; stored in your database | See [storage.md](storage.md) |
| Engines | `memory` (pg-mem): no RLS, no PL/pgSQL, no cron/pgmq | Use `native` or `wasm` for anything real |
| Engine `wasm` | Time limits do not stop a query | Use `native` for timeouts |
| Extensions | A Supabase extension this engine lacks (`postgis`, `pg_graphql`...) is skipped with a NOTICE in migrations; any other unknown name is an error | Check `pg_available_extensions` |
| pg_cron | In-process; UTC; only while Bunbase runs | Keep the server up for jobs |
| pg_net (`net.*`) | Link-local addresses (169.254.x.x, fe80::) are refused; everything else, localhost included, works | Nothing |
| pgmq | Subset: no partitioned or unlogged queues, no message headers | Use plain queues |
| Vault key | A new project has its own random key in `.bunbase/vault-key` (0600); an older one keeps the key derived from the JWT secret | `BUNBASE_VAULT_KEY` (or `VAULT_ENC_KEY`) to set your own |
| Direct Postgres | TCP port only on native; random password | `.bunbase/db-password`, port 54322 |
| Realtime limits | Set in `[realtime]` | `private_only`, `max_channels_per_client`, `max_concurrent_users` |
| Studio | Login is the service_role key off this computer | Set `login = true` behind a proxy |
| Studio logs | In memory, last 1,000 requests | Ship logs elsewhere |
| Studio assistant | Needs your own key; text answers, no tools | `OPENAI_API_KEY`, `BUNBASE_AI_BASE_URL` or `ANTHROPIC_API_KEY` |
| Studio pages | No log drains, analytics, billing, branches | Not available here |
| Auth mail / SMS | Dev inbox (as Supabase's local Inbucket) until a provider is set; SMS fails until one is | Any service, no code: `[auth.sms.http]`, `[auth.email.http]` (see auth.md) |
| Config changes | `[api]` schemas and `max_rows` apply live; everything else needs a restart | Restart after other `config.toml` edits |
| Live settings | Function files, function `.env` and secrets, storage quota | No restart needed |
