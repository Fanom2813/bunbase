# Studio

[Back to the README](../README.md)

`bunbase start` also serves a dashboard, built from Supabase's open-source Studio, on
port 54323 ([http://127.0.0.1:54323](http://127.0.0.1:54323)), as `supabase start` does. There is no container and no
second server: its pages are static files that ship with Bunbase, and the API behind them runs in the same process.

- **What works:** Table Editor, SQL Editor (saved queries are files in `supabase/snippets`), Database, Authentication,
  Storage, Edge Functions (code, test panel), Realtime, Advisors, Query Performance, Cron, Queues, Vault, Webhooks,
  API docs, and Logs, including the Logs Explorer's BigQuery SQL. It works on the native and wasm engines, not on `memory`.
- **Logs** are what the running server recorded: the last 1,000 requests since a log page was first opened, and 2,000 lines
  each for Postgres and functions. They are kept in memory and start empty after a restart.
- **Not there:** the AI assistant, log drains, the pages for analytics and vector buckets, and everything that belongs to Supabase's
  hosted platform (billing, branches, backups, read replicas).
- **Login:** none on your own computer. From anywhere else the browser asks for a password: use any user name and the
  `service_role` key. Everyone is asked when `NODE_ENV=production`, when `BUNBASE_API_EXTERNAL_URL` or the site
  URL is a public address, or with `login = true` (`false` never asks on this computer). **Set one of these before putting a proxy or tunnel in front**: a proxy can make its visitors
  look local. Use HTTPS there, as the password is sent with every request.
- **Connect:** what an app, a folder, an ORM or a coding assistant needs to reach this project; see [the CLI](cli.md).

```toml
[studio]
enabled = true   # false turns it off
port = 54323     # default: the API's port + 2
login = true     # ask for the service_role key on this computer too; left out, it is decided as above
```

A source checkout downloads the pages on the first visit (61 MB, once, kept in `~/.cache/bunbase`); the package and the
single binary contain them.

Studio is Copyright Supabase, under the Apache License 2.0. Bunbase replaces the name and logo, which are Supabase's trademarks, with its own and
leaves out unused files: see [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md). Bunbase is not affiliated with Supabase.
