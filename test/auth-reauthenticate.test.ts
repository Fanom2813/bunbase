import { describe, expect, it } from 'bun:test'
import { createClient } from '@supabase/supabase-js'
import { testEngine } from './helpers.js'
import { createBackend, type MailMessage } from '../src/index.js'

/**
 * Four GoTrue endpoints that supabase-js calls and that used to answer 404:
 * reauthenticate() with the nonce on updateUser, POST /invite, and the JWKS
 * document. Run through the real client so the wire shapes are the ones apps see.
 */
describe('reauthenticate, invite path, jwks', () => {
  const boot = async (settings: Record<string, unknown> = {}) => {
    const outbox: MailMessage[] = []
    const backend = await createBackend({ engine: await testEngine(),  mailer: { send: async (m) => void outbox.push(m) }, authSettings: { autoconfirm: true, ...settings } })
    const client = createClient('http://localhost:54321', backend.anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: (i, init) => backend.fetch(new Request(i as any, init)) },
    })
    return { backend, outbox, client }
  }

  it('reauthenticate() mails a code and updateUser spends it as the nonce', async () => {
    const { backend, outbox, client } = await boot({ securePasswordChange: true })
    try {
      await client.auth.signUp({ email: 'a@example.com', password: 'secret123' })
      // a session younger than a day needs no code
      await backend.db.query(`update auth.sessions set created_at = now() - interval '25 hours'`)
      const re = await client.auth.reauthenticate()
      expect(re.error).toBeNull()
      const code = outbox.at(-1)!.text.match(/\b(\d{6,8})\b/)![1]

      const bad = await client.auth.updateUser({ password: 'newsecret123', nonce: '000000' })
      expect(bad.error?.code).toBe('reauthentication_not_valid')

      const ok = await client.auth.updateUser({ password: 'newsecret123', nonce: code })
      expect(ok.error).toBeNull()
      const again = await client.auth.updateUser({ password: 'third12345', nonce: code })
      expect(again.error?.code, 'a code is spent once').toBe('reauthentication_not_valid')

      const login = await client.auth.signInWithPassword({ email: 'a@example.com', password: 'newsecret123' })
      expect(login.error).toBeNull()
    } finally {
      await backend.close()
    }
  })

  it('reauthenticate() needs a session and a confirmed address', async () => {
    const { backend, client } = await boot()
    try {
      const anon = await client.auth.reauthenticate()
      expect(anon.error).not.toBeNull()
    } finally {
      await backend.close()
    }
  })

  it('POST /invite works like the admin path and needs the service key', async () => {
    const { backend } = await boot()
    try {
      const call = (key: string) =>
        backend.fetch(
          new Request('http://localhost:54321/auth/v1/invite', {
            method: 'POST',
            headers: { 'content-type': 'application/json', apikey: key, authorization: `Bearer ${key}` },
            body: JSON.stringify({ email: 'new@example.com' }),
          })
        )
      expect((await call(backend.anonKey)).status).toBe(403)
      expect((await call(backend.serviceRoleKey)).status).toBe(200)
    } finally {
      await backend.close()
    }
  })

  it('serves an empty JWKS for the shared-secret setup', async () => {
    const { backend } = await boot()
    try {
      const r = await backend.fetch(new Request('http://localhost:54321/auth/v1/.well-known/jwks.json'))
      expect(r.status).toBe(200)
      expect(await r.json()).toEqual({ keys: [] })
    } finally {
      await backend.close()
    }
  })
})

describe('secure_password_change', () => {
  it('demands the code once the session is older than a day, and not before', async () => {
    const outbox: MailMessage[] = []
    const backend = await createBackend({ engine: await testEngine(),  mailer: { send: async (m) => void outbox.push(m) }, authSettings: { autoconfirm: true, securePasswordChange: true } })
    const client = createClient('http://localhost:54321', backend.anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: (i, init) => backend.fetch(new Request(i as any, init)) },
    })
    try {
      await client.auth.signUp({ email: 's@example.com', password: 'secret123' })
      expect((await client.auth.updateUser({ password: 'fresh12345' })).error, 'a new session needs no code').toBeNull()
      await backend.db.query(`update auth.sessions set created_at = now() - interval '2 days'`)
      const r = await client.auth.updateUser({ password: 'older12345' })
      expect(r.error?.code).toBe('reauthentication_needed')
      await client.auth.reauthenticate()
      const code = outbox.at(-1)!.text.match(/\b(\d{6,8})\b/)![1]
      expect((await client.auth.updateUser({ password: 'older12345', nonce: code })).error).toBeNull()
    } finally {
      await backend.close()
    }
  })
})
