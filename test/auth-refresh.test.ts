import { afterAll, beforeAll, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend, type BunbaseConfig } from '../src/index.js'
import { testEngine } from './helpers.js'

/** Renewing a login: a lost reply or a second tab must not sign anyone out, a stolen or expired one must. */
const open: BunbaseBackend[] = []
const start = async (config: Partial<BunbaseConfig> = {}) => {
  const b = await createBackend({ engine: await testEngine(), ...config })
  open.push(b)
  return b
}
let backend: BunbaseBackend
beforeAll(async () => void (backend = await start()), 60_000)
afterAll(async () => void (await Promise.all(open.map((b) => b.close()))))

const post = async (b: BunbaseBackend, path: string, body: unknown) => {
  const res = await b.fetch(
    new Request(`http://localhost/auth/v1/${path}`, {
      method: 'POST',
      headers: { apikey: b.anonKey, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  )
  return { status: res.status, body: (await res.json()) as any }
}
let n = 0
const signUp = async (b = backend): Promise<string> =>
  (await post(b, 'signup', { email: `r${++n}@example.com`, password: 'password-12345' })).body.refresh_token
const refresh = (token: string, b = backend) => post(b, 'token?grant_type=refresh_token', { refresh_token: token })
/** Make everything recorded about sessions so far look older. */
const age = (seconds: number, b = backend) =>
  b.db.exec(`update auth.refresh_tokens set updated_at = updated_at - interval '${seconds} seconds';
             update auth.sessions set updated_at = updated_at - interval '${seconds} seconds', created_at = created_at - interval '${seconds} seconds'`)

it('gives every tab that asks at once the same new token', async () => {
  const token = await signUp()
  const all = await Promise.all(Array.from({ length: 8 }, () => refresh(token)))
  expect(all.map((r) => r.status)).toEqual(Array(8).fill(200))
  expect(new Set(all.map((r) => r.body.refresh_token)).size).toBe(1)
  expect(all[0].body.refresh_token).not.toBe(token)
  expect((await refresh(all[0].body.refresh_token)).status).toBe(200)
})

it('lets a client whose reply was lost try again, however late', async () => {
  const token = await signUp()
  const lost = await refresh(token)
  await age(3600)
  const again = await refresh(token)
  expect(again.status).toBe(200)
  expect(again.body.refresh_token).toBe(lost.body.refresh_token)
})

it('ends the session when a token from further back turns up late', async () => {
  const first = await signUp()
  const other = await signUp()
  const second = (await refresh(first)).body.refresh_token
  const third = (await refresh(second)).body.refresh_token
  const late = await refresh(first) // within the interval: a new one, since its successor is spent too
  expect(late.status).toBe(200)
  expect([first, second, third]).not.toContain(late.body.refresh_token)
  await age(11)
  const stolen = await refresh(second)
  expect([stolen.status, stolen.body.error_code]).toEqual([400, 'refresh_token_already_used'])
  expect((await refresh(third)).status).toBe(400)
  expect((await refresh(other)).status).toBe(200) // someone else's session goes on
})

it('only refuses the token when rotation is off', async () => {
  const b = await start({ refreshTokenRotation: false, refreshTokenReuseSeconds: 0 })
  const first = await signUp(b)
  const second = (await refresh(first, b)).body.refresh_token
  const third = (await refresh(second, b)).body.refresh_token
  await age(1, b)
  expect((await refresh(first, b)).body.error_code).toBe('refresh_token_already_used')
  expect((await refresh(third, b)).status).toBe(200)
}, 60_000)

it('does not renew a session past its time limits', async () => {
  const b = await start({ sessionTimeboxSeconds: 1000, sessionInactivitySeconds: 100 })
  const idle = await signUp(b)
  await age(101, b)
  expect((await refresh(idle, b)).body.error_code).toBe('session_expired')

  let busy = await signUp(b)
  for (let i = 0; i < 10; i++) {
    await age(90, b)
    const r = await refresh(busy, b)
    expect(r.status).toBe(200)
    busy = r.body.refresh_token
  }
  await b.db.exec(`update auth.sessions set created_at = created_at - interval '200 seconds'`)
  expect((await refresh(busy, b)).body.error_code).toBe('session_expired')
}, 60_000)
