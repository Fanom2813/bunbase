# Working on a project from your computer

Link the folder of your app to a project, as with the Supabase CLI. The commands are the same, with `bunbase` in place of
`supabase`. Studio shows them with your project's own address and token under **Connect > CLI**.

```
bunbase link https://api.example.com      # asks for the access token that Connect shows; writes supabase/config.toml, if there is none

bunbase pull                              # its settings, schema and functions
bunbase config push                       # send your changes in supabase/config.toml
bunbase migration new add_todos           # an empty migration to write a change in
bunbase db push                           # run what the project does not have yet
bunbase gen types --linked > database.types.ts
bunbase functions deploy
```

- `bunbase link` needs no token for a project on the same computer; there `bunbase link --project-ref <ref>` works too.
- `link` writes `supabase/config.toml` with the settings the project runs with: its own file, what was changed in Studio, and its
  storage buckets. The file explains every setting, and shows those that are not set behind a `#`. A file that is there already stays as it is: `config pull` changes it. Secrets are left out as `env(NAME)`, each under the name of its setting, and `link` lists the names to set if you want to run the
  project on your computer. It also says what it left out for your safety, such as files outside the folder; read the copy before you
  run a project that is not yours.
- `db push` lists the migrations and asks first. `--dry-run` only lists them, `--yes` does not ask. One that fails changes nothing.
- `db pull` writes the migrations the project ran, and one more for what was changed in Studio without any. `--local` looks at
  this folder's own database instead. `db diff --linked` prints those changes without saving them.
- To compare, `db pull` and `db diff --linked` run the project's migrations in a throwaway WebAssembly database, where SQL cannot reach
  your computer. Read what was pulled before you run it with `bunbase start`. If a migration needs the native engine, `--engine native`
  uses that instead: only for a server you trust.
- Files edited by hand while the project runs are not applied by themselves, as on Supabase. A migration nobody ran, and a
  `config.toml` change nobody pushed, are said once in the server's output and by `bunbase status`.
- `migration list` shows which migrations are here and which the project ran. `unlink` forgets the project.

## Settings

```
bunbase config diff        # what a push would change
bunbase config push        # shows that, asks, and changes the project
bunbase config pull        # the other way: brings what was changed in Studio into supabase/config.toml
bunbase config validate    # checks the file
```

- A push sends only what your file says. Everything else in the project stays as it is.
- The project then starts again by itself, which takes about a second, and an open Studio shows the new values. If it cannot start with
  them, it goes back to the settings from before, and the push says so.
- What you push wins over what was set in Studio for the same setting.
- A secret is read from your environment, `.env` or `supabase/.env`, as `env(NAME)` in the file says. One that is not set there is not
  sent, and the project keeps its own. The project keeps secrets in `.bunbase/config-secrets.json`, which only its owner can read.
- A pull changes only the values that differ, and keeps your comments. It does not remove anything, nor overwrite a file git has no
  copy of when you use `--yes`. It does not change the address of a mail server or provider that a secret of yours goes to: it tells you.
- Ports, file paths and `[db]`, `[studio]` are about one computer, and are not sent. The text of mail templates is.

## The other commands

| | |
|---|---|
| `functions list`, `download [name]`, `delete <name>` | the project's edge functions |
| `secrets list`, `set NAME=value`, `set --env-file <file>`, `unset NAME` | what functions find in `process.env` |
| `migration up`, `fetch`, `repair --status applied\|reverted <version>` | the history of migrations |
| `db query "<sql>"`, `db query -f <file>` | run SQL on the project; `--json` for scripts |
| `db dump` | its schema as SQL; `--data-only`, `--role-only`, `-s <schema>`, `-f <file>` |
| `storage ls`, `cp`, `mv`, `rm` | its files, as `ss:///bucket/path`; `-r` for a folder |
| `seed buckets` | make the buckets of `config.toml` |
| `projects list`, `projects api-keys` | projects on this computer; the keys of the linked one (`--reveal`) |
| `inspect db <report>` | sizes, index use, locks and more |
| `gen signing-key`, `gen bearer-jwt` | a key to sign tokens with; a token for tests |
| `stop` | stop what `bunbase start` runs in this folder |

What the Supabase CLI has for its hosted service only is not here: accounts, organizations, branches, domains, network rules, backups.
Neither are `db lint`, `db advisors`, `test db`, `migration squash`, `migration down`, `sso`, `functions serve` (`bunbase start` does that) and
the Docker options.

It covers the `public` schema (tables, keys, indexes, enums, sequences, views, functions, triggers, row level security, policies and
rights), extensions, and policies on Storage. Check the file it writes: a renamed column looks like one dropped and one added.

## The access token

It is in `.bunbase/access-token` in the project's folder on the server, made when somebody first opens Connect. **Whoever has it can
change the database and the functions**, so treat it like a password. Delete the file to shut everybody out; Connect then makes a new
one. On your side it is kept in `.bunbase/link.json`, which git ignores. In CI, set `BUNBASE_ACCESS_TOKEN` and run `bunbase link` first.
A token is only sent over `https://`, or `http://` to this computer or your own network.

## Coding assistants (MCP)

A project answers at `/mcp` of its address, with the header `Authorization: Bearer <access token>`. Connect > MCP shows the setting for
Claude Code, Codex, Cursor, VS Code, Gemini CLI, GitHub Copilot and OpenCode. `?read_only=true` lets it change nothing.

## Direct connections and ORMs

With the native engine, PostgreSQL also listens on the port after the API's, on `127.0.0.1` only (`port` under `[db]` in
`config.toml` sets another). You never choose a password for it: each project gets a random one, which Connect > Direct shows in the
address, ready to copy. From another computer, go through SSH: `ssh -N -L 54322:127.0.0.1:54322 you@your-server`.
