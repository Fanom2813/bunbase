import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { EventLog, postgresLogReader } from '../src/studio/events.js'
import { translateLogQuery } from '../src/studio/logs-sql.js'
import { StudioPack, writePack } from '../src/studio/pack.js'
import { isAllowed, isCrossOrigin, startStudio, type RunningStudio } from '../src/studio/server.js'
import { testEngine } from './helpers.js'

const REF = '/api/platform/projects/default'
const KEY = 'the-key'

let backend: BunbaseBackend
let studio: RunningStudio
let dir: string

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(studio.url + path, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let data: any = text
  try {
    data = JSON.parse(text)
  } catch {}
  return { status: res.status, headers: res.headers, data }
}
const sql = (query: string) => call('POST', '/api/platform/pg-meta/default/query', { query })
const logs = async (query: string) => (await call('POST', `${REF}/analytics/endpoints/logs.all`, { sql: query })).data

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'studio-'))
  await Bun.write(join(dir, 'supabase/functions/hello/index.ts'), 'export default () => new Response("hi")')
  backend = await createBackend({
    engine: await testEngine(),
    log: () => {},
    functions: { hello: () => (console.log('from hello'), new Response('hi')) },
    migrations: [{ version: '1', name: 'init', sql: 'create table public.items (id int primary key, big bigint, at timestamptz, tags json[])' }],
  })
  const pages = new Map([
    ['_shell.html', Buffer.from('<title>shell</title>')],
    ['assets/a.js', Buffer.from('let a = 1;'.repeat(50))],
    ['editor/main.js', Buffer.from('let b = 2;'.repeat(50))],
  ])
  const pack = await writePack(pages, 5)
  studio = startStudio(backend, { port: 0, apiPort: 1234, dir, pages: () => StudioPack.open(new Blob([pack])) })
})
afterAll(async () => {
  await studio?.close()
  await backend?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('pages', () => {
  it('serves the app at every address, and files as they are', async () => {
    const page = await call('GET', '/project/default/editor')
    expect(page.data).toBe('<title>shell</title>')
    expect(page.headers.get('x-frame-options')).toBe('DENY')
    const asset = await call('GET', '/assets/a.js')
    expect(asset.data).toBe('let a = 1;'.repeat(50))
    expect(asset.headers.get('cache-control')).toContain('immutable')
    expect(asset.headers.get('content-type')).toContain('javascript')
    expect((await call('GET', '/assets/missing.js')).status).toBe(404)
  })
})

describe('who may use it', () => {
  const ask = (url: string, headers: Record<string, string>, from: string) =>
    isAllowed(new Request(url, { headers }), new URL(url), from, KEY)
  const basic = (password: string) => ({ authorization: `Basic ${btoa(`me:${password}`)}` })

  it('sends a file again only when it changed', async () => {
    const get = (headers: Record<string, string>) => fetch(`${studio.url}/editor/main.js`, { headers })
    const first = await get({})
    const tag = first.headers.get('etag')!
    expect(first.headers.get('cache-control')).toBe('no-cache') // asked for each time, so an update shows at once
    for (const known of [tag, `W/${tag}`, `"other", ${tag}`]) {
      const again = await get({ 'if-none-match': known })
      expect([again.status, await again.text(), again.headers.get('etag')]).toEqual([304, '', tag])
    }
    const changed = await get({ 'if-none-match': '"other"' })
    expect([changed.status, await changed.text()]).toEqual([200, 'let b = 2;'.repeat(50)])
    // the compressed and the plain file are not the same bytes
    expect((await get({ 'if-none-match': tag, 'accept-encoding': 'identity' })).status).toBe(200)
  })
  it('compresses answers for the network, not for this computer', async () => {
    const ask = (headers: Record<string, string>) =>
      fetch(`${studio.url}/api/platform/pg-meta/default/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ query: `select repeat('x', 5000) as x` }),
      })
    const away = { 'x-forwarded-for': '203.0.113.9', authorization: `Bearer ${backend.serviceRoleKey}` }
    const rows = [{ x: 'x'.repeat(5000) }]
    const here = await ask({})
    expect([here.headers.get('content-encoding'), await here.json()]).toEqual([null, rows])
    const sent = await ask(away)
    expect([sent.headers.get('content-encoding'), await sent.json()]).toEqual(['gzip', rows])
    const plain = await ask({ ...away, 'accept-encoding': 'identity' })
    expect([plain.headers.get('content-encoding'), await plain.json()]).toEqual([null, rows])
  })
  it('lets this computer in, and nobody else without the key', () => {
    expect(ask('http://localhost:54323/', {}, '127.0.0.1')).toBe(true)
    expect(ask('http://[::1]:54323/', {}, '::1')).toBe(true)
    expect(ask('http://10.0.0.5:54323/', {}, '10.0.0.9')).toBe(false)
    // a proxy on this computer, and a site whose name points here
    expect(ask('http://localhost:54323/', { 'x-forwarded-for': '8.8.8.8' }, '127.0.0.1')).toBe(false)
    expect(ask('http://evil.example:54323/', {}, '127.0.0.1')).toBe(false)
    expect(ask('http://127.evil.example/', {}, '127.0.0.1')).toBe(false)
  })
  it('asks everyone when the server is deployed', async () => {
    const local = new Request('http://127.0.0.1:1/')
    expect(isAllowed(local, new URL(local.url), '127.0.0.1', KEY, true)).toBe(false)
    const open = (o: object) => startStudio(backend, { port: 0, apiPort: 1, dir, ...o })
    for (const [options, status] of [[{ apiUrl: 'https://api.example.com' }, 401], [{ login: true }, 401], [{ apiUrl: 'http://localhost:1' }, 200]] as const) {
      const s = open(options)
      expect((await fetch(`${s.url}/api/platform/projects`)).status).toBe(status)
      await s.close()
    }
  })
  it('takes the service_role key as the password', () => {
    expect(ask('http://10.0.0.5/', basic(KEY), '10.0.0.9')).toBe(true)
    expect(ask('http://10.0.0.5/', { authorization: `Bearer ${KEY}` }, '10.0.0.9')).toBe(true)
    expect(ask('http://10.0.0.5/', basic('wrong'), '10.0.0.9')).toBe(false)
    expect(ask('http://10.0.0.5/', basic(''), '10.0.0.9')).toBe(false)
  })
  it('refuses changes asked for by another site', async () => {
    const get = (path: string, site: string) => isCrossOrigin(new Request(`http://localhost:1${path}`, { headers: { 'sec-fetch-site': site } }))
    expect([get('/api/x', 'cross-site'), get('/api/x', 'same-site'), get('/api/x', 'same-origin'), get('/project/default', 'cross-site')]).toEqual([true, true, false, false])
    const post = (headers: Record<string, string>) => isCrossOrigin(new Request('http://localhost:1/api', { method: 'POST', headers }))
    expect(post({ 'sec-fetch-site': 'cross-site' })).toBe(true)
    expect(post({ 'sec-fetch-site': 'same-site' })).toBe(true)
    expect(post({ 'sec-fetch-site': 'same-origin' })).toBe(false)
    expect(post({ origin: 'http://localhost:3000', host: 'localhost:1' })).toBe(true)
    expect(post({})).toBe(false)
    const res = await call('POST', '/api/platform/pg-meta/default/query', { query: 'select 1' }, { origin: 'https://evil.example' })
    expect(res.status).toBe(403)
  })
})

describe('SQL', () => {
  it('gives the last rows, with values as Studio expects them', async () => {
    const res = await sql(`insert into items values (1, 9007199254740993, '2026-01-02 03:04:05+00', array['{"a":1}'::json]);
      select * from items`)
    expect(res.status).toBe(200)
    expect(res.data).toHaveLength(1)
    expect(res.data[0]).toMatchObject({ id: 1, tags: [{ a: 1 }] })
    expect(String(res.data[0].at)).toMatch(/^2026-01-02 /)
  })
  it('reports errors the way psql does', async () => {
    const res = await sql('select nope from items')
    expect(res.status).toBe(400)
    expect(res.data.message).toContain('column "nope" does not exist')
    expect(res.data.formattedError).toContain('LINE 1: select nope from items')
  })
  it('runs the advisor', async () => {
    const res = await call('GET', `${REF}/run-lints`)
    expect(res.status).toBe(200)
    expect(res.data.some((l: any) => l.name === 'rls_disabled_in_public' && l.metadata.name === 'items')).toBe(true)
  })
  it('leaves out of the advisor what belongs to an extension', async () => {
    await backend.db.exec(`create table public.of_ext (id int); create function public.of_ext_fn() returns int language sql as 'select 1';
      create table public.own (id int); create function public.own_fn() returns int language sql as 'select 1';
      insert into pg_depend select 'pg_class'::regclass, 'public.of_ext'::regclass, 0, 'pg_extension'::regclass, oid, 0, 'e' from pg_extension where extname = 'plpgsql';
      insert into pg_depend select 'pg_proc'::regclass, 'public.of_ext_fn'::regproc, 0, 'pg_extension'::regclass, oid, 0, 'e' from pg_extension where extname = 'plpgsql'`)
    const lints = (await call('GET', `${REF}/run-lints`)).data
    const found = lints.filter((l: any) => /^(no_primary_key|function_search_path_mutable)$/.test(l.name)).map((l: any) => l.metadata.name)
    await backend.db.exec(`delete from pg_depend where deptype = 'e' and objid in ('public.of_ext'::regclass, 'public.of_ext_fn'::regproc);
      drop table public.of_ext, public.own; drop function public.of_ext_fn(), public.own_fn()`)
    expect(found).toEqual(expect.arrayContaining(['own', 'own_fn']))
    expect(found.filter((name: string) => name.startsWith('of_ext'))).toEqual([])
  })
  it('keeps every column, whatever its name', async () => {
    const res = await sql(`select 1 as "__proto__", 2 as a, null as b, 3 as a`)
    expect(JSON.stringify(res.data)).toBe('[{"__proto__":1,"a":3,"b":null}]')
  })
  it('counts queries for the Query Performance page', async () => {
    await backend.db.query('select 41 + $1::int as counted', [1])
    const res = await sql(`select calls from extensions.pg_stat_statements where query like '%as counted%' and query not like '%calls%'`)
    expect(res.data[0]?.calls).toBeGreaterThan(0)
  })
  it('applies a migration whole or not at all', async () => {
    const path = '/api/v1/projects/default/database/migrations'
    expect((await call('POST', path, { name: "it's", query: 'create table public.made (id int)' })).status).toBe(200)
    expect((await call('GET', path)).data.map((m: any) => m.name)).toContain("it's")
    expect((await call('POST', path, { name: 'bad', query: 'create table public.half (id int); select nope' })).status).toBe(400)
    expect((await sql(`select to_regclass('public.half') as t`)).data).toEqual([{ t: null }])
    // a failed script must not leave its transaction open
    expect((await sql('select 1 as one')).data).toEqual([{ one: 1 }])
  })
})

describe('project details', () => {
  it('points at the API from where the visitor is', async () => {
    const settings = (await call('GET', `${REF}/settings`)).data
    expect(settings.app_config.endpoint).toBe('127.0.0.1:1234')
    expect(settings.service_api_keys.map((k: any) => k.api_key)).toEqual([backend.anonKey, backend.serviceRoleKey])
    expect((await call('GET', '/api/v1/projects/default/types/typescript')).data.types).toContain('items')
    expect((await call('GET', '/api/nope')).status).toBe(404)
  })
  it('lists edge functions and their files', async () => {
    const list = (await call('GET', '/api/v1/projects/default/functions')).data
    expect(list.map((f: any) => f.slug)).toEqual(['hello'])
    const res = await fetch(`${studio.url}/api/v1/projects/default/functions/hello/body`)
    const files = (await res.formData()).getAll('file') as File[]
    expect(files.map((f) => f.name)).toEqual(['index.ts'])
    expect((await call('GET', '/api/v1/projects/default/functions/..%2f..')).status).toBe(404)
  })
  it('only tests functions of this project', async () => {
    const test = (url: string) => call('POST', '/api/edge-functions/test', { url, method: 'POST', body: '{}' })
    const auth = { url: 'http://127.0.0.1:1234/functions/v1/hello', method: 'POST', headers: { Authorization: `Bearer ${backend.anonKey}` }, body: '{}' }
    expect((await call('POST', '/api/edge-functions/test', auth)).data).toMatchObject({ status: 200, body: 'hi' })
    expect((await test('http://example.com/functions/v1/hello')).status).toBe(400)
    expect((await test('http://127.0.0.1:1234/admin/v1/sql')).status).toBe(400)
  })
})

describe('saved queries', () => {
  it('are files that can be renamed, moved and deleted', async () => {
    const saved = (await call('PUT', `${REF}/content`, { name: 'one', content: { sql: 'select 1' } })).data
    expect(readFileSync(join(dir, 'supabase/snippets/one.sql'), 'utf8')).toBe('select 1')
    const folder = (await call('POST', `${REF}/content/folders`, { name: 'reports' })).data
    const moved = (await call('PUT', `${REF}/content`, { id: saved.id, name: 'two', folder_id: folder.id })).data
    expect(readFileSync(join(dir, 'supabase/snippets/reports/two.sql'), 'utf8')).toBe('select 1')
    expect((await call('GET', `${REF}/content/folders/${folder.id}`)).data.data.contents[0].name).toBe('two')
    expect((await call('GET', `${REF}/content/count`)).data.private).toBe(1)
    expect((await call('GET', `${REF}/content/item/${moved.id}`)).data.content.sql).toBe('select 1')
    await call('DELETE', `${REF}/content?ids=${moved.id}`)
    expect((await call('GET', `${REF}/content/count`)).data.private).toBe(0)
  })
  it('stay in their folder', async () => {
    for (const name of ['../out', 'a/b', '..', '']) {
      expect((await call('PUT', `${REF}/content`, { name, content: { sql: '' } })).status).toBe(400)
      expect((await call('POST', `${REF}/content/folders`, { name })).status).toBe(400)
    }
  })
})

describe('users and files', () => {
  it('manages users', async () => {
    const users = '/api/platform/auth/default/users'
    const made = await call('POST', users, { email: 'a@b.co', password: 'secret12', email_confirm: true })
    expect(made.status).toBe(200)
    expect((await call('PATCH', `${users}/${made.data.id}`, { ban_duration: '24h' })).data.banned_until).toBeTruthy()
    expect((await call('DELETE', `${users}/${made.data.id}/factors`)).status).toBe(200)
    expect((await call('DELETE', `${users}/${made.data.id}`)).status).toBe(200)
    expect((await call('POST', users, { email: 'broken', password: 'x' })).data.error.message).toBeTruthy()
  })
  it('manages buckets and objects', async () => {
    const buckets = '/api/platform/storage/default/buckets'
    expect((await call('POST', buckets, { id: 'pics', public: true })).status).toBe(200)
    await backend.fetch(
      new Request('http://localhost/storage/v1/object/pics/a.txt', {
        method: 'POST',
        headers: { authorization: `Bearer ${backend.serviceRoleKey}`, 'content-type': 'text/plain' },
        body: 'hi',
      })
    )
    const objects = `${buckets}/pics/objects`
    expect((await call('POST', `${objects}/move`, { from: 'a.txt', to: 'b/c d.txt' })).status).toBe(200)
    expect((await call('POST', `${objects}/list`, { path: 'b' })).data[0].name).toBe('c d.txt')
    const signed = (await call('POST', `${objects}/sign`, { path: 'b/c d.txt' })).data.signedUrl
    expect(signed).toStartWith('http://127.0.0.1:1234/storage/v1/object/sign/pics/b/c%20d.txt?token=')
    expect(await (await backend.fetch(new Request(signed))).text()).toBe('hi')
    expect((await call('POST', `${objects}/sign`, { path: 'none' })).status).toBeGreaterThanOrEqual(400)
    expect((await call('DELETE', objects, { paths: ['b/c d.txt'] })).status).toBe(200)
    expect((await call('PATCH', `${buckets}/pics`, { public: false })).status).toBe(200)
    expect((await call('GET', `${buckets}/pics`)).data.public).toBe(false)
    expect((await call('DELETE', `${buckets}/pics`)).status).toBe(200)
  })
})

it('lets a browser do resumable uploads', async () => {
  const headers = 'authorization,tus-resumable,upload-length,upload-metadata,x-source,x-upsert'
  const res = await backend.fetch(
    new Request('http://localhost/storage/v1/upload/resumable', { method: 'OPTIONS', headers: { 'access-control-request-headers': headers } })
  )
  expect(res.headers.get('access-control-allow-headers')).toBe(headers)
  expect(res.headers.get('access-control-expose-headers')).toContain('upload-offset')
  expect(res.headers.get('access-control-expose-headers')).toContain('location')
})

describe('logs', () => {
  // requests are only noted once a log page has asked
  beforeAll(async () => void (await logs('select 1 from edge_logs limit 1')))

  it('shows requests, database errors and function output', async () => {
    await backend.fetch(new Request('http://localhost/functions/v1/hello?token=abc', { headers: { authorization: `Bearer ${backend.anonKey}` } }))
    const edge = await logs(`select edge_logs.timestamp, event_message, request.path, request.search, response.status_code
      from edge_logs cross join unnest(metadata) as m cross join unnest(m.request) as request
      cross join unnest(m.response) as response
      where path like '%functions/v1/hello%' and response.status_code < 300 order by timestamp desc limit 1`)
    expect(edge.error).toBeNull()
    expect(edge.result[0]).toMatchObject({ path: '/functions/v1/hello', search: '?token=***', status_code: 200 })
    expect(Math.abs(edge.result[0].timestamp / 1000 - Date.now())).toBeLessThan(60_000)

    const fn = await logs(`select event_message, metadata.level from function_logs cross join unnest(metadata) as metadata`)
    expect(fn.result).toContainEqual({ event_message: 'from hello', level: 'log' })

    await sql('select * from does_not_exist')
    await Bun.sleep(200) // postgres writes its log on its own time
    const pg = await logs(`select event_message, parsed.error_severity from postgres_logs
      cross join unnest(metadata) as m cross join unnest(m.parsed) as parsed where parsed.error_severity in ('ERROR')`)
    expect(pg.result.map((r: any) => r.event_message).join()).toContain('relation "does_not_exist" does not exist')
  })
  it('groups by the output column, as BigQuery does', async () => {
    const res = await logs(`select timestamp_trunc(t.timestamp, day) as timestamp, count(t.id) as count, from edge_logs t group by timestamp`)
    expect(res.error).toBeNull()
    expect(res.result.reduce((n: number, r: any) => n + r.count, 0)).toBeGreaterThan(0)
  })
  it('cannot be used to change anything', async () => {
    expect((await logs('delete from public.items')).error.message).toContain('Only SELECT')
    expect((await logs('select 1; drop table public.items')).error.message).toContain('Only one')
    expect((await logs(`select set_config('x.y', '1', false), nextval('bunbase.ddl_epoch')`)).error.message).toMatch(/read-only|permission denied/)
    // nor to read the database
    expect((await logs('select * from public.items')).error.message).toContain('permission denied')
    expect(translateLogQuery(`select "it's \\' $$" from edge_logs`).sql).toContain(`E'it''s '' $$'`)
  })
  it('reads the PostgreSQL log, in whatever pieces it arrives', () => {
    const events = new EventLog()
    const read = postgresLogReader(events)
    const text =
      '2026-01-01 10:00:00.000 UTC [42] ERROR:  bad thing\n\tsecond line\n2026-01-01 10:00:00.000 UTC [42] HINT:  try this\n' +
      '2026-01-01 10:00:00.000 UTC [42] STATEMENT:  select 1\n\tfrom x\n'
    for (const c of text) read(c)
    expect(events.postgres.all()).toMatchObject([{ severity: 'ERROR', message: 'bad thing\nsecond line', hint: 'try this', query: 'select 1\nfrom x' }])
  })
})

describe('MCP', () => {
  const rpc = (method: string, params?: object, query = '') => call('POST', `/api/mcp${query}`, { jsonrpc: '2.0', id: 1, method, params })
  const run = (query: string, options = '') => rpc('tools/call', { name: 'execute_sql', arguments: { query } }, options)

  it('answers a coding assistant', async () => {
    expect((await rpc('initialize', { protocolVersion: '2025-06-18' })).data.result.protocolVersion).toBe('2025-06-18')
    expect((await call('POST', '/api/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202)
    const names = (await rpc('tools/list')).data.result.tools.map((t: any) => t.name)
    expect(names).toContain('apply_migration')
    // the query must not get the administrator's rights back
    for (const query of [
      `do $$ begin execute 'reset role'; end $$`,
      `select set_config('role', 'none', true)`,
      `select set_config('session_authorization', 'postgres', true)`,
      `select query_to_xml('select pg_read_file(''PG_VERSION'')', true, false, '')`,
      `copy (select 1) to '/tmp/x'`,
      `select 1; reset role`,
    ]) {
      expect((await run(query, '?read_only=true')).data.result.isError).toBe(true)
    }
    expect(JSON.parse((await run('select current_user::text as u', '?read_only=true')).data.result.content[0].text)).toEqual([{ u: 'bunbase_reader' }])
    // nor a setting stay behind, nor may an app user call the function
    await run(`select set_config('search_path', 'nowhere', false)`, '?read_only=true')
    expect((await backend.db.query(`select current_setting('search_path') as p`)).rows[0].p).not.toBe('nowhere')
    for (const role of ['anon', 'authenticated']) {
      expect((await backend.db.query(`select has_function_privilege('${role}', 'bunbase.read_only(text)', 'execute') as ok`)).rows[0].ok).toBe(false)
    }
    expect(JSON.parse((await run('select 7 as n')).data.result.content[0].text)).toEqual([{ n: 7 }])
    const tables = (await rpc('tools/call', { name: 'list_tables', arguments: {} })).data.result.content[0].text
    expect(tables).toContain('"items"')
  })
  it('keeps to read-only when asked', async () => {
    const tools = (await rpc('tools/list', {}, '?read_only=true')).data.result.tools.map((t: any) => t.name)
    expect(tools).not.toContain('apply_migration')
    for (const query of ['create table public.x1 (id int)', 'commit; create table public.x1 (id int)', 'set transaction read write']) {
      await run(query, '?read_only=true')
    }
    expect((await run('delete from public.items', '?read_only=true')).data.result.isError).toBe(true)
    expect((await sql(`select to_regclass('public.x1') as t`)).data).toEqual([{ t: null }])
    expect(JSON.parse((await run('select 7 as n', '?read_only=true')).data.result.content[0].text)).toEqual([{ n: 7 }])
  })
})

it('leaves no transaction open after a script', async () => {
  const other = Promise.all(Array.from({ length: 10 }, () => backend.db.query('select 1 as one')))
  const script = sql('begin; create table public.lost (id int); select nope')
  const later = Promise.all(Array.from({ length: 10 }, async () => (await Bun.sleep(2), backend.db.query('select 1 as one'))))
  expect((await script).status).toBe(400)
  await Promise.all([other, later])
  await sql('begin; create table public.lost (id int)')
  expect((await sql(`select to_regclass('public.lost') as t`)).data).toEqual([{ t: null }])
})
