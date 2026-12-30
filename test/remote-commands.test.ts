import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeSupported } from '../src/default-engine.js'
import { inside } from '../src/cli/remote.js'
import { isFunctionFile } from '../src/node/remote-files.js'
import { findAvailablePort } from '../src/node/server.js'

/** Functions, secrets, SQL, files and keys of a linked project: the real program, with one folder that serves and another that is linked to it. */
const CLI = join(import.meta.dirname, '../src/cli.ts')
const [server, app] = ['server', 'app'].map((n) => mkdtempSync(join(tmpdir(), `remote-${n}-`)))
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
const ok = async (...args: string[]) => {
  const r = await bunbase(args)
  expect(r).toMatchObject({ code: 0 })
  return r.out + r.err
}

describe.skipIf(!nativeSupported(process))('the other commands for a linked project', () => {
  beforeAll(async () => {
    port = (await findAvailablePort(47910, '127.0.0.1', 200))!
    mkdirSync(join(server, 'supabase'))
    writeFileSync(join(server, 'supabase', 'config.toml'), '[api]\nmax_rows = 77\n')
    child = Bun.spawn([process.execPath, CLI, 'start', '--dir', server, '--port', String(port)], { env, stdout: 'ignore', stderr: 'ignore' })
    for (let i = 0; i < 300 && !(await fetch(`${url()}/auth/v1/health`).then((r) => r.ok, () => false)); i++) await Bun.sleep(100)
    token = ((await (await fetch(`http://127.0.0.1:${port + 2}/api/platform/projects/default/connect`)).json()) as any).token
    await bunbase(['link', url()], { BUNBASE_ACCESS_TOKEN: token })
  }, 60_000)
  afterAll(async () => {
    child.kill('SIGTERM')
    await child.exited
    for (const d of [server, app]) rmSync(d, { recursive: true, force: true })
  })

  it('sets secrets, which the next call of a function has and a start keeps', async () => {
    const at = join(app, 'supabase', 'functions', 'env')
    mkdirSync(at, { recursive: true })
    writeFileSync(join(at, 'index.ts'), 'export default { fetch: () => Response.json([process.env.ONE, process.env.TWO, process.env.SUPABASE_URL?.slice(0, 4)]) }')
    const call = async () => (await fetch(`${url()}/functions/v1/env`)).json()
    writeFileSync(join(app, 'supabase', 'config.toml'), '[functions.env]\nverify_jwt = false\n')
    await ok('functions', 'deploy', 'env')
    writeFileSync(join(server, 'supabase', 'functions', '.env'), '# mine\nTWO="two\nlines" # x\nKEEP=1\n')
    await ok('secrets', 'set', "ONE=a 'b' $c")
    expect(await call()).toEqual(["a 'b' $c", 'two\nlines', 'http'])
    await ok('secrets', 'set', 'TWO=2')
    expect(await call()).toEqual(["a 'b' $c", '2', 'http'])
    expect(readFileSync(join(server, 'supabase', 'functions', '.env'), 'utf8')).toBe(`# mine\nKEEP=1\nONE="a 'b' $c"\nTWO=2\n`)
    expect(await ok('secrets', 'list')).toMatch(/KEEP .*\n\s+ONE .*\n\s+TWO /)
    expect(await ok('secrets', 'list')).not.toContain("'b'")
    for (const name of ['SUPABASE_URL', 'LD_PRELOAD', 'BUN_OPTIONS']) expect(await bunbase(['secrets', 'set', `${name}=x`])).toMatchObject({ code: 1 })
    expect(await bunbase(['secrets', 'unset', 'ONE'])).toMatchObject({ code: 1, err: expect.stringContaining('--yes') })
    await ok('secrets', 'unset', 'ONE', '--yes')
    expect(await call()).toEqual([null, '2', 'http'])
    await ok('secrets', 'set', 'ONE=again') // a name that was unset is not hidden when it is set again
    expect(await call()).toEqual(['again', '2', 'http'])
  }, 60_000)

  it('lists, downloads and deletes functions', async () => {
    expect(await ok('functions', 'list')).toMatch(/env\s+false/)
    const file = join(app, 'supabase', 'functions', 'env', 'index.ts')
    rmSync(file)
    await ok('functions', 'download')
    expect(readFileSync(file, 'utf8')).toContain('process.env.ONE')
    expect(existsSync(join(app, 'supabase', 'functions', '.env'))).toBe(false)
    writeFileSync(file, 'changed')
    expect(await bunbase(['functions', 'download', 'env'])).toMatchObject({ code: 1 })
    expect(readFileSync(file, 'utf8')).toBe('changed')
    await ok('functions', 'delete', 'env', '--yes')
    expect(existsSync(join(server, 'supabase', 'functions', 'env'))).toBe(false)
    expect(await bunbase(['functions', 'delete', '..', '--yes'])).toMatchObject({ code: 1 })
  }, 60_000)

  it('runs SQL, dumps, inspects and corrects the history', async () => {
    await ok('db', 'query', `create table notes (id int primary key, body text); insert into notes values (1, 'hello')`)
    expect(JSON.parse((await bunbase(['db', 'query', 'select * from notes', '--json'])).out)).toEqual([{ id: 1, body: 'hello' }])
    expect(await bunbase(['db', 'query', 'select nothing'])).toMatchObject({ code: 1, err: expect.stringContaining('nothing') })
    const schema = await ok('db', 'dump')
    expect(schema).toContain('CREATE TABLE "public"."notes"')
    expect(schema).not.toContain('CREATE TABLE "auth"')
    expect(schema).toMatch(/^\\restrict /m)
    expect(await ok('db', 'dump', '--data-only', '-s', 'public')).toContain('hello')
    expect(await ok('db', 'dump', '--role-only')).toContain('service_role')
    const { INSPECT } = await import('../src/cli/inspect-sql.js')
    for (const name of Object.keys(INSPECT)) await ok('inspect', 'db', name)
    expect(await ok('inspect', 'db', 'table-sizes')).toContain('public.notes')

    mkdirSync(join(app, 'supabase', 'migrations'), { recursive: true })
    const m = join(app, 'supabase', 'migrations', '20260101000000_notes.sql')
    writeFileSync(m, 'create table notes (id int primary key, body text);')
    await ok('migration', 'repair', '--status', 'applied', '20260101000000', '--yes')
    expect(await ok('db', 'push')).toContain('up to date')
    rmSync(m)
    await ok('migration', 'fetch')
    expect(readFileSync(m, 'utf8')).toContain('create table notes')
    await ok('migration', 'repair', '--status', 'reverted', '20260101000000', '--yes')
    expect(await ok('db', 'push', '--dry-run')).toContain('20260101000000_notes')
  }, 90_000)

  it('makes buckets and moves files', async () => {
    writeFileSync(join(app, 'supabase', 'config.toml'), '[api]\nmax_rows = 5\n[storage.buckets.pics]\npublic = false\n')
    expect(await ok('seed', 'buckets', '--yes')).not.toContain('max_rows')
    mkdirSync(join(app, 'up', 'deep'), { recursive: true })
    writeFileSync(join(app, 'up', 'a.txt'), 'A')
    writeFileSync(join(app, 'up', 'deep', 'b c.txt'), 'B')
    await ok('storage', 'cp', join(app, 'up'), 'ss:///pics/x', '-r')
    expect(await ok('storage', 'ls')).toContain('pics')
    expect(await ok('storage', 'ls', 'ss:///pics/x')).toMatch(/deep\/\n\s+a\.txt\s+1/)
    await ok('storage', 'mv', 'ss:///pics/x/a.txt', 'ss:///pics/x/z.txt')
    await ok('storage', 'cp', 'ss:///pics/x', join(app, 'down'), '-r')
    expect(readFileSync(join(app, 'down', 'z.txt'), 'utf8') + readFileSync(join(app, 'down', 'deep', 'b c.txt'), 'utf8')).toBe('AB')
    await ok('storage', 'rm', 'ss:///pics/x', '-r', '--yes')
    expect(await ok('storage', 'ls', 'ss:///pics')).toContain('nothing')
  }, 60_000)

  it('shows keys, makes tokens and stops', async () => {
    const hidden = await ok('projects', 'api-keys')
    const all = JSON.parse((await bunbase(['projects', 'api-keys', '--reveal', '--json'])).out) as { name: string; key: string }[]
    const service = all.find((k) => k.name === 'service_role')!.key
    expect(hidden).not.toContain(service)
    const jwt = (await bunbase(['gen', 'bearer-jwt', '--role', 'service_role'])).out.trim()
    expect((await fetch(`${url()}/auth/v1/admin/users`, { headers: { apikey: service, authorization: `Bearer ${jwt}` } })).status).toBe(200)
    expect(JSON.parse((await bunbase(['gen', 'signing-key'])).out)).toMatchObject({ kty: 'EC', alg: 'ES256', d: expect.any(String) })
    expect(await bunbase(['branches', 'list'])).toMatchObject({ code: 1, err: expect.stringContaining('hosted service') })
    expect(await ok('stop')).toContain('Nothing runs')
    const stop = Bun.spawn([process.execPath, CLI, 'stop', '--dir', server], { env, stdout: 'ignore', stderr: 'pipe' })
    expect(await new Response(stop.stderr).text()).toContain('Stopped')
    await child.exited
  }, 60_000)
})

it('writes nothing outside the folder it was given', () => {
  expect(inside('/a', 'b/c')).toBe('/a/b/c')
  for (const name of ['../b', '/etc/x', 'b/../../c', '']) expect(() => inside('/a', name)).toThrow('outside')
  for (const f of ['hello/lib/a.ts', 'hello/[id]/my file.test.tsx', '_shared/@x/a_b-c.json']) expect(isFunctionFile(f, 'hello')).toBe(true)
  for (const f of ['hello/../../x', 'other/a.ts', 'hello/.env', 'bunfig.toml', 'hello/bunfig.toml', '_shared/x/BunFig.toml', 'hello/Node_Modules/x.js', 'hello/bun\ufb01g.toml', 'hello/node_module\u017f/x.js', 'hello/a\x1b[2J.ts', 'hello/a\n.ts', 'hello/bunfig.toml ', '.env', 'hello\\..\\x', '_shared/../../x', 'hello//x']) expect(isFunctionFile(f, 'hello')).toBe(false)
})
