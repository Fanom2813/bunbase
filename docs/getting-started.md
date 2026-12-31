# Getting started

Anything not listed here works as in Supabase.

## Install

```bash
bun install && bun run build && bun link     # from a clone: puts `bunbase` on your PATH
```

Not on npm: the npm package named `bunbase` is an unrelated project.

## Start

```bash
cd my-app          # a folder with supabase/ (or: bunbase init)
bunbase start      # API on http://127.0.0.1:54321
```

The banner prints `publishable key`, `secret key`, `anon key` and `service_role key`, plus `SUPABASE_URL`.
Keys are the same at every start in development, and new at each start when `NODE_ENV=production`.
`bunbase start --prod` keeps its own secret in `.bunbase/jwt-secret`. `bunbase keys` prints them again.

## Ports

| What | Port |
|---|---|
| API | 54321 (`-p`, `BUNBASE_PORT` or `PORT`) |
| Database | API + 1, native engine only (`[db] port`) |
| Studio | API + 2 (`[studio] port`) |
| Manager (`bunbase`) | 54320 (`--port`) |

If the port is in use, `start` takes the next free one (up to 20 tried) and says so.

## Engines

| Engine | Default on | Cannot |
|---|---|---|
| `native` (PostgreSQL 17, about 12 MB, downloaded once) | macOS and Linux, x64 or arm64 | nothing; the one for real use |
| `wasm` (PGlite) | Windows | more than one query at a time; time limits do not stop a query |
| `memory` (`--engine memory`) | never | row-level security, cron, pgmq; keeps no data; basic sign-ins only |

- Choose with `bunbase start --engine <name>` the first time, or `bunbase engine install native|wasm|memory`.
- `--memory` (wasm only) is an in-memory PGlite database. It is not the `memory` engine.
- `--prod` refuses `--memory` and the `memory` engine.

## Data folders

Everything is in `~/.bunbase` (`BUNBASE_HOME` changes it): the manager, the shared PostgreSQL (`shared/`) and, for each project, `projects/<ref>/` with:

| Path | What |
|---|---|
| `.bunbase/pgdata` (native) or `.bunbase/db` (wasm) | the database |
| `.bunbase/storage` | uploaded files |
| `.bunbase/engine` | the chosen engine |
| `.bunbase/access-token` | for `bunbase link` from another computer (see [cli](cli.md)) |
| `.bunbase/config-secrets.json` | secrets from `config.toml`, readable by the owner only |

Your own folder holds only `supabase/`, and `.bunbase/link.json` when it is linked to a project elsewhere. With `--foreground` or `--prod`
the files above are in the folder's own `.bunbase/`.

Next: [CLI](cli.md) for the commands, [Projects](projects.md) for the manager.
