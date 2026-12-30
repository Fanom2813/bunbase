# Roadmap

**Goal:** take a real Supabase project, point supabase-js at Bunbase, and everything the app does just works, on one server with
real PostgreSQL.

What works today is in [docs/compatibility.md](docs/compatibility.md).

## Order of work

1. Behave as Supabase does.
2. Then be fast and light on one server.
3. Only then think about caching.

## Open

- Storage over S3: `GetObject` with `partNumber` above 1, folder-marker keys (`dir/`), crc32c and crc64nvme checksums
- Queues: `pgmq.send_batch`, and with it Studio's "Expose Queues via PostgREST"
- Refusing `update` and `delete` without a filter inside functions called through the API
- Type generation: composite-type arguments, several schemas at once
- With `--database-url`: realtime without superuser rights, and creating the `anon` and `authenticated` roles when missing
- `Supabase.ai` in Edge Functions
- A published package or installer

## Not planned

- Several copies of the server, read replicas, automatic failover, regions
- Hosting, organizations, billing, branches
- Deno's own APIs in Edge Functions, Iceberg buckets

## How changes are made

- Tests stay green on both engines: `bun run test` and `bun run test:native`.
- New features are tested through the real supabase-js.
- Prefer what PostgreSQL does itself over an imitation of it.
- A gap found by a real project gets a regression test.
