import { createClient } from '@supabase/supabase-js'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { loadFunctions, type FunctionFolder } from '../src/node/index.js'
import { denoNotes } from '../src/functions/deno-notes.js'
import { LIMITS } from '../src/functions/process.js'
import { testEngine } from './helpers.js'
import { serve, type RunningServer } from '../src/node/server.js'

/** Functions of a project folder: plain Bun code, each in a process of its own. */
const dir = mkdtempSync(join(tmpdir(), 'fn-process-'))
const write = (file: string, text: string) => {
  const path = join(dir, 'supabase', 'functions', file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}
let functions: FunctionFolder
let backend: BunbaseBackend
let server: RunningServer

beforeAll(async () => {
  write('_shared/greet.ts', `export const greet = (name: string): string => 'Hello ' + name`)
  write('hello/index.ts', `import { greet } from '../_shared/greet.ts'
    export default { async fetch(req: Request) { const { name } = await req.json(); return Response.json({ message: greet(name), url: new URL(req.url).pathname, at: process.env.SUPABASE_URL, internal: [...req.headers.keys()].filter((k) => k.startsWith('x-bunbase-context')) }) } }`)
  write('plain/index.ts', `export default (req, ctx) => Response.json({ role: ctx.auth.role, secret: ctx.env.MY_SECRET })`)
  write('env/index.ts', `export default { fetch: () => Response.json({ secret: process.env.MY_SECRET ?? null, host: process.env.BUNBASE_HOST_SECRET ?? null, pid: process.pid }) }`)
  write('page/index.tsx', `/** @jsxImportSource ./own */
    export default { fetch: () => new Response(<b>hi</b>) }`)
  write('page/own/jsx-runtime.ts', `export const jsx = (tag, { children }) => '<' + tag + '>' + children + '</' + tag + '>'\nexport const jsxs = jsx`)
  write('page/own/jsx-dev-runtime.ts', `export { jsx as jsxDEV } from './jsx-runtime.ts'`)
  write('stream/index.ts', `export default { fetch: () => new Response(new ReadableStream({ async start(c) { for (const x of 'abc') { c.enqueue(new TextEncoder().encode(x)); await Bun.sleep(80) } c.close() } }), { headers: { 'set-cookie': 'a=1' } }) }`)
  write('echo/index.ts', `export default { fetch: async (req) => new Response(req.body, { status: 201, headers: { 'x-method': req.method } }) }`)
  write('throws/index.ts', `export default { fetch() { console.warn('about to'); throw new Error('kaboom') } }`)
  write('dies/index.ts', `export default { fetch() { process.exit(3) } }`)
  write('nothing/index.ts', `export default { fetch() {} }`)
  write('broken/index.ts', `import x from 'npm:ms@2'\nexport default { fetch: () => new Response(x) }`)
  write('deno/index.ts', `Deno.serve(() => new Response('x'))`)
  write('denoenv/index.ts', `import type { X } from 'jsr:@x/types'
    import { key } from '../_shared/key.ts'
    // Deno.env.get('IN_A_COMMENT')
    export default { fetch() { try { return new Response(key()) } catch (e) { return new Response(String(e), { status: 400 }) } } }`)
  write('_shared/key.ts', `export const key = () =>\n  Deno.env.get('MY_SECRET')!`)
  write('both/index.ts', `const env = typeof Deno === 'undefined' ? process.env : Deno.env.toObject()
    export default { fetch: () => new Response(env.MY_SECRET) }`)
  write('typed/index.ts', `// Deno.serve() is not used\nexport default { fetch: () => new Response('typed') } satisfies Deno.ServeDefaultExport`)
  write('later/index.ts', `export default { fetch() { EdgeRuntime.waitUntil(Bun.sleep(50).then(() => console.log('done later'))); return new Response('now') } }`)
  write('chat/index.ts', `export default { fetch(req, server) { if (server.upgrade(req, { headers: { 'x-by': 'chat' } })) return; return new Response('no socket', { status: 426 }) },
    websocket: { open(ws) { ws.send('welcome') }, message(ws, m) { typeof m === 'string' ? ws.send('echo ' + m) : ws.send(m); if (m === 'bye') ws.close(4001, 'told to') } } }`)
  process.env.BUNBASE_HOST_SECRET = 'do-not-leak'
  functions = await loadFunctions(dir, { chat: { verifyJwt: false } })
  backend = await createBackend({ engine: await testEngine(), functions, functionEnv: { MY_SECRET: 'one' }, log: () => {} })
  server = await serve(backend, { port: 0 })
}, 60_000)
afterAll(async () => {
  delete process.env.BUNBASE_HOST_SECRET
  await server.close()
  await backend.close()
  rmSync(dir, { recursive: true, force: true })
})

const call = (path: string, init: RequestInit = {}) => fetch(`${server.url}/functions/v1/${path}`, { method: 'POST', ...init, headers: { authorization: `Bearer ${backend.anonKey}`, ...init.headers } })
const errorOf = async (res: Response) => [res.status, res.headers.get('sb-error-code')]

describe('a function folder', () => {
  it('runs TypeScript with shared code and JSX, called through supabase-js', async () => {
    expect([...functions.keys()]).not.toContain('_shared')
    const { data, error } = await createClient(server.url, backend.publishableKey).functions.invoke('hello', { body: { name: 'bunbase' } })
    expect(error).toBeNull()
    expect(data).toEqual({ message: 'Hello bunbase', url: '/hello', at: 'http://localhost:54321', internal: [] })
    expect(await (await call('page')).text()).toBe('<b>hi</b>')
    expect(await (await call('plain')).json()).toEqual({ role: 'anon', secret: 'one' })
  })

  it('sees its own environment and not the server’s, and a changed secret at the next call', async () => {
    const first = await (await call('env')).json()
    expect(first).toMatchObject({ secret: 'one', host: null })
    expect(first.pid).not.toBe(process.pid)
    expect((await (await call('env')).json()).pid).toBe(first.pid)
    backend.functions.setSecrets({ MY_SECRET: 'two' }, { MY_SECRET: 'one' })
    expect((await (await call('env')).json()).secret).toBe('two')
  })

  it('passes bodies on as they come, both ways', async () => {
    const res = await call('stream')
    const seen: number[] = []
    const t = performance.now()
    for await (const _ of res.body!) seen.push(performance.now() - t)
    expect(res.headers.getSetCookie()).toEqual(['a=1'])
    expect(seen.at(-1)! - seen[0]).toBeGreaterThan(100)
    const big = crypto.getRandomValues(new Uint8Array(65536))
    const back = await call('echo', { body: new Blob(Array(40).fill(big)), method: 'PUT' })
    expect([back.status, back.headers.get('x-method'), (await back.bytes()).length]).toEqual([201, 'PUT', 40 * 65536])
  })

  it('goes on after the answer with EdgeRuntime.waitUntil', async () => {
    const lines: string[] = []
    const log = console.log
    console.log = (line: string) => void lines.push(line)
    try {
      expect(await (await call('later')).text()).toBe('now')
      await Bun.sleep(300)
    } finally {
      console.log = log
    }
    expect(lines).toEqual(['[functions/later] done later'])
  })

  it('takes WebSockets the way Bun does', async () => {
    const ws = new WebSocket(`${server.url.replace('http', 'ws')}/functions/v1/chat`)
    ws.binaryType = 'arraybuffer'
    const got: unknown[] = []
    ws.onmessage = (e) => got.push(typeof e.data === 'string' ? e.data : [...new Uint8Array(e.data)])
    const closed = new Promise<CloseEvent>((r) => (ws.onclose = r))
    await new Promise((r) => (ws.onopen = r))
    ws.send('a')
    ws.send(new Uint8Array([1, 2]))
    ws.send('bye')
    expect(await closed).toMatchObject({ code: 4001, reason: 'told to' })
    expect(got).toEqual(['welcome', 'echo a', [1, 2], 'echo bye'])
    expect((await call('chat')).status).toBe(426)
    // one that asks for a JWT does so here, too
    expect((await fetch(`${server.url}/functions/v1/plain`, { headers: { upgrade: 'websocket', connection: 'upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } })).status).toBe(401)
  })
})

it('lets no one past the check with a WebSocket handshake or our own headers', async () => {
  write('guarded/index.ts', `export default (req, ctx) => { console.log('ran as ' + ctx.auth.role); return new Response(ctx.auth.role) }`)
  await functions.reload()
  const lines: string[] = []
  const log = console.log
  console.log = (line: string) => void lines.push(line)
  try {
    const forged = { 'x-bunbase-context': JSON.stringify({ auth: { role: 'service_role', claims: {} } }) }
    const handshake = { upgrade: 'websocket', connection: 'upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' }
    for (const method of ['GET', 'OPTIONS', 'POST']) await fetch(`${server.url}/functions/v1/guarded`, { method, headers: { ...handshake, ...forged } })
    expect((await backend.functions.connect(new Request('http://x/functions/v1/guarded', { method: 'OPTIONS' }), new URL('http://x/functions/v1/guarded')) as Response).status).toBe(400)
    await Bun.sleep(200)
    // OPTIONS reaches a function without a token, as on Supabase, but as nobody
    expect(lines.filter((l) => !l.endsWith('ran as anon'))).toEqual([])
    lines.length = 0
    expect(await (await call('guarded', { headers: forged })).text()).toBe('anon')
    await call('guarded', { method: 'GET', headers: { ...handshake, ...forged } })
    await Bun.sleep(200)
    expect(lines).toEqual(['[functions/guarded] ran as anon', '[functions/guarded] ran as anon'])
  } finally {
    console.log = log
  }
})

describe('a function that fails', () => {
  it('answers as the runtime of Supabase does, and is there again for the next call', async () => {
    expect(await errorOf(await call('throws'))).toEqual([500, 'EDGE_FUNCTION_ERROR'])
    expect(await errorOf(await call('nothing'))).toEqual([500, 'EDGE_FUNCTION_ERROR'])
    for (let i = 0; i < 2; i++) expect(await errorOf(await call('dies'))).toEqual([500, 'WORKER_ERROR'])
    expect(await errorOf(await call('nowhere'))).toEqual([404, 'NOT_FOUND'])
  })

  it('says what to write instead when the code is for Deno', async () => {
    const lines: string[] = []
    const warn = console.warn
    console.warn = (line: string) => void lines.push(line)
    try {
      expect(await errorOf(await call('broken'))).toEqual([503, 'BOOT_ERROR'])
      expect(await errorOf(await call('deno'))).toEqual([503, 'BOOT_ERROR'])
      expect(lines.join('\n')).toContain(`index.ts:1  use 'ms' instead of 'npm:ms@2' (version: "ms": "2" in`)
      expect(lines.join('\n')).toContain('index.ts:1  use export default { fetch(req) { … } } instead of Deno.serve(…)')
      // one that starts, and hides the error
      lines.length = 0
      expect((await call('denoenv')).status).toBe(400)
      expect(lines.length).toBe(1)
      expect(lines[0].split('\n').slice(1).map((l) => l.trim())).toEqual([
        `../_shared/key.ts:2  use process.env.MY_SECRET instead of Deno.env.get('MY_SECRET')`,
      ])
      // code for both, and plain Bun code
      lines.length = 0
      expect((await call('both')).status).toBe(200)
      expect((await call('env')).status).toBe(200)
      expect(await (await call('typed')).text()).toBe('typed')
      expect(lines).toEqual([])
    } finally {
      console.warn = warn
    }
  })

  it('knows what the imports of Deno are on npm', async () => {
    write('imports/index.ts', `import 'jsr:@supabase/functions-js/edge-runtime.d.ts'
import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.7.1'
import { encodeBase64 } from 'jsr:@std/encoding@1/base64'
import { z } from 'https://deno.land/x/zod@v3.22.4/mod.ts'
import client from 'supabase'
import { Hono } from 'hono'
import { cors } from 'npm:hono@4/cors'
serve(() => Response.json([createClient, encodeBase64, z, client, Hono, cors, Deno.readTextFile('a')]))`)
    write('imports/deno.json', `{ "imports": { "supabase": "jsr:@supabase/supabase-js@2", "hono": "npm:hono@4" } }`)
    const notes = await denoNotes(join(dir, 'supabase', 'functions', 'imports', 'index.ts'))
    expect(notes).toEqual([
      `index.ts:1  remove the import of 'jsr:@supabase/functions-js/edge-runtime.d.ts': it only has types for Deno`,
      `index.ts:2  use export default { fetch(req) { … } } instead of serve(…) from 'https://deno.land/std@0.168.0/http/server.ts'`,
      `index.ts:3  use '@supabase/supabase-js' instead of 'https://esm.sh/@supabase/supabase-js@2.7.1' (version: "@supabase/supabase-js": "2.7.1" in supabase/functions/package.json)`,
      `index.ts:4  run \`bunx jsr add @std/encoding\` in supabase/functions, then import '@std/encoding/base64' instead of 'jsr:@std/encoding@1/base64'`,
      `index.ts:5  use a package from npm instead of 'https://deno.land/x/zod@v3.22.4/mod.ts'`,
      `index.ts:6  use '@supabase/supabase-js' instead of 'jsr:@supabase/supabase-js@2' (version: "@supabase/supabase-js": "2" in supabase/functions/package.json) ('supabase' in Deno's import map, which Bun does not read)`,
      `index.ts:8  use 'hono/cors' instead of 'npm:hono@4/cors' (version: "hono": "4" in supabase/functions/package.json)`,
      `index.ts:9  use await Bun.file(path).text() instead of Deno.readTextFile(path)`,
    ])
  })
})

it('picks up changed, new and removed functions while it runs', async () => {
  functions.watch()
  write('echo/index.ts', `export default { fetch: () => new Response('changed') }`)
  write('fresh/index.ts', `export default { fetch: () => new Response('fresh') }`)
  rmSync(join(dir, 'supabase', 'functions', 'page'), { recursive: true })
  for (let i = 0; i < 60 && !(functions.has('fresh') && !functions.has('page')); i++) await Bun.sleep(50)
  expect([await (await call('echo')).text(), await (await call('fresh')).text(), (await call('page')).status]).toEqual(['changed', 'fresh', 404])
})

it('ends a function that is stuck, and the server goes on meanwhile', async () => {
  const before = { ...LIMITS }
  Object.assign(LIMITS, { answer: 700, stuck: 200 })
  try {
    write('loop/index.ts', `export default { fetch() { for (;;); } }`)
    await functions.reload()
    const stuck = call('loop')
    expect(await (await call('fresh')).text()).toBe('fresh')
    expect(await errorOf(await stuck)).toEqual([504, 'IDLE_TIMEOUT'])
    await Bun.sleep(500)
    expect(await errorOf(await call('loop'))).toEqual([504, 'IDLE_TIMEOUT'])
  } finally {
    Object.assign(LIMITS, before)
  }
})

it('is stopped when idle, but not while it still works', async () => {
  const before = { ...LIMITS }
  Object.assign(LIMITS, { idle: 150 })
  try {
    write('slow/index.ts', `export default { async fetch() { await Bun.sleep(500); return new Response(String(process.pid)) } }`)
    await functions.reload()
    const pid = Number(await (await call('slow')).text())
    expect(() => process.kill(pid, 0)).not.toThrow()
    await Bun.sleep(700)
    expect(() => process.kill(pid, 0)).toThrow()
    expect(Number(await (await call('slow')).text())).not.toBe(pid)
  } finally {
    Object.assign(LIMITS, before)
  }
})

it('knows its name, the keys, and on the native engine the database', async () => {
  write('about/index.ts', `export default { async fetch() {
    const url = process.env.SUPABASE_DB_URL
    return Response.json({ slug: process.env.SUPABASE_FUNCTION_SLUG, keys: JSON.parse(process.env.SUPABASE_PUBLISHABLE_KEYS), jwks: JSON.parse(process.env.SUPABASE_JWKS), user: url ? (await new Bun.SQL(url)\`select current_user::text as u\`)[0].u : 'none' })
  } }`)
  await functions.reload()
  expect(await (await call('about')).json()).toEqual({
    slug: 'about', keys: { default: backend.publishableKey }, jwks: { keys: [] }, user: process.env.BUNBASE_TEST_ENGINE === 'native' ? 'postgres' : 'none',
  })
})
