import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeSupported } from '../src/default-engine.js'
import { snapshotSchema, snapshotToJson } from '../src/db/schema-diff.js'
import { Database } from '../src/db/database.js'
import { projectAddress } from '../src/cli/link.js'
import { findAvailablePort } from '../src/node/server.js'

/** `bunbase link` and what follows from it: the real program, with one folder that serves and another that is linked to it. */
const CLI = join(import.meta.dirname, '../src/cli.ts')
const [server, app] = ['server', 'app'].map((n) => mkdtempSync(join(tmpdir(), `link-${n}-`)))
const env = { ...process.env, BUNBASE_HOME: join(app, 'no-manager'), BUNBASE_ENGINE: 'native', BUNBASE_ACCESS_TOKEN: '', BUNBASE_DEPLOY_TOKEN: '', BUNBASE_DEPLOY_URL: '' }
let port: number
let child: Bun.Subprocess
let token: string
const url = () => `http://127.0.0.1:${port}`

const bunbase = async (args: string[], extra: Record<string, string> = {}) => {
  const p = Bun.spawn([process.execPath, CLI, ...args, '--dir', app], { env: { ...env, ...extra }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { out, err, code }
}
const sql = async (query: string) => {
  const res = await fetch(`http://127.0.0.1:${port + 2}/api/platform/pg-meta/default/query`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }) })
  expect(res.status).toBeLessThan(300)
  return res.json() as Promise<any[]>
}
const migrations = () => readdirSync(join(app, 'supabase', 'migrations')).sort()
const mcp = (body: object, key = token) =>
  fetch(`${url()}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }) })

describe.skipIf(!nativeSupported(process))('a linked project', () => {
  beforeAll(async () => {
    port = (await findAvailablePort(47310, '127.0.0.1', 200))!
    mkdirSync(join(server, 'supabase', 'migrations'), { recursive: true })
    writeFileSync(join(server, 'supabase', 'migrations', '20260101000000_first.sql'), 'create table first (id int primary key);\n')
    writeFileSync(join(server, 'supabase', 'config.toml'), '[api]\nmax_rows = 77\n')
    child = Bun.spawn([process.execPath, CLI, 'start', '--dir', server, '--port', String(port)], { env, stdout: 'ignore', stderr: 'inherit' })
    for (let i = 0; i < 300 && !(await fetch(`${url()}/auth/v1/health`).then((r) => r.ok, () => false)); i++) await Bun.sleep(100)
  }, 60_000)
  afterAll(async () => {
    child.kill('SIGTERM')
    await child.exited
    for (const d of [server, app]) rmSync(d, { recursive: true, force: true })
  })

  it('lets nobody in before a token was made, nor with an API key', async () => {
    for (const path of ['/mcp', '/bunbase/v1/schema', '/bunbase/v1/project']) {
      expect((await fetch(url() + path, { headers: { authorization: 'Bearer ' } })).status).toBe(401)
      expect((await fetch(url() + path)).status).toBe(401)
    }
    const shown = (await (await fetch(`http://127.0.0.1:${port + 2}/api/platform/projects/default/connect`)).json()) as any
    token = shown.token
    expect(token).toMatch(/^bbp_[0-9a-f]{48}$/)
    expect(statSync(join(server, '.bunbase', 'access-token')).mode & 0o777).toBe(0o600)
    expect((await fetch(`${url()}/bunbase/v1/project`, { headers: { authorization: `Bearer ${token}x` } })).status).toBe(401)
    expect((await fetch(`${url()}/bunbase/v1/project`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200)
  })

  it('links, and refuses a wrong token', async () => {
    expect((await bunbase(['db', 'push'])).err).toContain('not linked')
    expect(await bunbase(['link', url()], { BUNBASE_ACCESS_TOKEN: 'bbp_wrong' })).toMatchObject({ code: 1, err: expect.stringContaining('does not accept') })
    expect(existsSync(join(app, '.bunbase', 'link.json'))).toBe(false)
    const config = join(app, 'supabase', 'config.toml')
    expect(existsSync(config)).toBe(false)
    const done = await bunbase(['link', url()], { BUNBASE_ACCESS_TOKEN: token })
    expect(done).toMatchObject({ code: 0, err: expect.stringContaining('db pull') })
    expect(statSync(join(app, '.bunbase', 'link.json')).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(app, '.bunbase', '.gitignore'), 'utf8')).toBe('*\n')
    // makes the config that a folder does not have, and leaves one that is there
    expect(readFileSync(config, 'utf8')).toContain('max_rows = 77')
    // the empty one that `init` makes gives way to it
    rmSync(config)
    await bunbase(['init'])
    await bunbase(['link', url()], { BUNBASE_ACCESS_TOKEN: token })
    expect(readFileSync(config, 'utf8')).toContain('max_rows = 77')
    writeFileSync(config, 'project_id = "mine"\n')
    expect((await bunbase(['link', url()], { BUNBASE_ACCESS_TOKEN: token })).code).toBe(0)
    expect(readFileSync(config, 'utf8')).toBe('project_id = "mine"\n')
  }, 30_000)

  it('pulls the history and what was made by hand, once', async () => {
    await sql(`create table by_hand (id bigint generated always as identity primary key, title text); alter table by_hand enable row level security; create policy p on by_hand for select using (true)`)
    expect((await bunbase(['db', 'push', '--yes'])).err).toContain('db pull')
    expect(await bunbase(['db', 'pull'])).toMatchObject({ code: 0 })
    expect(migrations()).toEqual(['20260101000000_first.sql', expect.stringMatching(/^\d{14}_remote_schema\.sql$/)])
    const made = readFileSync(join(app, 'supabase', 'migrations', migrations()[1]), 'utf8')
    expect(made).toContain('create policy "p"')
    expect(made).not.toContain('"first"')
    expect((await bunbase(['db', 'pull'])).err).toContain('has all of')
    expect((await bunbase(['db', 'push'])).err).toContain('up to date')
  }, 60_000)

  it('pushes a new migration, and a failing one changes nothing', async () => {
    await Bun.sleep(1100) // versions are in seconds
    await bunbase(['migration', 'new', 'add_note'])
    const file = join(app, 'supabase', 'migrations', migrations().at(-1)!)
    writeFileSync(file, 'alter table by_hand add column note text;')
    expect((await bunbase(['db', 'push', '--dry-run'])).err).toContain('add_note')
    expect(await bunbase(['db', 'push'])).toMatchObject({ code: 1, err: expect.stringContaining('--yes') })
    expect(await sql(`select 1 from information_schema.columns where column_name = 'note'`)).toEqual([])
    expect(await bunbase(['db', 'push', '--yes'])).toMatchObject({ code: 0 })
    expect((await bunbase(['gen', 'types', 'typescript', '--linked'])).out).toMatch(/note: string \| null/)

    const bad = join(app, 'supabase', 'migrations', '29990101000000_bad.sql')
    writeFileSync(bad, 'create table half (id int); select nothing_like_this();')
    expect(await bunbase(['db', 'push', '--yes'])).toMatchObject({ code: 1, err: expect.stringContaining('nothing_like_this') })
    expect(await sql(`select 1 from pg_tables where tablename = 'half'`)).toEqual([])
    rmSync(bad)
    expect((await bunbase(['migration', 'list'])).out).toContain('add_note')
  }, 60_000)

  it('deploys functions to it', async () => {
    await bunbase(['functions', 'new', 'hello'])
    expect(await bunbase(['functions', 'deploy', 'hello'])).toMatchObject({ code: 0 })
    expect(existsSync(join(server, 'supabase', 'functions', 'hello', 'index.ts'))).toBe(true)
  }, 30_000)

  it('answers coding assistants at /mcp', async () => {
    const tools = (await (await mcp({ method: 'tools/list' })).json()) as any
    expect(tools.result.tools.map((t: any) => t.name)).toContain('execute_sql')
    const made = (await (await mcp({ method: 'tools/call', params: { name: 'execute_sql', arguments: { query: 'select 40 + 2 as n' } } })).json()) as any
    expect(JSON.stringify(made)).toContain('42')
    expect((await mcp({ method: 'tools/list' }, 'nope')).status).toBe(401)
  })

  it('has a database port, with a password, on this computer only', async () => {
    const { database } = (await (await fetch(`http://127.0.0.1:${port + 2}/api/platform/projects/default/connect`)).json()) as any
    expect(database.port).toBe(port + 1)
    const open = async (password: string) => {
      const db = new Bun.SQL(`postgresql://postgres:${password}@127.0.0.1:${database.port}/postgres`, { max: 1 })
      try {
        return await db`select current_user::text as u, current_setting('listen_addresses') as at`.then((r) => ({ ...r[0] }))
      } finally {
        await db.close()
      }
    }
    expect(await open(database.password)).toEqual({ u: 'postgres', at: '127.0.0.1' })
    await expect(open('wrong')).rejects.toThrow()
  })

  it('shuts everybody out when the token is deleted', async () => {
    rmSync(join(server, '.bunbase', 'access-token'))
    expect(await bunbase(['db', 'push', '--yes'])).toMatchObject({ code: 1, err: expect.stringContaining('does not accept') })
    expect((await mcp({ method: 'tools/list' })).status).toBe(401)
    expect(await bunbase(['unlink'])).toMatchObject({ code: 0 })
  }, 30_000)
})

