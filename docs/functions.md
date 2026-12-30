# Edge Functions

[Back to the README](../README.md)

A function is a folder in `supabase/functions/` with an `index.ts` that exports a fetch handler. It is plain
[Bun](https://bun.com/docs) code, the same shape `Bun.serve` takes:

```ts
// supabase/functions/hello/index.ts          bunbase functions new hello
import { createClient } from '@supabase/supabase-js'

export default {
  async fetch(req: Request) {
    const { name } = await req.json()
    const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!, {
      global: { headers: { Authorization: req.headers.get('Authorization')! } }, // acts as the caller
    })
    const { data } = await supabase.from('notes').select()
    return Response.json({ message: `Hello ${name}!`, notes: data })
  },
}
```

- **Packages** come from npm. Missing ones are installed at the first call. To fix their versions, put a `package.json` in
  `supabase/functions/` and run `bun install` there.
- **Its own process.** A function starts with its first call and stops after a minute without work. One that crashes or
  hangs does not affect the server, and it sees only its own environment: `supabase/functions/.env`, `[edge_runtime.secrets]`
  in config.toml, and Supabase's defaults (`SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEYS`, `SUPABASE_SECRET_KEYS`,
  `SUPABASE_JWKS`, ...). It is not a sandbox: a function can read the files the server's user can.
- **The database directly**, on the native engine or with `--database-url`: `new Bun.SQL(process.env.SUPABASE_DB_URL)`.
- **WebSockets**: `fetch(req, server) { server.upgrade(req) }` and a `websocket` object beside it, as in Bun.
- **Work after the answer**: `EdgeRuntime.waitUntil(promise)`.
- **Changes** to the files are picked up while the server runs.
- Every call needs a valid JWT or API key, unless config.toml says `[functions.<name>] verify_jwt = false`.

**Deploy** to a [linked](cli.md) project with `bunbase functions deploy [name ...]`. Without a link, add
`--url https://your-server`. Start that server with
`BUNBASE_DEPLOY_TOKEN` (32 characters or more) and set the same token where you deploy from. Whoever has it can run code on
that server; without it, the server takes no functions. `.env` files are never sent. The Supabase CLI's own
`functions deploy` only talks to Supabase.

**Coming from Supabase**, whose functions run on Deno:

| There | Here |
|---|---|
| `Deno.serve(handler)` | `export default { fetch: handler }` (works there, too) |
| `Deno.env.get('NAME')` | `process.env.NAME` |
| `import x from 'npm:pkg@1'` | `import x from 'pkg'` |
| `jsr:@supabase/supabase-js@2` | `@supabase/supabase-js` |
| `Deno.readFile(path)` | `Bun.file(path).bytes()` |

You need not look for these yourself: call the function once, and the server's log lists each line to change and what to
write there.

`@supabase/server` (`withSupabase`) works as there.
