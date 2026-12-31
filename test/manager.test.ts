import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from '../src/cli/options.js'
import { enterPage, newPage, projectPage, projectsPage, restartPage, serverPage, type ProjectView } from '../src/manager/pages.js'
import { hostName, Projects } from '../src/manager/projects.js'
import { caddyConfig, nginxConfig, nginxHelper, Proxy, type ProxyStatus } from '../src/manager/proxy.js'
import { cliToken, managerProof, startManager, type RunningManager } from '../src/manager/server.js'
import { stateDir } from '../src/node/places.js'
import { InboxMailer } from '../src/auth/inbox.js'
import { openStudio } from '../src/studio/release.js'
import { THEME } from '../src/studio/theme.js'
import { STYLESHEET } from '../src/studio/ui.js'

const CLI = join(process.cwd(), 'src', 'cli.ts')
const engine = process.env.BUNBASE_TEST_ENGINE === 'native' ? 'native' : 'wasm'

it('is what bunbase does alone, and options about a project still mean that project', () => {
  expect(parseArgs([]).command).toBe('manager')
  expect(parseArgs(['--port', '4000', '--host=0.0.0.0'])).toMatchObject({ command: 'manager', port: 4000, portIsDefault: false })
  expect(parseArgs(['--engine', 'native']).command).toBe('start')
  expect(parseArgs(['start']).command).toBe('start')
})

