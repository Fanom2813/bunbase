<p align="center"><img src="assets/logo.svg" width="96" alt="Bunbase logo"></p>

# Bunbase

A Supabase-compatible backend in one process, on real PostgreSQL. No Docker.

Bunbase answers the way Supabase does, so the official `@supabase/supabase-js` works against it unchanged: database API,
Auth, Storage, Realtime and Edge Functions, with a dashboard built from Supabase's open-source Studio. It is made for [Bun](https://bun.com)
and uses what Bun has built in wherever it can.

> [!WARNING]
> **Alpha: not ready for production yet.** Good for local development, prototypes and trying things out.

- **Real PostgreSQL 17**, downloaded and run for you, or a server of your own. Row-level security, triggers and foreign
  keys are Postgres's own.
- **Checked with Supabase's own tests.** The REST API is a port of PostgREST v14.18 and Auth is a port of GoTrue v2.200, each
  tested against the original's test suite. See [Compatibility](docs/compatibility.md) for what is there and what is missing.
- **Your project moves both ways.** It reads `supabase/config.toml`, `supabase/migrations` and `supabase/seed.sql`, and
  tracks migrations as the Supabase CLI does.
- **Cron, queues, webhooks, HTTP from SQL and pgvector** work without installing extensions.
- **Light.** About 86 MB of memory after start and 71 MB after 1,000 inserts and 1,000 reads, PostgreSQL included
  (native engine, on a Mac).
- **Many projects on one server.** `bunbase` opens a page where you create them. Each has its own process and database, and
  gets its domain and HTTPS through Caddy or nginx: [Projects](docs/projects.md).
- **Made for one server.** One process and one database per project, on your computer or a machine you rent. Don't run several copies on
  the same database: there are no read replicas, automatic failover or regions.

## Quick start

