import { afterAll, beforeAll, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { signJwt } from '../src/jwt.js'
import { testEngine } from './helpers.js'

/** The user and the session behind a token are looked up side by side; what is wrong is still told in GoTrue's order. */
let backend: BunbaseBackend
let mine: Record<string, unknown>
const secret = 'x'.repeat(40)
const gone = '00000000-0000-4000-8000-000000000001'
const get = async (claims: Record<string, unknown>) => {
  const token = await signJwt({ ...mine, ...claims }, secret)
  const r = await backend.fetch(new Request('http://x/auth/v1/user', { headers: { apikey: backend.anonKey, authorization: `Bearer ${token}` } }))
  const body = await r.json()
  return [r.status, body.error_code ?? body.id]
}

beforeAll(async () => {
  backend = await createBackend({ engine: await testEngine(), jwtSecret: secret })
  const r = await backend.fetch(new Request('http://x/auth/v1/signup', { method: 'POST', headers: { apikey: backend.anonKey, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@example.com', password: 'Secret-pass-123' }) }))
  mine = JSON.parse(Buffer.from((await r.json()).access_token.split('.')[1], 'base64url').toString())
}, 60_000)
afterAll(() => backend.close())

it('finds both, or says which is missing, the user first', async () => {
  expect(await get({})).toEqual([200, mine.sub])
  expect(await get({ session_id: undefined })).toEqual([200, mine.sub])
  expect(await get({ session_id: gone })).toEqual([403, 'session_not_found'])
  expect(await get({ session_id: 'nonsense' })).toEqual([403, 'bad_jwt'])
  for (const session_id of [mine.session_id, gone, 'nonsense']) expect(await get({ sub: gone, session_id })).toEqual([403, 'user_not_found'])
})

it('lists any page of users, each with their identities, in order', async () => {
  const admin = { apikey: backend.serviceRoleKey, authorization: `Bearer ${backend.serviceRoleKey}`, 'content-type': 'application/json' }
  for (let i = 1; i <= 5; i++) {
    const r = await backend.fetch(new Request('http://x/auth/v1/admin/users', { method: 'POST', headers: admin, body: JSON.stringify({ email: `page${i}@list.example` }) }))
    const { id } = await r.json()
    await backend.db.query(`update auth.users set created_at = now() - make_interval(days => $2) where id = $1`, [id, i])
  }
  const page = async (query: string) => {
    const r = await backend.fetch(new Request(`http://x/auth/v1/admin/users?filter=@list.example&${query}`, { headers: admin }))
    const { users } = await r.json()
    expect(r.headers.get('x-total-count')).toBe('5')
    for (const u of users) expect(u.identities.map((i: { user_id: string }) => i.user_id)).toEqual([u.id])
    return users.map((u: { email: string }) => u.email[4])
  }
  expect(await page('page=1&per_page=2')).toEqual(['1', '2'])
  expect(await page('page=3&per_page=2')).toEqual(['5'])
  expect(await page('page=4&per_page=2')).toEqual([])
  expect(await page('page=2&per_page=2&sort=created_at%20asc')).toEqual(['3', '2'])
})