it('offers the engines of this computer on the New project page, and refuses one it cannot run', () => {
  const page = newPage(undefined, '', undefined, ['native', 'wasm'])
  expect(page).toContain('<select id="engine" name="engine"')
  expect(page).toContain('Native PostgreSQL (recommended)')
  expect(page).toContain('WebAssembly (PGlite)')
  expect(newPage(undefined, '', undefined, ['wasm'])).not.toContain('Native PostgreSQL')
  const home = mkdtempSync(join(tmpdir(), 'bunbase-engines-'))
  try {
    expect(() => new Projects(home).create('x', 'pgmem')).toThrow('cannot run on this computer')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it('takes only names that are safe in a proxy setup', () => {
  expect(hostName(' https://API.example.com/ ')).toBe('api.example.com')
  for (const bad of ['', 'example', '1.2.3.4', 'a.com:80', 'a.com/x', 'a.com; }', '-a.com', '*.a.com', 'a..com', 'a.com\nb.com']) expect(() => hostName(bad), bad).toThrow('is not a domain name')
})

describe('Caddy', () => {
  const theirs = { apps: { http: { servers: { srv0: { listen: [':443'], routes: [{ match: [{ host: ['mine.com'] }], terminal: true }] } } }, tls: { x: 1 } } }
  const hosts = (server: any) => server.routes.map((r: any) => r.match[0].host[0])

  it('keeps what was there, puts ours first, and takes them out again', () => {
    const { config, taken } = caddyConfig(theirs, [{ host: 'shop.com', port: 1 }, { host: 'mine.com', port: 2 }, { host: 'a.localhost', port: 3 }])
    expect(taken).toEqual(['mine.com'])
    expect(hosts(config.apps.http.servers.srv0)).toEqual(['shop.com', 'mine.com'])
    expect(config.apps.http.servers.bunbase_http).toMatchObject({ listen: [':80'], automatic_https: { skip: ['a.localhost'] } })
    // only from this computer: anybody can send that name as the Host
    expect(config.apps.http.servers.bunbase_http.routes[0].match[0].remote_ip).toEqual({ ranges: ['127.0.0.0/8', '::1/128'] })
    expect(config.apps.tls).toEqual({ x: 1 })
    expect(caddyConfig(config, [{ host: 'shop.com', port: 1 }, { host: 'mine.com', port: 2 }, { host: 'a.localhost', port: 3 }]).config).toEqual(config)
    expect(caddyConfig(config, []).config).toEqual(theirs)
  })

  it('gives names of this computer HTTPS too when asked, for this computer only', () => {
    const sites = [{ host: 'a.localhost', port: 3, localHttps: true }]
    const { servers } = caddyConfig(null, sites).config.apps.http
    expect([hosts(servers.bunbase), hosts(servers.bunbase_http)]).toEqual([['a.localhost'], ['a.localhost']])
    expect(servers.bunbase.routes[0].match[0].remote_ip).toEqual({ ranges: ['127.0.0.0/8', '::1/128'] })
    expect(servers.bunbase.routes[0]['@id']).not.toBe(servers.bunbase_http.routes[0]['@id'])
    expect(caddyConfig(caddyConfig(null, sites).config, [{ host: 'a.localhost', port: 3 }]).config.apps.http.servers.bunbase).toBeUndefined()
  })

  it('starts from an empty setup', () => {
    expect(hosts(caddyConfig(null, [{ host: 'shop.com', port: 1 }]).config.apps.http.servers.bunbase)).toEqual(['shop.com'])
  })
})

it("has no colors of its own: they are Studio's variables, with the brand's set in one place", () => {
  const { css, body } = /<style>(?<css>.*?)<\/style>(?<body>.*)/s.exec(projectsPage([], '[]', 'assets/index-x.css'))!.groups!
  expect(css.match(/#[0-9a-f]{3,8}\b|\brgb|\boklch\(|hsl\((?!var)/gi)).toBeNull()
  expect(body.replace(/<svg.*?<\/svg>/gs, '')).not.toMatch(/#[0-9a-f]{6}/i)
  expect(THEME).toContain('--primary-solid')
})

// (needs Studio's pack, which a checkout downloads once)
it("is made of Studio's own classes, so that it looks like Studio", { timeout: 180_000 }, async () => {
  const pack = await openStudio()
  const css = (await new Response((await pack.read(pack.find(STYLESHEET)!, false)).body as BodyInit).text()).replaceAll('\\', '')
  const states = ['running', 'starting', 'stopping', 'paused', 'failed'] as const
  const projects = states.map((state): ProjectView => ({ ref: state, name: 'A', port: 1, createdAt: '', paused: false, state, error: 'x', url: 'http://x', hosts: [{ host: 'a.localhost', url: 'http://a.localhost' }] }))
  const proxy = (o: Partial<ProxyStatus>): ProxyStatus => ({ kind: null, canStart: false, automatic: false, taken: [], ...o })
  const on = proxy({ kind: 'caddy', automatic: true })
  const inbox = new InboxMailer()
  const mail = async () => (await inbox.serve(new Request('http://localhost/inbox'), new URL('http://localhost/inbox'))).text()
  const pages = [await mail(), projectsPage(projects, '[]'), projectsPage([], '[]'), newPage(undefined, '', 'wrong'), enterPage(true, undefined, '/', '', 'wrong'), enterPage(false), restartPage(), ...projects.map((p) => projectPage(p, on, '[]'))]
  for (const p of [on, proxy({ canStart: true }), proxy({ setup: 'x' }), proxy({ error: 'x' }), proxy({})]) {
    pages.push(serverPage({ baseDomain: 'localhost', managerDomain: 'a.b', localHttps: true }, 'https://bunbase.localhost', p, undefined, { ok: true, text: 'x' }, { version: '1', installed: '2' }))
  }
  await inbox.send({ to: 'a@b.c', subject: '<b>', text: 'http://x.test/"onclick="x 123456' })
  pages.push(await mail())
  expect(pages.at(-1)).not.toMatch(/<b>|"onclick="x/)
  const used = new Set(pages.flatMap((p) => [...p.matchAll(/class="([^"]*)"/g)].flatMap((m) => m[1].split(/\s+/))).filter(Boolean))
  // ours, for places only
  expect([...used].filter((c) => !css.includes(`.${c}`)).sort()).toEqual(['cover', 'rail'])
})

it('writes HTTPS for nginx only where there is a certificate', () => {
  const text = nginxConfig([{ host: 'a.com', port: 1 }, { host: 'b.com', port: 2 }], ['a.com'])
  expect(text.match(/listen 443 ssl/g)).toHaveLength(1)
  expect(text).toContain('/etc/letsencrypt/live/a.com/fullchain.pem')
  expect(text).toContain('server 127.0.0.1:2;')
})

it("changes root's nginx only to a setup it writes itself, and puts back one that nginx refuses", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tb-helper-')))
  const file = join(dir, 'bunbase.conf')
  const nginx = join(dir, 'nginx')
  const helper = join(dir, 'helper')
  writeFileSync(nginx, `#!/bin/sh\n! grep -q refused.com '${file}'\n`)
  chmodSync(nginx, 0o755)
  const main = join(dir, 'nginx.conf')
  writeFileSync(main, 'load_module modules/ngx_stream_module.so;\nhttp { include sites/*; include *.conf; }')
  mkdirSync(join(dir, 'sites'))
  // here this user takes root's place, and the folder that of /
  const real = nginxHelper({ program: nginx, main, prefix: dir }, file)
  writeFileSync(helper, real.replace('OWNER=0', `OWNER=${process.getuid!()}`).replace('TOP=/', `TOP='${dir}'`).replace(/SELF='.*'/, `SELF='${helper}'`))
  // sh of Debian and Ubuntu, which knows less than others
  const sh = Bun.which('dash') ?? 'sh'
  const send = (lines: string) => Bun.spawnSync([sh, helper], { stdin: Buffer.from(lines), stderr: 'pipe' }).exitCode
  expect(send('a.com 2001 plain\nb.com 2002 secure\nc.localhost 2001 local\n')).toBe(0)
  const good = readFileSync(file, 'utf8')
  expect(good).toBe(nginxConfig([{ host: 'a.com', port: 2001 }, { host: 'b.com', port: 2002 }, { host: 'c.localhost', port: 2001 }], ['b.com']))
  expect(good.match(/deny all/g)).toHaveLength(1)
  for (const bad of ['a.com;} 2001 plain', 'a.com 80 plain', 'a.com 2001 other', 'a.com 2001 plain x', '../x 2001 plain', 'A.com 2001 plain', 'a/e;id 2001 plain', ' ', 'a.com 2001;1 plain']) expect(send(`${bad}\n`), bad).toBe(2)
  expect(send('refused.com 2001 plain\n')).toBe(1)
  expect(readFileSync(file, 'utf8')).toBe(good)

  // never when others can change what root would run or read
  const check = () => Bun.spawnSync([sh, helper, 'check'], { stderr: 'pipe' })
  expect(check().exitCode).toBe(0)
  const loose = (path: string) => {
    chmodSync(path, 0o777)
    const { exitCode, stderr } = check()
    expect(exitCode, path).toBe(3)
    expect(stderr.toString()).toContain('can be changed by others')
    chmodSync(path, 0o755)
  }
  mkdirSync(join(dir, 'modules'))
  mkdirSync(join(dir, 'elsewhere'))
  for (const f of ['modules/ngx_stream_module.so', 'elsewhere/site', 'elsewhere/part']) writeFileSync(join(dir, f), '')
  writeFileSync(join(dir, 'elsewhere/site'), `server { # see below\n  include # here\n '${dir}/elsewhere/part';\n}`)
  symlinkSync('../elsewhere/site', join(dir, 'sites/site'))
  for (const p of [nginx, helper, main, dir, 'sites', 'modules', 'modules/ngx_stream_module.so', 'elsewhere', 'elsewhere/site', 'elsewhere/part']) loose(p.startsWith('/') ? p : join(dir, p))
  expect(check().exitCode).toBe(0)
  const plain = readFileSync(main, 'utf8')
  for (const odd of [`include "${dir}/a b/x";`, "include 'x;y';", 'include a\\ b;', "include /x/o'b/y;", 'load_module modules/ngx_http_lua_module.so;', 'load_module modules/ngx_http_js_module.so;', 'js_import x.js;', 'content_by_lua_file x;', 'http{perl_require x.pm;}', '"init_by_lua_file" x.lua;', "lua_package_path '/x/?.lua;;';"]) {
    writeFileSync(main, `${plain}\n${odd}`)
    expect(check().stderr.toString(), odd).toContain('cannot be checked')
  }
  writeFileSync(main, plain)
  chmodSync(main, 0o777)
  expect(send('a.com 2001 plain\n')).toBe(3)
  expect(readFileSync(file, 'utf8')).toBe(good)
  // as it is really installed: this folder is not root's
  expect(Bun.spawnSync(['sh', '-c', real, 'sh', 'check'], { stderr: 'pipe' }).exitCode).toBe(process.getuid!() === 0 ? 0 : 3)
  rmSync(dir, { recursive: true, force: true })
})

describe('manager', () => {
  const home = mkdtempSync(join(tmpdir(), 'tb-manager-'))
  let projects: Projects
  let manager: RunningManager
  let cookie = ''
  const call = (path: string, form?: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(manager.url + path, { method: form ? 'POST' : 'GET', redirect: 'manual', headers: { cookie, ...headers }, body: form && new URLSearchParams(form) })
  const until = async (state: string, ref = 'my-shop') => {
    for (let i = 0; projects.state(ref).state !== state; i++) {
      if (i > 600) throw new Error(`still ${JSON.stringify(projects.state(ref))}`)
      await Bun.sleep(100)
    }
  }
  const sql = (ref: string, query: string) =>
    fetch(`${manager.url}/api/platform/pg-meta/${ref}/query`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ query }) }).then((r) => r.json())

  beforeAll(() => {
    projects = new Projects(home, () => {}, [process.execPath, CLI], engine)
    const proxy = new Proxy({ home, caddyAdmin: 'http://127.0.0.1:1' })
    manager = startManager({ port: 0, projects, proxy, pages: () => Promise.reject(new Error('not in this test')) })
  })
  afterAll(async () => {
    await manager.close()
    rmSync(home, { recursive: true, force: true })
  })

  it('asks for a password first, from this computer or with the printed link', async () => {
    expect((await call('/')).headers.get('location')).toBe('/setup')
    const token = new URL(manager.setupUrl).searchParams.get('token')!
    expect((await call(`/setup?token=${token}`)).status).toBe(200)
    // an address of this computer may be a proxy's, for anybody
    expect((await call('/setup')).status).toBe(403)
    expect((await call('/setup', { password: 'long enough', again: 'long enough' })).status).toBe(403)
    expect((await call('/setup', { password: 'short', again: 'short', token })).status).toBe(400)
    const res = await call('/setup', { password: 'long enough', again: 'long enough', token })
    cookie = res.headers.get('set-cookie')!.split(';')[0]
    expect(res.headers.get('set-cookie')).toContain('HttpOnly; SameSite=Lax')
    expect((await call('/')).status).toBe(200)
    expect(readFileSync(join(home, 'manager.json'), 'utf8')).not.toContain('long enough')
    expect(statSync(join(home, 'manager.json')).mode & 0o777).toBe(0o600)
  })

  it('lets nobody in without it', async () => {
    const mine = cookie
    for (const wrong of ['', 'bunbase_session=99999999999999.00', mine.replace(/=(\d)/, '=9$1')]) {
      cookie = wrong
      expect((await call('/server')).headers.get('location')).toBe('/login?next=%2Fserver')
      expect((await call('/api/platform/projects')).status).toBe(401)
      expect((await call('/new', { name: 'x' })).headers.get('location')).toBe('/login')
    }
    // the login page's own look is there before the login, and nothing else of Studio
    cookie = ''
    for (const file of ['/assets/17/index-x.css', '/assets/x.woff2']) expect((await call(file)).headers.has('location')).toBe(false)
    expect((await call('/assets/17/index-x.js')).headers.get('location')).toStartWith('/login')
    expect((await call('/setup', { password: 'another one', again: 'another one' })).headers.get('location')).toBe('/login')
    expect((await call('/login', { password: 'long enough', next: '//evil.test' })).headers.get('location')).toBe('/')
    const from = { 'x-forwarded-for': '1.1.1.1' }
    const tries = await Promise.all(Array.from({ length: 12 }, () => call('/login', { password: 'wrong' }, from).then((r) => r.status)))
    expect(tries.filter((s) => s === 429)).toHaveLength(2)
    expect((await call('/login', { password: 'long enough' }, from)).status).toBe(429)
    cookie = mine
    expect((await call('/new', { name: 'x' }, { origin: 'https://evil.test' })).status).toBe(403)
    expect(projects.list()).toHaveLength(0)
  })

  it('takes no password on a public name without HTTPS', async () => {
    projects.settings.managerDomain = 'bunbase.example.com'
    const at = (proto: string) => call('/login', { password: 'long enough' }, { host: 'bunbase.example.com', 'x-forwarded-proto': proto, 'x-forwarded-for': '2.2.2.2' })
    expect((await at('http')).status).toBe(403)
    expect((await at('https')).headers.get('set-cookie')).toContain('; Secure')
    projects.settings.managerDomain = undefined
    // a name that nginx does not know may end up here too
    expect((await call('/login', undefined, { host: 'other.example.com', 'x-forwarded-proto': 'http' })).status).toBe(403)
  })

  it('keeps a login on a .localhost name when HTTPS there is turned on or off', async () => {
    const at = (proto: string) => call('/login', { password: 'long enough' }, { host: 'bunbase.localhost', 'x-forwarded-proto': proto, 'x-forwarded-for': '127.0.0.1' })
    for (const proto of ['http', 'https']) expect((await at(proto)).headers.get('set-cookie')).not.toContain('Secure')
    await call('/server/https', { on: '1' })
    expect(projects.settings.localHttps).toBe(true)
    await call('/server/https', { on: '' })
    expect(projects.settings.localHttps).toBeUndefined()
    expect(() => projects.refuseTaken('bunbase.localhost')).toThrow('address of this manager')
  })

  it('runs projects that know nothing of each other', { timeout: 120_000 }, async () => {
    await call('/new', { name: 'My Shop!' })
    await call('/new', { name: 'My shop', engine: engine })
    expect(projects.get('my-shop-2')!.engine).toBe(engine)
    expect(projects.list().map((p) => p.ref).sort()).toEqual(['my-shop', 'my-shop-2'])
    await Promise.all([until('running'), until('running', 'my-shop-2')])
    await sql('my-shop', 'create table t(id int); insert into t values (7)')
    expect(await sql('my-shop', 'select * from t')).toEqual([{ id: 7 }])
    expect(await sql('my-shop-2', 'select * from t')).toMatchObject({ code: '42P01' })
    expect(await projects.serviceKey('my-shop')).not.toBe(await projects.serviceKey('my-shop-2'))
    // a project's own Studio API is not open to whoever reaches its port
    expect((await fetch(`http://127.0.0.1:${projects.get('my-shop')!.port + 2}/api/platform/projects`)).status).toBe(401)
  })

  it('starts a project again after it was killed, and after a pause', { timeout: 120_000 }, async () => {
    const lock = join(projects.dir('my-shop'), '.bunbase', 'server.json')
    process.kill(JSON.parse(readFileSync(lock, 'utf8')).pid, 'SIGKILL')
    await until('failed')
    await until('running')
    const buttons = async () => [...(await (await call('/')).text()).matchAll(/action="\/projects\/my-shop\/(\w+)"/g)].map((m) => m[1])
    expect(await buttons()).toEqual(['restart', 'pause'])
    await call('/projects/my-shop/pause', {})
    expect(projects.state('my-shop').state).toBe('paused')
    expect(await buttons()).toEqual(['resume'])
    expect((await fetch(`${manager.url}/api/platform/projects/my-shop`, { headers: { cookie } })).status).toBe(503)
    await call('/projects/my-shop/resume', {})
    await until('running')
    expect(await sql('my-shop', 'select * from t')).toEqual([{ id: 7 }])
  })

  it('gives a project its domain, and closes the test inbox there', { timeout: 60_000 }, async () => {
    // (a restart may move it to another port)
    const inbox = () => fetch(`http://127.0.0.1:${projects.get('my-shop')!.port}/inbox`).then((r) => r.status)
    expect(await inbox()).toBe(200)
    await call('/projects/my-shop/save', { name: 'Shop', domain: 'api.shop.invalid' })
    await until('running')
    expect(projects.apiUrl(projects.get('my-shop')!)).toBe('https://api.shop.invalid')
    expect(await inbox()).not.toBe(200)
    await call('/projects/my-shop-2/save', { name: 'Other', domain: 'api.shop.invalid' })
    expect(await (await call('/')).text()).toContain('already belongs to the project Shop')
  })

  it("has a running project's settings in Studio, whose page can change them", { timeout: 60_000 }, async () => {
    const at = '/api/platform/projects/my-shop'
    const ask = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
      fetch(manager.url + at + path, { method, headers: { cookie, 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) })
    expect((await call('/projects/my-shop')).headers.get('location')).toBe('/project/my-shop/settings/general')
    expect((await call('/project/my-shop/settings/general')).headers.has('location')).toBe(false)

    expect((await ask('PATCH', '', { name: '' })).status).toBe(400)
    expect(await (await ask('PATCH', '', { name: 'Corner Shop' })).json()).toMatchObject({ ref: 'my-shop', name: 'Corner Shop' })
    expect((await (await ask('GET', '')).json()).name).toBe('Corner Shop')
    expect(projects.get('my-shop')!.domain).toBe('api.shop.invalid')

    expect(await (await ask('PATCH', '/addresses', { domain: 'not a name' })).json()).toHaveProperty('message')
    expect(await (await ask('PATCH', '/addresses', { domain: '', siteUrl: 'https://shop.invalid/' })).json()).toMatchObject({ domain: '', siteUrl: 'https://shop.invalid', notice: { ok: true } })
    expect((await ask('POST', '/addresses/check', { host: 'elsewhere.invalid' })).status).toBe(400)

    expect((await ask('POST', '/restart', {})).status).toBe(201)
    expect(projects.state('my-shop').state).toBe('running')
    for (const [method, path] of [['DELETE', ''], ['POST', '/pause'], ['PATCH', '/addresses']]) {
      expect((await ask(method, path, {}, { cookie: '' })).status).toBe(401)
      expect((await ask(method, path, {}, { origin: 'https://evil.invalid' })).status).toBe(403)
    }
    expect((await ask('POST', '/pause')).status).toBe(201)
    expect((await call('/project/my-shop/settings/general')).headers.get('location')).toBe('/projects/my-shop')
    expect(await (await call('/projects/my-shop')).text()).toContain('Paused')
    await call('/projects/my-shop/resume', {})
    await until('running')
  })

  it("runs a folder's project with its data here, and takes over what an earlier version kept in the folder", { timeout: 120_000 }, async () => {
    const cli = (what: string, body: unknown, token = cliToken(projects.settings.secret)) =>
      fetch(`${manager.url}/cli/${what}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) })
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'tb-code-')))
    mkdirSync(join(folder, 'supabase', 'migrations'), { recursive: true })
    writeFileSync(join(folder, 'supabase', 'migrations', '20260101000000_a.sql'), 'create table a(id int); insert into a values (1);')
    writeFileSync(join(folder, 'supabase', 'config.toml'), '[auth]\nsite_url = "env(WHERE)"\n')
    const old = join(folder, '.bunbase')
    mkdirSync(join(old, 'storage'), { recursive: true })
    writeFileSync(join(old, 'storage', 'kept'), 'x')
    writeFileSync(join(old, 'link.json'), '{}')
    writeFileSync(join(old, 'env.json'), '{"NODE_OPTIONS":"--no-such-option"}')

    expect((await cli('adopt', { folder }, 'wrong')).status).toBe(403)
    const nonce = 'a'.repeat(64)
    expect(await (await fetch(`${manager.url}/cli/proof?nonce=${nonce}`)).json()).toEqual({ proof: managerProof(projects.settings.secret, manager.port, nonce) })
    // a server that still runs there keeps its data
    writeFileSync(join(old, 'server.json'), JSON.stringify({ pid: process.pid }))
    expect((await (await cli('adopt', { folder, id: 'Code' })).json()).message).toContain('runs already')
    expect(readFileSync(join(old, 'storage', 'kept'), 'utf8')).toBe('x')
    rmSync(join(old, 'server.json'))
    // one made in the browser is not taken without asking for it
    expect((await (await cli('adopt', { folder, id: 'my-shop' })).json()).message).toContain('--project-ref my-shop')

    const env = { WHERE: 'http://app.test' }
    expect(await (await cli('adopt', { folder, id: 'Code', start: true, env })).json()).toMatchObject({ ref: 'code', isNew: true, moved: true })
    await until('running', 'code')
    expect(await sql('code', 'select * from a')).toEqual([{ id: 1 }])
    expect(readFileSync(join(projects.dir('code'), '.bunbase', 'storage', 'kept'), 'utf8')).toBe('x')
    expect([existsSync(join(old, 'storage')), existsSync(join(old, 'link.json')), existsSync(join(old, 'pgdata')), existsSync(join(old, 'db'))]).toEqual([false, true, false, false])
    const home0 = process.env.BUNBASE_HOME
    process.env.BUNBASE_HOME = home
    expect(stateDir(folder)).toBe(join(projects.dir('code'), '.bunbase'))
    if (home0 === undefined) delete process.env.BUNBASE_HOME
    else process.env.BUNBASE_HOME = home0
    expect(await (await call('/')).text()).toContain(folder.split('/').at(-1)!)

    // what came with the folder sets no variables, and the well-known local keys are for this computer only
    expect(JSON.parse(readFileSync(join(projects.dir('code'), '.bunbase', 'env.json'), 'utf8'))).toEqual(env)
    await call('/projects/code/save', { name: 'Code', domain: 'code.example.invalid', siteUrl: '' })
    expect(projects.state('code')).toMatchObject({ state: 'failed', error: expect.stringContaining('public Supabase local-dev default') })
    await call('/projects/code/save', { name: 'Code', domain: '', siteUrl: '' })
    await until('running', 'code')

    // the same again changes nothing; a folder that was moved is the same project once that is said
    expect(await (await cli('adopt', { folder, id: 'Code', start: true, env })).json()).toMatchObject({ ref: 'code', isNew: false, was: 'running', changed: false })
    expect((await (await cli('stop', { ref: 'code' })).json()).state).toBe('paused')
    renameSync(folder, `${folder}-2`)
    expect((await (await cli('adopt', { folder: `${folder}-2`, id: 'Code', start: true, env })).json()).message).toContain('--project-ref code')
    expect(await (await cli('adopt', { folder: `${folder}-2`, ref: 'code', start: true, env })).json()).toMatchObject({ ref: 'code', isNew: false })
    await until('running', 'code')
    expect(await sql('code', 'select * from a')).toEqual([{ id: 1 }])

    // deleting it deletes the data, never the code
    await call('/projects/code/delete', { confirm: 'code' })
    expect(existsSync(projects.dir('code'))).toBe(false)
    expect(existsSync(join(`${folder}-2`, 'supabase', 'config.toml'))).toBe(true)
  })

  it('deletes only when the name is typed', { timeout: 60_000 }, async () => {
    await call('/projects/my-shop-2/delete', { confirm: 'my-shop' })
    expect(projects.get('my-shop-2')).toBeDefined()
    await call('/projects/my-shop-2/delete', { confirm: 'my-shop-2' })
    expect(projects.get('my-shop-2')).toBeUndefined()
    expect(existsSync(projects.dir('my-shop-2'))).toBe(false)
    expect(existsSync(projects.dir('my-shop'))).toBe(true)
  })
})

it('restarts itself from the browser: the same process, port and login', { timeout: 60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'tb-restart-'))
  const proc = Bun.spawn([process.execPath, CLI, '--port', '0'], { env: { ...process.env, CI: '1', BUNBASE_HOME: home }, stdout: 'pipe', stderr: 'inherit' })
  let out = ''
  void (async () => {
    for await (const part of proc.stdout) out += Buffer.from(part).toString()
  })()
  const starts = async (n: number) => {
    for (let i = 0; i < 200 && out.split('Open: ').length <= n; i++) await Bun.sleep(100)
    return out.split('Open: ')[n]?.split('\n')[0]
  }
  try {
    const setup = new URL((await starts(1))!)
    const post = (path: string, form: Record<string, string>, cookie = '') =>
      fetch(new URL(path, setup), { method: 'POST', body: new URLSearchParams(form), headers: { cookie, origin: setup.origin }, redirect: 'manual' })
    expect((await post('/server/restart', {})).headers.get('location')).not.toBe('/')
    const cookie = (await post('/setup', { token: setup.searchParams.get('token')!, password: 'long-enough', again: 'long-enough' })).headers.get('set-cookie')!.split(';')[0]
    expect(await (await fetch(new URL('/server', setup), { headers: { cookie } })).text()).toContain('Restart Bunbase')
    expect(await (await post('/server/restart', {}, cookie)).text()).toContain('Restarting Bunbase')
    expect(await starts(2)).toBe(setup.origin)
    expect((await fetch(new URL('/server', setup), { headers: { cookie }, redirect: 'manual' })).status).toBe(200)
    expect(proc.exitCode).toBeNull()
  } finally {
    proc.kill('SIGTERM')
    expect(await proc.exited).toBe(0)
    rmSync(home, { recursive: true, force: true })
  }
})