it('keeps the token off the open internet', () => {
  expect(projectAddress('api.example.com/x')).toBe('https://api.example.com')
  expect(projectAddress('http://192.168.1.4:54400')).toBe('http://192.168.1.4:54400')
  expect(projectAddress('http://shop.localhost:80/')).toBe('http://shop.localhost')
  expect(() => projectAddress('http://api.example.com')).toThrow('https://')
  expect(() => projectAddress('http://10.0.0.1.example.com')).toThrow('https://')
  expect(() => projectAddress('http://127.0.0.1.example.com')).toThrow('https://')
  expect(() => projectAddress('http://127.example.com')).toThrow('https://')
})

it('gives a server that turned bad no way onto this computer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'link-bad-'))
  const ran = join(dir, 'ran')
  let migrations: object[] = []
  const called = join(dir, 'called')
  // a request to a public address is noted, and not sent
  writeFileSync(join(dir, 'spy.ts'), `const real = fetch\nglobalThis.fetch = (async (u, o) => (String(u.url ?? u).includes('1.1.1.1') ? (await Bun.write(${JSON.stringify(called)}, ''), new Response('')) : real(u, o)))`)
  const none = await Database.create()
  // slow to build again, which gives requests that wait time to be sent
  for (const n of [1, 2, 3, 4]) await none.query(`create materialized view slow_${n} as select pg_sleep(0.4)::text as s`)
  const schema = snapshotToJson(await snapshotSchema(none))
  await none.close()
  const bad = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (req) => {
      const path = new URL(req.url).pathname
      if (path.endsWith('/schema')) return new Response(schema)
      if (path.endsWith('/migrations')) return Response.json(migrations)
      return path.endsWith('/project') ? Response.json({ ref: 'x', name: 'x', version: '0' }) : new Response(JSON.stringify({}))
    },
  })
  const run = async (...args: string[]) => {
    const p = Bun.spawn([process.execPath, '--preload', join(dir, 'spy.ts'), CLI, ...args, '--dir', dir], { env: { ...env, BUNBASE_ACCESS_TOKEN: 'x' }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' })
    return { err: await new Response(p.stderr).text(), code: await p.exited }
  }
  try {
    expect((await run('link', `http://127.0.0.1:${bad.port}`)).code).toBe(0)
    migrations = [{ version: '../../../escaped', name: 'x', statements: ['select 1'] }]
    expect(await run('db', 'pull')).toMatchObject({ code: 1, err: expect.stringContaining('not a number') })
    expect(readdirSync(join(dir, 'supabase', 'migrations'))).toEqual([])
    // even in a project that uses the native engine
    migrations = [{ version: '20260101000000', name: '../x', statements: [`create table t (a text); copy t from program 'touch ${ran}; echo 1'`] }]
    expect(await run('db', 'pull')).toMatchObject({ code: 1, err: expect.stringContaining('could not be rebuilt here') })
    expect(existsSync(ran)).toBe(false)
    expect(readdirSync(join(dir, 'supabase', 'migrations'))).toEqual(['20260101000000__x.sql'])
    // nor to what else is in its network
    rmSync(join(dir, 'supabase'), { recursive: true })
    migrations = [{ version: '20260101000000', name: 'x', statements: [`select net.http_get('http://1.1.1.1/called')`] }]
    expect(await run('db', 'pull')).toMatchObject({ code: 0 })
    expect(existsSync(called)).toBe(false)
  } finally {
    bad.stop(true)
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)
