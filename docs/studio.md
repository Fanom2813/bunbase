# Studio

Anything not listed here works as in Supabase.

## The real Supabase Studio, built in

Served on `http://127.0.0.1:54323` (`[studio] port`, default API port + 2) whenever `bunbase start` runs. No container, no second
server. Studio is Supabase's open-source build with Bunbase's name and logo.

```toml
[studio]
enabled = true   # false turns it off
port = 54323
login = true    # ask for the password on this computer too
```

## Login

- On this computer (127.0.0.1): no login.
- Anywhere else: any user name, password = the **service_role key**. Supabase's local Studio has no such login.
- Login is forced when `NODE_ENV=production`, when `BUNBASE_API_EXTERNAL_URL` or the site URL is a public address, or
  with `login = true`.
- Behind a proxy or tunnel, set one of those first: a proxy can make visitors look local. Use HTTPS, since the password
  goes with every request.

## Logs

Kept in memory and reset on restart: the last 1,000 requests, and the last 2,000 Postgres and function log lines each.

## Slow queries

Query Performance lists what the database spends its time on, and its Index Advisor suggests missing indexes once you enable it
there (native engine only). The texts it shows hold `$1` for values, never what an API caller sent.

## Not in Bunbase

- Log drains, analytics, the vector buckets page.
- Hosted-platform pages: billing, branches, backups, read replicas.
- Studio does not run on the `memory` (pg-mem) engine.

## Secrets

Edge Functions > Secrets saves values for functions, for good (restarts too), and shows only their digests. Vault (Integrations > Vault)
works as on Supabase. See [functions.md](functions.md#environment).

## AI assistant (your own key)

Works once you give it a model; nothing is sent anywhere before that. Studio sends the names of your tables and columns with
the question, never rows. It answers in chat, and names SQL snippets. It has no tools (it does not run SQL by itself).

```bash
OPENAI_API_KEY=sk-... bunbase start                                    # OpenAI (BUNBASE_AI_MODEL=gpt-4.1-mini by default)
BUNBASE_AI_BASE_URL=http://127.0.0.1:11434/v1 BUNBASE_AI_MODEL=llama3 bunbase start   # any OpenAI-compatible service, no key needed for Ollama
ANTHROPIC_API_KEY=... bunbase start                                    # Anthropic (BUNBASE_AI_PROVIDER=anthropic if OpenAI's is also set)
```

## Extensions page

On the native engine it lists `pg_cron`, `pg_net`, `supabase_vault` and `pgmq` as available: they are SQL here (see
[database.md](database.md#extensions)).
