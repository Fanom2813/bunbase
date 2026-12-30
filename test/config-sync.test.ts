import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeSupported } from '../src/default-engine.js'
import { findAvailablePort } from '../src/node/server.js'

/** `bunbase config push`, `pull` and `diff`: the real program, with one folder that serves and another that is linked to it. */
const CLI = join(import.meta.dirname, '../src/cli.ts')
const [server, app] = ['server', 'app'].map((n) => mkdtempSync(join(tmpdir(), `config-sync-${n}-`)))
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

describe.skipIf(!nativeSupported(process))('the settings of a linked project', () => {
  beforeAll(async () => {
    port = (await findAvailablePort(47610, '127.0.0.1', 200))!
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

  it('syncs settings both ways, and starts again with them', async () => {
    const config = join(app, 'supabase', 'config.toml')
    const theirs = join(server, 'supabase', 'config.toml')
    const git = (...args: string[]) => Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: app })
    writeFileSync(config, 'project_id = "mine"\n')
    expect(await bunbase(['config', 'pull'])).toMatchObject({ code: 1, err: expect.stringContaining('--yes') })
    expect(await bunbase(['config', 'pull', '--yes'])).toMatchObject({ code: 1, err: expect.stringContaining('git has no copy') })
    git('init')
    git('add', 'supabase')
    git('commit', '-m', 'x')
    expect(await bunbase(['config', 'pull', '--yes'])).toMatchObject({ code: 0, err: expect.stringContaining('api.max_rows') })
    expect(readFileSync(config, 'utf8')).toStartWith('project_id = "mine"\n')
    expect((await bunbase(['config', 'pull'])).err).toContain('This folder has')
    expect((await bunbase(['config', 'push'])).err).toContain('is up to date')

    // Studio's own change, which the file must win over once it is pushed
    await sql(`insert into auth.config (key, value) values ('settings', '{"minPasswordLength": 9, "manualLinking": true}') on conflict (key) do update set value = excluded.value`)
    await sql(`insert into storage.buckets (id, name, public) values ('pics', 'pics', false)`)
    mkdirSync(join(app, 'supabase', 'templates'), { recursive: true })
    writeFileSync(join(app, 'invite.html'), '<p>Hello</p>')
    writeFileSync(config, `${readFileSync(config, 'utf8').replace('max_rows = 77', 'max_rows = 55 # fewer').replace(/minimum_password_length = \d+/, 'minimum_password_length = 12').replace('enable_manual_linking = false\n', '')}
[storage.buckets.pics]
public = true
[auth.email.template.invite]
content_path = "./invite.html"
[auth.external.github]
enabled = true
client_id = "id"
secret = "env(GH_SECRET)"
`)
    const shown = await bunbase(['config', 'diff'], { GH_SECRET: 'hidden-one' })
    expect(shown.err).toContain('api.max_rows: 77 -> 55')
    expect(shown.err).toContain('(secret)')
    expect(shown.err).not.toContain('hidden-one')
    expect(readFileSync(theirs, 'utf8')).toContain('max_rows = 77')
    expect(await bunbase(['config', 'push', '--yes'], { GH_SECRET: 'hidden-one' })).toMatchObject({ code: 0, err: expect.stringContaining('runs with the new settings') })
    expect(child.exitCode).toBeNull()
    expect(readFileSync(theirs, 'utf8')).toContain('max_rows = 55')
    expect(readFileSync(theirs, 'utf8')).not.toContain('hidden-one')
    expect(statSync(join(server, '.bunbase', 'config-secrets.json')).mode & 0o777).toBe(0o600)
    expect((await sql(`select value from auth.config where key = 'settings'`))[0].value).toEqual({ manualLinking: true })
    expect((await sql(`select public from storage.buckets where id = 'pics'`))[0].public).toBe(true)
    expect(((await (await fetch(`${url()}/auth/v1/settings`)).json()) as any).external.github).toBe(true)
    // without the secret here, the project keeps its own; what Studio set, and this folder does not say, comes back with a pull
    expect((await bunbase(['config', 'push'])).err).toContain('GH_SECRET')
    git('commit', '-am', 'y')
    expect((await bunbase(['config', 'pull', '--yes'])).err).toContain('auth.enable_manual_linking: (not set) -> true')
    expect(readFileSync(config, 'utf8')).toContain('max_rows = 55 # fewer')

    // settings that cannot work change nothing, and those that keep it from starting are taken back
    const good = readFileSync(theirs, 'utf8')
    writeFileSync(config, '[auth.sms.vonage]\nenabled = true\n')
    expect(await bunbase(['config', 'push', '--yes'])).toMatchObject({ code: 1, err: expect.stringContaining('do not work') })
    expect(readFileSync(theirs, 'utf8')).toBe(good)
    writeFileSync(config, '[api]\nmax_rows = 44\n[auth]\nenable_manual_linking = false\n[auth.hook.send_email]\nenabled = true\nuri = "not an address"\n[storage.buckets.pics]\npublic = false\n')
    expect(await bunbase(['config', 'push', '--yes'])).toMatchObject({ code: 1, err: expect.stringContaining('went back to those from before') })
    expect(readFileSync(theirs, 'utf8')).toBe(good)
    expect(child.exitCode).toBeNull()
    expect((await sql(`select value from auth.config where key = 'settings'`))[0].value).toEqual({ manualLinking: true })
    expect((await sql(`select public from storage.buckets where id = 'pics'`))[0].public).toBe(true)
    expect(existsSync(join(server, '.bunbase', 'config-before.json'))).toBe(false)

    // signups that Studio turned off stay off when only the older switch for them is sent
    await sql(`update auth.config set value = '{"disableSignup": true}' where key = 'settings'`)
    writeFileSync(config, '[auth.email]\nenable_signup = true\n[auth.external.github]\nsecret = "env(GH_SECRET)"\n[auth.email.smtp]\npass = "env(MY_PASS)"\n')
    expect((await bunbase(['config', 'push', '--yes'])).code).toBe(0)
    expect((await sql(`select value from auth.config where key = 'settings'`))[0].value).toEqual({ disableSignup: true })
    // an address from there does not get the secret from here
    writeFileSync(theirs, `${readFileSync(theirs, 'utf8')}\n[auth.email.smtp]\nenabled = false\nhost = "smtp.other.example"\n`)
    const pulled = await bunbase(['config', 'pull', '--dry-run'])
    expect(pulled.err).toContain('auth.email.smtp.host is "smtp.other.example" there')
    expect(pulled.err).not.toContain('auth.email.smtp.host: ')
    const key = JSON.stringify({ settings: [{ path: ['auth', 'signing_keys_path'], value: '/nowhere' }], templates: {}, apply: true })
    expect((await fetch(`${url()}/bunbase/v1/config`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: key })).status).toBe(400)
  }, 90_000)
})
