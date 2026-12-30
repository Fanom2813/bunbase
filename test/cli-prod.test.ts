import { expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_JWT_SECRET } from '../src/types.js'
import { freePort, freshFetch } from './helpers.js'

/** `bunbase start --prod`: one command, with a secret that is made once and kept. */
const CLI = join(process.cwd(), 'src', 'cli.ts')
const engine = process.env.BUNBASE_TEST_ENGINE === 'native' ? 'native' : 'wasm'
const project = () => mkdtempSync(join(tmpdir(), 'tb-prod-'))
const { NODE_ENV: _, BUNBASE_JWT_SECRET: __, DATABASE_URL: ___, ...env } = process.env
const run = (dir: string, args: string[], more: Record<string, string> = {}) =>
  Bun.spawn([process.execPath, CLI, ...args, '--dir', dir], { env: { ...env, ...more }, stdout: 'pipe', stderr: 'pipe' })
const output = async (dir: string, args: string[], more?: Record<string, string>) => {
  const p = run(dir, args, more)
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { text: out + err, last: out.trim().split('\n').pop()!, code }
}

/** Start the server, use it, and stop it. */
async function serving<T>(dir: string, use: (url: string) => Promise<T>): Promise<T> {
  const port = await freePort()
  const p = run(dir, ['start', '--prod', '--host', '127.0.0.1', '--engine', engine, '--port', String(port)])
  const url = `http://127.0.0.1:${port}`
  try {
    for (let i = 0; ; i++) {
      if (await freshFetch(`${url}/health`).then((r) => r.ok, () => false)) break
      if (i > 300 || p.exitCode !== null) throw new Error(`did not start: ${await new Response(p.stderr).text()}`)
      await Bun.sleep(100)
    }
    return await use(url)
  } finally {
    p.kill()
    await p.exited
  }
}

it('makes a secret once, and keeps the keys through a restart', { timeout: 120_000 }, async () => {
  const dir = project()
  const file = join(dir, '.bunbase', 'jwt-secret')
  const rows = (url: string, key: string) => freshFetch(`${url}/auth/v1/admin/users`, { headers: { apikey: key, authorization: `Bearer ${key}` } }).then((r) => r.status)
  const key = await serving(dir, async (url) => {
    const { last } = await output(dir, ['keys'])
    expect(await rows(url, last)).toBe(200)
    return last
  })
  const secret = readFileSync(file, 'utf8')
  expect(secret).toMatch(/^[0-9a-f]{64}\n$/)
  expect(secret).not.toContain(DEFAULT_JWT_SECRET)
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(readFileSync(join(dir, '.bunbase', '.gitignore'), 'utf8')).toBe('*\n')
  await serving(dir, async (url) => {
    expect((await output(dir, ['keys'], { NODE_ENV: 'production' })).last).toBe(key)
    expect(await rows(url, key)).toBe(200)
  })
  expect(readFileSync(file, 'utf8')).toBe(secret)
  // a secret that is given goes first
  expect((await output(dir, ['keys'], { BUNBASE_JWT_SECRET: 'y'.repeat(40) })).last).not.toBe(key)
})

it('does not give a project with data a new secret by itself', async () => {
  const dir = project()
  const data = join(dir, '.bunbase', engine === 'native' ? 'pgdata' : 'db')
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'PG_VERSION'), '17')
  const { text, code } = await output(dir, ['start', '--prod', '--engine', engine])
  expect(code).toBe(1)
  expect(text).toContain('already has data')
  expect(existsSync(join(dir, '.bunbase', 'jwt-secret'))).toBe(false)
})

it('refuses what would lose data or its secret', async () => {
  const dir = project()
  for (const [args, why] of [
    [['--engine', 'pgmem'], 'keeps its data'],
    [['--memory', '--engine', 'wasm'], 'keeps its data'],
    [['--database-url', 'postgres://nobody@127.0.0.1:1/x'], 'BUNBASE_JWT_SECRET'],
  ] as const) {
    const { text, code } = await output(dir, ['start', '--prod', ...args])
    expect([code, text.includes(why)]).toEqual([1, true])
  }
  expect(existsSync(join(dir, '.bunbase', 'jwt-secret'))).toBe(false)
  mkdirSync(join(dir, '.bunbase'), { recursive: true })
  writeFileSync(join(dir, '.bunbase', 'jwt-secret'), 'short\n')
  expect((await output(dir, ['keys'])).text).toContain('at least 32 characters')
})
