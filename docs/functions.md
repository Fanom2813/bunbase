# Edge Functions

Anything not listed here works as in Supabase.

## Bun, not Deno

Each function is `supabase/functions/<name>/index.ts` with `export default { fetch(req) { … } }`. It runs on Bun.
`Deno.*`, `npm:`, `jsr:` and `deno.land` imports do not work. The server's log lists each line to change when a
function was written for Deno.

| Deno (Supabase) | Bunbase |
|---|---|
| `Deno.serve(handler)` | `export default { fetch: handler }` |
| `Deno.env.get('NAME')` | `process.env.NAME` |
| `import x from 'npm:pkg@1'` | `import x from 'pkg'` (then pin it in `supabase/functions/package.json`) |
| `Deno.upgradeWebSocket(req)` | `fetch(req, server) { server.upgrade(req) }` plus a `websocket` object beside it |

Not available: Deno APIs, `Supabase.ai`.

## One process per function

- A function starts with its first request and stops after 30 s without work.
- At most 8 run at once. A function that crashes or hangs answers with an error and does not affect the server.
- Startup may take up to 120 s, to install missing packages (installed at the first call).
- It is not a sandbox: it can read the files the server's user can.

## Environment

A function sees only:

- the server's `PATH`, `HOME`, `TMPDIR`, `TZ`, proxy variables and `NPM_CONFIG_REGISTRY`;
- `SUPABASE_URL` (the API's own URL), `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_PUBLISHABLE_KEYS`,
  `SUPABASE_SECRET_KEYS`, `SUPABASE_JWKS`, `SUPABASE_PUBLIC_URL`, `SUPABASE_FUNCTION_SLUG`;
- `SUPABASE_DB_URL` (native or `--database-url`; native also sets `PGHOST`, `PGPORT`, `PGUSER`);
- `supabase/functions/.env` and `[edge_runtime.secrets]` in `config.toml`.

Editing `.env` or the secrets restarts the functions that use them.

Secrets saved in Studio (Edge Functions > Secrets, as on Supabase), and those of `bunbase secrets set` / `unset` on a linked project, are kept in `.bunbase/function-secrets.json` (owner-only) and win over
`.env` and `[edge_runtime.secrets]`. A secret deleted in Studio (or with `unset`) stays deleted, even when `.env` or `config.toml` still has it, until it is set again. Names starting
`SUPABASE_` are refused, as on Supabase.

## Deploy

Deploy to a Bunbase server with `bunbase functions deploy [name ...] --url https://your-server`. The server must start
with `BUNBASE_DEPLOY_TOKEN` (32 characters or more); without it the server takes no functions. `.env` is never sent.
The Supabase CLI's `functions deploy` only talks to Supabase.

```bash
BUNBASE_DEPLOY_TOKEN=$(openssl rand -hex 24) bunbase start   # on the server
bunbase functions deploy hello --url https://api.example.com  # from your machine, same token in its environment
```

## Databases and WebSockets

- `new Bun.SQL(process.env.SUPABASE_DB_URL)` reaches the database directly.
- `EdgeRuntime.waitUntil(promise)` works for work after the answer.
- Changes to function files are picked up while the server runs.