You need [Bun](https://bun.com) 1.5 or newer.

```bash
git clone https://github.com/Fanom2813/bunbase.git
cd bunbase
bun install && bun run build && bun link   # puts the `bunbase` command on your PATH

cd ../my-project   # with or without a supabase/ folder
bunbase start
```

> [!CAUTION]
> Bunbase is not on npm. The npm package called `bunbase` is an unrelated project: don't install it.

It runs in the background, with its data in `~/.bunbase`; the folder keeps only your code. `bunbase` opens all your projects in the browser.

The API is now on `http://127.0.0.1:54321` and Studio on `http://127.0.0.1:54323`. The start prints your keys. In development
they are the Supabase CLI's well-known local keys, the same on every machine. Use them with the ordinary client:

```ts
import { createClient } from '@supabase/supabase-js'

const supabase = createClient('http://127.0.0.1:54321', ANON_KEY)

await supabase.auth.signUp({ email: 'me@example.com', password: 'secret123' })
await supabase.from('todos').insert({ title: 'hello' })
const { data } = await supabase.from('todos').select('*').eq('done', false)

supabase
  .channel('feed')
  .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'todos' }, console.log)
  .subscribe()
```

## Commands

```
bunbase                  # all projects, in the browser
bunbase start            # start this folder's project; applies new migrations first
bunbase stop             # stop it (--all: every project)
bunbase engine install   # choose the database engine: native, wasm or memory
bunbase migrate          # apply new migrations and exit
bunbase status           # list applied migrations
bunbase keys             # print the API keys (--s3 for the S3 keys)
bunbase gen types        # print a TypeScript Database type for your schema
bunbase db reset         # wipe the database and local files, then run migrations and seed again
bunbase db diff          # SQL for schema changes that are not in a migration yet (-f <name> saves it)
bunbase db pull          # save those changes as a migration
bunbase db export        # database, roles and stored files in one archive (-o <file>)
bunbase db import        # make a database from such an archive
bunbase functions new    # start a new Edge Function
bunbase functions deploy # send functions to the linked project
bunbase link <address>   # work on a project that runs somewhere else
bunbase db push          # run new migrations on it
bunbase storage sync     # move files after changing where a bucket is kept
```

`bunbase --help` lists every option. [Working on a project from your computer](docs/cli.md) explains `link`, coding assistants and
ORMs; Studio shows all of it with your project's own values under **Connect**.

## Database engines

A project uses `native` on macOS and Linux. To choose another: `bunbase start --engine wasm` the first time, or
`bunbase engine install wasm` (or `native`, `memory`) later.

| Engine | What it is | Use it for |
|---|---|---|
| `native` | PostgreSQL 17, downloaded on the first start (about 12 MB) and reachable only from the same computer | everything |
| `wasm` | [PGlite](https://pglite.dev), PostgreSQL compiled to WebAssembly. One query at a time, and it takes several hundred MB of memory | development where `native` does not run |
| `memory` | an in-memory imitation in plain JavaScript. **Row-level security is not enforced**, and there is no Studio, cron or queues | throwaway previews |

Each engine keeps its own data: changing the engine does not move it. `--engine <name>` uses another one for a single start.

To use a PostgreSQL server you already run: `--database-url postgres://user:pass@host:5432/db?sslmode=verify-full`.

## On a server

One command, as an ordinary user (it checks the download against the release's checksums):

```bash
curl -fsSL https://raw.githubusercontent.com/Fanom2813/bunbase/main/install.sh | sh
bunbase service install   # starts at boot, and again after a failure
```

Or by hand: each [release](https://github.com/Fanom2813/bunbase/releases) has two downloads for Linux. Take one:

```bash
# 1. One program, compiled ahead of time. It needs nothing installed. For Intel and AMD servers.
curl -fL https://github.com/Fanom2813/bunbase/releases/latest/download/bunbase-linux-x64.tar.gz | tar xz bunbase-linux-x64
sudo install bunbase-linux-x64 /usr/local/bin/bunbase

# 2. The package, not compiled, for a server that has Bun 1.5 or newer. Also for ARM servers.
bun install -g https://github.com/Fanom2813/bunbase/releases/latest/download/bunbase.tgz
```

Create your projects in the browser: see [Projects](docs/projects.md). For a container, one project can also run by itself, with its
data in its folder (not as root, PostgreSQL refuses that):

```bash
bunbase start --prod
```

It listens on the network and makes a secret of its own at the first start, kept in `.bunbase/jwt-secret`, so your API keys stay
the same after a restart.

- **Back up `.bunbase/`**: it holds the database, the files and the secret. Without the secret, users have to sign in again and
  Vault secrets cannot be read.
- **Put HTTPS in front** (Caddy, nginx, Cloudflare), as Bunbase speaks plain HTTP. With the proxy on the same machine, add
  `--host 127.0.0.1`, so that nobody can go around it.
- Set `BUNBASE_SITE_URL` to your app's address, and a mail server, for links in emails to work.
- To choose the secret yourself, set `BUNBASE_JWT_SECRET`. With `--database-url` you have to.

To make the program yourself, on a Mac too: `bun run build:binary`, then `sudo install dist-bin/bunbase /usr/local/bin/bunbase`. It holds
Bunbase and Studio. The database engine is downloaded when it is first needed.

## Inside your own program

The whole backend is a function from `Request` to `Response`, so it also runs inside a Bun process, without a port. Run `bun link`
in your Bunbase checkout and `bun link bunbase` in your project:

```ts
import { createBackend } from 'bunbase'
import { createClient } from '@supabase/supabase-js'

const backend = await createBackend({
  migrations: [{ name: '20260101000000_init', sql: 'create table notes (id serial primary key, body text)' }],
})

const supabase = createClient('http://localhost', backend.anonKey, {
  global: { fetch: (input, init) => backend.fetch(new Request(input, init)) },
})
```

Helpers for servers, such as `serve`, `FsStorageDriver` and `loadSupabaseProject`, are in `bunbase/node`.

## Documentation

- [Getting started](docs/getting-started.md): install, start, ports, engines
- [Differences from Supabase](docs/compatibility.md): the short list; the pages below hold the details
- [CLI](docs/cli.md): commands only Bunbase has, what applies live
- [Database](docs/database.md): engines, direct Postgres, cron, net, queues, Vault, realtime
- [Auth](docs/auth.md): signing keys, phone sign-in
- [Storage](docs/storage.md): access, files in S3 or R2, the S3 protocol, quotas, vector buckets, a CDN in front
- [Edge Functions](docs/functions.md): plain Bun code, and how to bring functions over from Deno
- [Studio](docs/studio.md)
- [Projects](docs/projects.md): several on one server, domains, HTTPS, Caddy and nginx
- [Compliance](COMPLIANCE.md), [roadmap](ROADMAP.md), [changelog](CHANGELOG.md)

## Working on Bunbase

```bash
bun install
bun run typecheck
bun run test          # on the wasm engine
bun run test:native   # on real PostgreSQL
```

Versions follow semver: see [Versions and releases](docs/releasing.md). The tests drive the real `@supabase/supabase-js`.

## Credits

Bunbase was inspired by [tinbase](https://github.com/tinbase/tinbase) by Sanket Sahu and contributors. It started from their
code and has since become a project of its own. Thank you.

It stands on [PostgreSQL](https://www.postgresql.org), [Bun](https://bun.com), [PGlite](https://pglite.dev) and
[Supabase](https://supabase.com), whose open-source projects it follows. Studio is Copyright Supabase, under the Apache License 2.0,
and carries Bunbase's name and logo here. All licenses are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Supabase is a trademark of Supabase Inc. Bunbase is not affiliated with or endorsed by Supabase, or by the makers of Bun.

## License

[MIT](LICENSE)
