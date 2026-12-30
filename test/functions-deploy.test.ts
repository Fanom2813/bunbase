import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { checkDeployToken, deployFunctions, deployReceiver, newFunction } from '../src/node/deploy-functions.js'
import { loadFunctions } from '../src/node/index.js'
import { serve, type RunningServer } from '../src/node/server.js'

/** `bunbase functions deploy`, from one project folder to a server with another. */
const [mine, theirs] = ['mine', 'theirs'].map((n) => mkdtempSync(join(tmpdir(), `deploy-${n}-`)))
const TOKEN = 'deploy-token-with-at-least-32-characters'
const write = (dir: string, file: string, text: string) => {
  const path = join(dir, 'supabase', 'functions', file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}
const there = (file: string) => join(theirs, 'supabase', 'functions', file)
let backend: BunbaseBackend
let server: RunningServer
beforeAll(async () => {
  write(theirs, 'old/index.ts', `export default { fetch: () => new Response('old') }`)
  write(theirs, '.env', 'KEEP=me')
  const functions = await loadFunctions(theirs)
  backend = await createBackend({ functions, deployFunctions: deployReceiver(functions, TOKEN), log: () => {} })
  server = await serve(backend, { port: 0 })
  await newFunction(mine, 'hello')
  write(mine, '_shared/say.ts', `export const say = 'shared'`)
  write(mine, 'open/index.ts', `import { say } from '../_shared/say.ts'\nexport default { fetch: () => new Response(say) }`)
  write(mine, 'open/.env', 'SECRET=stays')
  write(mine, 'open/node_modules/x/index.js', '1')
  write(mine, '.env', 'KEEP=mine')
}, 60_000)
afterAll(async () => {
  await server.close()
  await backend.close()
  for (const d of [mine, theirs]) rmSync(d, { recursive: true, force: true })
})
const call = async (name: string, headers: Record<string, string> = { apikey: backend.publishableKey }) => {
  const res = await fetch(`${server.url}/functions/v1/${name}`, { method: 'POST', headers, body: '{"name":"you"}' })
  return [res.status, await res.text()]
}
const post = (form: FormData, token = TOKEN) => fetch(`${server.url}/bunbase/v1/functions`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form })
const formOf = (manifest: unknown, files: Record<string, string>) => {
  const form = new FormData()
  form.set('manifest', JSON.stringify(manifest))
  for (const [name, text] of Object.entries(files)) form.append('file', new Blob([text]), encodeURIComponent(name))
  return form
}

describe('functions deploy', () => {
  it('puts functions on the server, with shared code and verify_jwt, and leaves secrets at home', async () => {
    const sent = await deployFunctions(mine, { url: server.url, token: TOKEN }, [], { open: { verifyJwt: false } })
    expect(sent.sort()).toEqual(['hello', 'open'])
    expect(await call('hello')).toEqual([200, '{"message":"Hello you!"}'])
    expect(await call('hello', {})).toMatchObject([401, expect.anything()])
    expect(await call('open', {})).toEqual([200, 'shared'])
    expect(await call('old')).toEqual([200, 'old'])
    expect(existsSync(there('open/.env'))).toBe(false)
    expect(existsSync(there('open/node_modules'))).toBe(false)
    expect(readFileSync(there('.env'), 'utf8')).toBe('KEEP=me')
  })

  it('replaces one that is there as a whole, and prunes when asked', async () => {
    write(mine, 'hello/index.ts', `export default { fetch: () => new Response('new') }`)
    await deployFunctions(mine, { url: server.url, token: TOKEN }, ['hello'], {})
    expect(await call('hello')).toEqual([200, 'new'])
    expect(await call('open', {})).toEqual([200, 'shared'])
    await deployFunctions(mine, { url: server.url, token: TOKEN }, [], { open: { verifyJwt: false } }, true)
    expect((await call('old'))[0]).toBe(404)
    expect(readdirSync(there('.')).filter((f) => f.startsWith('.deploy-') || f.startsWith('.old'))).toEqual([])
  })

  it('takes nothing without the right token, not even with the secret key', async () => {
    for (const token of ['', 'x', backend.secretKey, backend.serviceRoleKey]) expect((await post(formOf({ functions: { evil: {} } }, { 'evil/index.ts': '1' }), token)).status).toBe(401)
    const off = deployReceiver(await loadFunctions(theirs), undefined)
    expect((await off(new Request('http://x/bunbase/v1/functions', { method: 'POST', headers: { authorization: 'Bearer undefined' } }))).status).toBe(403)
    expect(() => checkDeployToken('short')).toThrow('at least 32')
    expect(existsSync(there('evil'))).toBe(false)
  })

  it('writes only where functions are', async () => {
    const ok = { 'evil/index.ts': 'export default { fetch: () => new Response() }' }
    for (const path of ['../out.ts', 'evil/../../out.ts', '/etc/out', 'evil/.env', '.env', 'config.toml', 'hello/index.ts', 'evil\\..\\x', 'evil//x', '.deployed.json']) {
      expect((await post(formOf({ functions: { evil: {} } }, { ...ok, [path]: 'x' }))).status, path).toBe(400)
    }
    for (const name of ['../evil', '.evil', '_shared', '', 'a/b']) expect((await post(formOf({ functions: { [name]: {} } }, ok))).status, name).toBe(400)
    expect((await post(formOf({ functions: { evil: {} } }, { 'evil/other.ts': 'x' }))).status).toBe(400)
    expect(existsSync(there('evil'))).toBe(false)
    expect(await call('hello')).toEqual([200, 'new'])
  })
})
