# CLI

Anything not listed here works as in Supabase.

## Bunbase only

- `bunbase start [-p 54321]`: runs the folder's project in the background (API, Studio, database), with its data in `~/.bunbase`. Applies pending migrations first, then prints the keys. See [projects](projects.md#a-project-with-its-code-in-a-folder).
- `bunbase migrate`: apply pending migrations and exit. `bunbase status`: applied migrations, plus a warning for unapplied migrations or unpushed `config.toml` changes.
- `bunbase stop`: stops this folder's project. `--all` stops every project and Bunbase itself.
- `bunbase engine` / `bunbase engine install native|wasm|memory`: show or choose the engine (see [getting-started](getting-started.md)).
- `bunbase keys` prints publishable, secret, anon and service_role keys. `bunbase keys --s3` prints the S3 keys.
- `bunbase gen types --all`: types for every schema (`--schema a,b` for some; default: the schemas the API exposes).
- `bunbase db reset` while `start` runs: the server wipes itself and starts again in place. No need to stop it.
- `bunbase db export -o <file>` / `bunbase db import <file> [--force]`: archive of database, roles and files (native engine).
- `bunbase db pristine`: exit 0 if the database holds only what migrations and seed made, exit 3 if not.
- `bunbase storage sync`: moves files to where the bucket settings say, after a bucket's `storage` changed.
- `bunbase link <https://address>`: asks for the access token that Studio shows under Connect > CLI. No `supabase login`.
  `bunbase link --project-ref <ref>` for a project on this computer.
- `bunbase functions deploy --url <server>` with `BUNBASE_DEPLOY_TOKEN` set, for a server that is not linked. `--prune` removes functions the project lacks.

```
bunbase start --prod                    # network, production mode, own secret; all of it in the folder's .bunbase
bunbase start --engine wasm --memory    # in memory, PGlite, nothing kept
bunbase start --database-url postgres://user:pass@db:5432/app
```

Flags: `--prod`, `--engine native|wasm|memory`, `--memory` (wasm only), `--database-url <url>`, `--dir`, `--data-dir`,
`--storage local|s3`, `--storage-dir`, `--jwt-secret`, `--db-pool <n>`.
`--prod` refuses `memory` and `--memory`. With `--database-url` the database is treated as shared: its bootstrap runs idempotently.

- `bunbase service install | status | logs | uninstall`: run the manager as a systemd or launchd service, started at boot and after failures ([projects.md](projects.md#keep-it-running-service)).

## Not in Bunbase

These Supabase CLI commands print "not available" or "unknown":

- Hosted service: `login`, `logout`, `orgs`, `branches`, `domains`, `vanity-subdomains`, `network-bans`, `network-restrictions`,
  `ssl-enforcement`, `encryption`, `postgres-config`, `backups`, `telemetry`, `snippets`, `notebooks`, `projects create`.
- Local tooling: `db lint`, `db advisors`, `test db`, `migration squash`, `migration down`, `sso`, `functions serve`
  (`bunbase start` serves functions). Docker options do not exist.

## Live changes vs restart

| You change | What happens |
|---|---|
| a file in `supabase/functions/`, or `supabase/functions/.env` | live, no restart; that function reloads |
| `[api] schemas` or `max_rows` in `config.toml` | live, read while serving |
| a migration file in `supabase/migrations/` | NOT run by itself: `bunbase migrate` (linked: `bunbase db push`). `status` and the server warn |
| other `config.toml` settings, edited by hand | NOT applied by itself: `bunbase config push`. The server warns |
| `config push` (or `secrets set` on a linked project) | applied live, or the project starts again (about a second) |

The warnings are printed once per change, while serving:

```
warning: 2 migrations are not applied yet (...): run `bunbase migrate` (`bunbase db push` for a linked project)
warning: config.toml has changes the running project does not have: run `bunbase config push` (or `bunbase stop`, then `bunbase start`)
```

## Config and migrations on a linked project

```
bunbase config diff          # what a push would change
bunbase config push          # shows it, asks, applies (--dry-run, --yes)
bunbase config pull          # brings Studio's settings into supabase/config.toml, comments kept
bunbase migration new add_todos
bunbase db push              # lists the migrations the project lacks, asks first (--dry-run, --yes)
bunbase db pull              # writes what the project ran, and what was changed in Studio, as migrations
bunbase db diff --linked     # prints the changes without saving them
bunbase migration list       # which migrations are here, and which the project ran
```

- `db pull` and `db diff --linked` run the project's migrations in a throwaway WebAssembly database. Read a pulled migration
  before `bunbase start`. `--engine native` uses the native engine instead, only for a server you trust.
- A push sends only what the file says; secrets are read from the environment or `supabase/.env` as `env(NAME)`.
- `link` writes `config.toml` only if none exists. Ports, file paths and `[db]`, `[studio]` are not sent.

## Access token and MCP

- The token is in `.bunbase/access-token` on the server. Whoever has it can change the database and functions. Delete the file to revoke it; Studio makes a new one.
- On your side it is in `.bunbase/link.json`. In CI set `BUNBASE_ACCESS_TOKEN` and run `bunbase link` first.
- A token is sent only over `https://`, or `http://` to this computer or your own network.
- Coding assistants: `<project address>/mcp` with `Authorization: Bearer <access token>`. `?read_only=true` disables writes.

## Direct connections

Native engine only: PostgreSQL also listens on the API port + 1, on `127.0.0.1`. Password is random per project, in `.bunbase/db-password`.
From another computer: `ssh -N -L 54322:127.0.0.1:54322 you@your-server`.

## Environment variables

```
BUNBASE_PORT / PORT         API port (default 54321)      BUNBASE_HOME      manager folder (default ~/.bunbase)
BUNBASE_ENGINE              native | wasm | memory        BUNBASE_PG_DIR    your own PostgreSQL binaries
BUNBASE_JWT_SECRET          JWT secret                    BUNBASE_JWT_ALG   HS256 signs with that secret
BUNBASE_DATABASE_URL / DATABASE_URL                       BUNBASE_DB_POOL_SIZE   connections (2 to 6 by default)
BUNBASE_STORAGE             local | s3                    BUNBASE_STORAGE_QUOTA_BYTES
BUNBASE_ACCESS_TOKEN        for `bunbase link` in CI      BUNBASE_DEPLOY_URL / BUNBASE_DEPLOY_TOKEN
BUNBASE_NO_AUTO_RESTART=1   manager does not restart into a newer install
BUNBASE_NO_UPDATE_CHECK=1   no update notice
BUNBASE_SITE_URL, BUNBASE_API_EXTERNAL_URL, BUNBASE_URI_ALLOW_LIST     emailed links and redirects
BUNBASE_S3_*, BUNBASE_SMTP_*, BUNBASE_RESEND_*, BUNBASE_SMS_*, BUNBASE_CLOUDFLARE_*  S3, mail, SMS, CDN (see `bunbase --help`)
```

## Emulated extensions

`pg_cron`, `pg_net`, `supabase_vault` and `pgmq` are plain SQL in Bunbase, in the schemas `cron`, `net`, `vault` and `pgmq`.
On the native engine they are listed in `pg_available_extensions` and `create extension pg_cron` works. There is no C extension behind them.
