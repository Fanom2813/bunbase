import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createTestEnv, type TestEnv } from './helpers.js'

/** The server log buffer: HTTP requests and internal events (mail, webhooks, migrations). */
let env: TestEnv

beforeAll(async () => {
  env = await createTestEnv()
})
afterAll(async () => {
  await env.close()
})

describe('server logs', () => {
  it('exposes a log buffer on the backend', () => {
    expect(env.backend.logs).toBeTruthy()
    expect(typeof env.backend.logs.list).toBe('function')
  })

  it('captures HTTP requests', async () => {
    env.backend.logs.clear()
    await env.supabase.from('categories').select('*').limit(1)
    const lines = env.backend.logs.list().map((l) => l.msg)
    expect(lines.some((m) => m.includes('/rest/v1/categories') && m.includes('→'))).toBe(true)
  })

  it('captures internal events (a sent email)', async () => {
    env.backend.logs.clear()
    await env.supabase.auth.signInWithOtp({ email: `log-${Date.now()}@example.com` })
    expect(env.backend.logs.list().some((l) => l.msg.startsWith('[mail]'))).toBe(true)
  })
})
