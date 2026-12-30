import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createBackend, signJwt, type EdgeFunction, type BunbaseBackend } from '../src/index.js'

/** What Supabase's Edge Runtime router answers, as its own main/index.ts has it. */
const SECRET = 'functions-runtime-secret-with-at-least-32-chars'
let backend: BunbaseBackend

const hello: EdgeFunction = () => new Response('hello')
const open: EdgeFunction = () => new Response('open')
Object.assign(open, { verifyJwt: false })
const whoami: EdgeFunction = (_req, ctx) => Response.json({ role: ctx.auth.role, name: (ctx.auth.claims as any)?.name ?? null })
const broke: EdgeFunction = () => {
  throw new Error('kaboom')
}
const fails: EdgeFunction = () => new Response('nope', { status: 503 })
const where: EdgeFunction = (req) => new Response(new URL(req.url).pathname + new URL(req.url).search + ':' + req.method + ':' + (req.body ? 'body' : 'none'))
const echo: EdgeFunction = (req) => new Response(`${req.headers.get('authorization')}${req.headers.get('sb-api-key') ?? ''}`)
const wrong: EdgeFunction = () => 'not a response' as unknown as Response

beforeAll(async () => {
  backend = await createBackend({ jwtSecret: SECRET, functions: { hello, open, whoami, broke, fails, wrong, where, echo } })
})
afterAll(() => backend.close())

const call = (path: string, token?: string, headers: Record<string, string> = {}) =>
  backend.fetch(new Request(`http://localhost/functions/v1/${path}`, { method: 'POST', headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } }))
const json = async (res: Response) => ({ status: res.status, code: res.headers.get('sb-error-code'), body: await res.json() })

describe('who may call a function', () => {
  it('needs an Authorization header, and says so as the runtime does', async () => {
    expect(await json(await call('hello'))).toEqual({
      status: 401,
      code: 'UNAUTHORIZED_NO_AUTH_HEADER',
      body: { code: 'UNAUTHORIZED_NO_AUTH_HEADER', message: 'Missing authorization header', msg: 'Missing authorization header' },
    })
  })

  it('takes any token the project signed: the gateway checks no role or key', async () => {
    const res = await call('hello', await signJwt({ name: 'check' }, SECRET))
    expect([res.status, await res.text()]).toEqual([200, 'hello'])
    const me = await (await call('whoami', await signJwt({ name: 'check' }, SECRET))).json()
    expect(me).toEqual({ role: 'anon', name: 'check' })
  })

  it('refuses a bad token by what is wrong with it', async () => {
    expect((await json(await call('hello', 'nonsense'))).code).toBe('UNAUTHORIZED_INVALID_JWT_FORMAT')
    expect((await json(await call('hello', await signJwt({ role: 'anon' }, 'another-secret-another-secret-another')))).code).toBe('UNAUTHORIZED_LEGACY_JWT')
    const none = `${btoa('{"alg":"none"}').replace(/=+$/, '')}.${btoa('{}').replace(/=+$/, '')}.`
    const refused = await json(await call('hello', none))
    expect([refused.code, refused.body.message]).toEqual(['UNAUTHORIZED_UNSUPPORTED_TOKEN_ALGORITHM', 'Unsupported JWT algorithm none'])
    const expired = await json(await call('hello', await signJwt({ role: 'anon', exp: 1 }, SECRET)))
    expect([expired.code, expired.body.message]).toEqual(['UNAUTHORIZED_LEGACY_JWT', 'Invalid JWT'])
  })

  it('serves a function with verify_jwt off to anyone', async () => {
    const res = await call('open')
    expect([res.status, await res.text()]).toEqual([200, 'open'])
  })

  it('does not pass over a malformed header, and forwards only the token it verified', async () => {
    const good = await signJwt({ role: 'anon' }, SECRET)
    const refused = await call('hello', undefined, { authorization: 'Basic abc', apikey: backend.publishableKey })
    expect((await json(refused)).code).toBe('UNAUTHORIZED_INVALID_JWT_FORMAT')
    const seen = await call('echo', backend.publishableKey)
    expect(await seen.text()).toBe(`Bearer ${backend.anonKey}`)
    expect(await (await call('echo', good, { apikey: backend.secretKey })).text()).toBe(`Bearer ${good}`)
  })

  it('takes a new-style key, and refuses one that is not ours or not the same twice, as the gateway does', async () => {
    const text = async (res: Response) => [res.status, await res.text()]
    expect(await text(await call('hello', backend.publishableKey))).toEqual([200, 'hello'])
    for (const fn of ['hello', 'open']) expect(await text(await call(fn, 'sb_publishable_abc'))).toEqual([401, 'Invalid API key'])
    expect(await text(await call('hello', backend.publishableKey, { apikey: backend.secretKey }))).toEqual([401, 'Conflicting API keys'])
    // a client can't pretend to be the gateway
    expect((await json(await call('hello', undefined, { 'sb-api-key': backend.serviceRoleKey }))).code).toBe('UNAUTHORIZED_NO_AUTH_HEADER')
    expect(await (await call('whoami', backend.publishableKey, { 'sb-api-key': backend.serviceRoleKey })).json()).toMatchObject({ role: 'anon' })
  })
})

describe('what the function sees', () => {
  it('a request without the gateway prefix, the method and body intact', async () => {
    const token = await signJwt({ role: 'anon' }, SECRET)
    const res = await backend.fetch(new Request('http://localhost/functions/v1/where/deep/path?a=1', { method: 'PUT', body: 'x', headers: { authorization: `Bearer ${token}` } }))
    expect(await res.text()).toBe('/where/deep/path?a=1:PUT:body')
  })
})

describe('what a function answers when it cannot', () => {
  it('has no such function: NOT_FOUND, also for main and the metrics path', async () => {
    const token = await signJwt({ role: 'anon' }, SECRET)
    for (const path of ['missing', 'main', '_internal/metrics']) {
      expect(await json(await call(path, token))).toEqual({
        status: 404,
        code: 'NOT_FOUND',
        body: { code: 'NOT_FOUND', message: 'Requested function was not found' },
      })
    }
  })

  it('throws, or sends 5xx, or no Response: EDGE_FUNCTION_ERROR', async () => {
    const token = await signJwt({ role: 'anon' }, SECRET)
    expect(await json(await call('broke', token))).toEqual({
      status: 500,
      code: 'EDGE_FUNCTION_ERROR',
      body: { code: 'EDGE_FUNCTION_ERROR', message: 'Internal Server Error' },
    })
    const sent = await call('fails', token)
    expect([sent.status, sent.headers.get('sb-error-code'), await sent.text()]).toEqual([503, 'EDGE_FUNCTION_ERROR', 'nope'])
    expect((await json(await call('wrong', token))).code).toBe('EDGE_FUNCTION_ERROR')
  })
})
