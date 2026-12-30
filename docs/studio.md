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

## Not in Bunbase

- The AI assistant, log drains, analytics, the vector buckets page.
- Hosted-platform pages: billing, branches, backups, read replicas.
- Studio does not run on the `memory` (pg-mem) engine.

## Extensions page

On the native engine it lists `pg_cron`, `pg_net`, `supabase_vault` and `pgmq` as available: they are SQL here (see
[database.md](database.md#extensions)).
