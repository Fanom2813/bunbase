import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createClient } from '@supabase/supabase-js'
import { createBackend, type MailMessage, type BunbaseBackend } from '../src/index.js'
import { testEngine } from './helpers.js'

/** What a project can switch on in `[auth]` as with Supabase: a captcha, password rules, notices by mail, and hooks. */
const outbox: MailMessage[] = []
const hooked: { url: string; body: any }[] = []
let backend: BunbaseBackend
const real = globalThis.fetch
const client = () =>
  createClient('http://localhost:54321', backend.anonKey, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: (i, init) => backend.fetch(new Request(i as never, init)) } })
const options = { captchaToken: 'human' }

beforeAll(async () => {
  globalThis.fetch = (async (i: any, init?: any) => {
    if (String(i?.url ?? i) !== 'https://hcaptcha.com/siteverify') return real(i, init)
    const form = new URLSearchParams(String(init.body))
    const ok = form.get('response') === 'human' && form.get('secret') === 'sec'
    return Response.json(ok ? { success: true } : { success: false, 'error-codes': ['invalid-input-response'] })
  }) as never
  backend = await createBackend({
    engine: await testEngine(),
    mailer: { send: async (m) => void outbox.push(m) },
    captcha: { provider: 'hcaptcha', secret: 'sec' },
    requiredPasswordCharacters: ['abcdefghijklmnopqrstuvwxyz', '0123456789'],
    emailNotifications: { password_changed_notification: true },
    authHooks: { before_user_created: { uri: 'https://hooks.example/before' }, password_verification_attempt: { uri: 'https://hooks.example/password' } },
    hookFetch: (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      hooked.push({ url: String(url), body })
      if (body.user?.email === 'banned@example.com') return Response.json({ error: { http_code: 403, message: 'not here' } })
      return Response.json(String(url).endsWith('password') ? { decision: 'continue' } : {})
    }) as never,
  })
}, 60_000)
afterAll(async () => {
  globalThis.fetch = real
  await backend.close()
})

describe('auth settings', () => {
  it('asks for a captcha', async () => {
    const without = await client().auth.signUp({ email: 'a@example.com', password: 'letters1' })
    expect(without.error?.code).toBe('captcha_failed')
    const robot = await client().auth.signUp({ email: 'a@example.com', password: 'letters1', options: { captchaToken: 'robot' } })
    expect(robot.error?.code).toBe('captcha_failed')
    expect((await client().auth.signUp({ email: 'a@example.com', password: 'letters1', options })).error).toBeNull()
  })

  it('refuses a password without the characters it needs', async () => {
    const weak = await client().auth.signUp({ email: 'b@example.com', password: 'onlyletters', options })
    expect(weak.error?.code).toBe('weak_password')
    expect((weak.error as any).reasons).toEqual(['characters'])
  })

  it('tells the owner of an account that its password was changed', async () => {
    const c = client()
    await c.auth.signUp({ email: 'c@example.com', password: 'letters1', options })
    outbox.length = 0
    expect((await c.auth.updateUser({ password: 'letters2' })).error).toBeNull()
    expect(outbox.map((m) => [m.to, m.subject])).toEqual([['c@example.com', 'Your password was changed']])
  })

  it('asks the hooks before an account is made and after a password was tried', async () => {
    const refused = await client().auth.signUp({ email: 'banned@example.com', password: 'letters1', options })
    expect([refused.error?.status, refused.error?.message]).toEqual([403, 'not here'])
    hooked.length = 0
    await client().auth.signInWithPassword({ email: 'a@example.com', password: 'wrong1', options })
    await client().auth.signInWithPassword({ email: 'a@example.com', password: 'letters1', options })
    expect(hooked.map((h) => [h.url, h.body.valid])).toEqual([['https://hooks.example/password', false], ['https://hooks.example/password', true]])
  })
})
