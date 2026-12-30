import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { goDuration } from '../src/auth/gotrue/admin.js'
import { createTestEnv, type TestEnv } from './helpers.js'

let env: TestEnv
const password = 'password123'
const client = (): SupabaseClient =>
  createClient('http://localhost:54321', env.backend.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (i, init) => env.backend.fetch(new Request(i, init)) },
  })
async function newUser(name: string) {
  const c = client()
  const { data, error } = await c.auth.signUp({ email: `${name}@example.com`, password })
  if (error) throw error
  return { c, id: data.user!.id, email: `${name}@example.com`, session: data.session! }
}
const ban = (id: string, ban_duration: string) => env.admin.auth.admin.updateUserById(id, { ban_duration })

beforeAll(async () => {
  env = await createTestEnv()
})
afterAll(() => env.close())

describe('banning a user', () => {
  it('blocks password sign-in until the ban is lifted, and reports banned_until', async () => {
    const { id, email } = await newUser('pw')
    const banned = await ban(id, '24h')
    expect(banned.error).toBeNull()
    const until = new Date((banned.data.user as any).banned_until).getTime()
    expect(Math.abs(until - Date.now() - 24 * 3_600_000)).toBeLessThan(60_000)

    const refused = await client().auth.signInWithPassword({ email, password })
    expect([refused.error?.status, refused.error?.code]).toEqual([400, 'user_banned'])

    const lifted = await ban(id, 'none')
    expect((lifted.data.user as any).banned_until).toBeUndefined()
    expect((await client().auth.signInWithPassword({ email, password })).error).toBeNull()
  })

  it('stops applying once it has run out', async () => {
    const { id, email } = await newUser('expired')
    await ban(id, '24h')
    await env.backend.db.query(`update auth.users set banned_until = now() - interval '1 second' where id = $1`, [id])
    expect((await client().auth.signInWithPassword({ email, password })).error).toBeNull()
  })

  it('blocks refreshing without spending the token, and tokens already issued', async () => {
    const { c, id, session } = await newUser('live')
    await ban(id, '1h')
    const refresh = await client().auth.refreshSession({ refresh_token: session.refresh_token })
    expect([refresh.error?.status, refresh.error?.code]).toEqual([400, 'user_banned'])
    const me = await c.auth.getUser(session.access_token)
    expect([me.error?.status, me.error?.code]).toEqual([403, 'user_banned'])
    const update = await c.auth.updateUser({ data: { a: 1 } })
    expect(update.error?.code).toBe('user_banned')

    await ban(id, 'none')
    expect((await client().auth.refreshSession({ refresh_token: session.refresh_token })).error).toBeNull()
  })

  it.each(['magiclink', 'recovery'] as const)('refuses a %s code and link, leaving them unspent', async (type) => {
    const { id, email } = await newUser(type)
    const link = await env.admin.auth.admin.generateLink({ type, email })
    const token_hash = link.data.properties!.hashed_token
    await ban(id, '1h')

    const code = await client().auth.verifyOtp({ token_hash, type })
    expect([code.error?.status, code.error?.code]).toEqual([403, 'user_banned'])
    const wrong = await client().auth.verifyOtp({ email, token: '000000', type: 'email' })
    expect(wrong.error?.code).toBe('user_banned') // (GoTrue looks at the ban before the code)
    const clicked = await env.backend.fetch(new Request(link.data.properties!.action_link))
    expect(clicked.status).toBe(303)
    expect(clicked.headers.get('location')).toContain('error_code=user_banned')
    expect(clicked.headers.get('location')).not.toContain('access_token')

    await ban(id, 'none')
    expect((await client().auth.verifyOtp({ token_hash, type })).error).toBeNull()
  })

  it('can create a user already banned', async () => {
    const { error } = await env.admin.auth.admin.createUser({ email: 'born@example.com', password, ban_duration: '1h' })
    expect(error).toBeNull()
    const r = await client().auth.signInWithPassword({ email: 'born@example.com', password })
    expect(r.error?.code).toBe('user_banned')
  })

  it('refuses a malformed duration and changes nothing', async () => {
    const { id, email } = await newUser('bad')
    const r = await ban(id, 'forever')
    expect([r.error?.status, r.error?.code]).toEqual([400, 'validation_failed'])
    expect((await client().auth.signInWithPassword({ email, password })).error).toBeNull()
  })
})

describe('ban durations', () => {
  it.each([
    ['24h', 86_400_000],
    ['1h30m', 5_400_000],
    ['1.5h', 5_400_000],
    ['300ms', 300],
    ['-1h', -3_600_000],
    ['0', 0],
    ['876000h', 876_000 * 3_600_000],
    ['1d', null],
    ['24', null],
    ['', null],
    ['h', null],
    ['99999999999h', null],
  ])('%s', (text, ms) => (ms === null ? expect(() => goDuration(text)).toThrow('time:') : expect(goDuration(text)).toBe(ms)))
})
