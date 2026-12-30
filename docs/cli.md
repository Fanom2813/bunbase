# Working on a project from your computer

Link the folder of your app to a project, as with the Supabase CLI. The commands are the same, with `bunbase` in place of
`supabase`. Studio shows them with your project's own address and token under **Connect > CLI**.

```
bunbase link https://api.example.com      # asks for the access token that Connect shows; writes supabase/config.toml, if there is none

bunbase db pull                           # the project's schema, as migrations
bunbase migration new add_todos           # an empty migration to write a change in
bunbase db push                           # run what the project does not have yet
bunbase gen types --linked > database.types.ts
bunbase functions deploy
```

- `bunbase link` needs no token for a project on the same computer; there `bunbase link --project-ref <ref>` works too.
- `link` writes `supabase/config.toml` with the settings the project runs with: its own file, what was changed in Studio, and its
  storage buckets. The file explains every setting, and shows those that are not set behind a `#`. It is a copy: changing it does not change the project. A file that is there already stays as it is; to get a new
  copy, move it away and link again. Secrets are left out as `env(NAME)`, each under the name of its setting, and `link` lists the names to set if you want to run the
  project on your computer. It also says what it left out for your safety, such as files outside the folder; read the copy before you
  run a project that is not yours.
- `db push` lists the migrations and asks first. `--dry-run` only lists them, `--yes` does not ask. One that fails changes nothing.
- `db pull` writes the migrations the project ran, and one more for what was changed in Studio without any. `--local` looks at
  this folder's own database instead. `db diff --linked` prints those changes without saving them.
- To compare, `db pull` and `db diff --linked` run the project's migrations in a throwaway WebAssembly database, where SQL cannot reach
  your computer. Read what was pulled before you run it with `bunbase start`. If a migration needs the native engine, `--engine native`
  uses that instead: only for a server you trust.
- `migration list` shows which migrations are here and which the project ran. `unlink` forgets the project.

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
