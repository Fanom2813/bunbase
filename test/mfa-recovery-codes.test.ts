import { describe, expect, it } from 'bun:test'
import { createClient } from '@supabase/supabase-js'
import { testEngine } from './helpers.js'
import { createBackend } from '../src/index.js'

/** MFA recovery codes (GoTrue /factors/recovery-codes): generate, status, verify, lockout, regenerate, delete. */
const boot = async (recoveryCodes: Record<string, unknown> | undefined) => {
  const sms: { to: string; body: string }[] = []
  const backend = await createBackend({
    engine: await testEngine(),
    siteUrl: 'http://localhost:3000',
    smsSender: { send: async (m: { to: string; body: string }) => void sms.push(m) },
    authSettings: { autoconfirm: true, phoneEnabled: true },
    mfa: { phone: { maxFrequencySeconds: 0 }, ...(recoveryCodes ? { recoveryCodes } : {}) },
  } as never)
  const fetcher = (i: any, init?: any) => backend.fetch(new Request(i, init))
  const call = (path: string, method: string, body?: unknown, token?: string) =>
    backend.fetch(new Request(`http://localhost:54321/auth/v1/${path}`, { method, headers: { 'content-type': 'application/json', apikey: backend.anonKey, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }))
  const c = createClient('http://localhost:54321', backend.anonKey, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: fetcher as never } })
  const { data } = await c.auth.signUp({ email: 'rc@example.com', password: 'secret123' })
  const aal1 = data.session!.access_token
  const f = await c.auth.mfa.enroll({ factorType: 'phone', phone: '+15005550006' } as never)
  const factorId = (f.data as any).id
  const ch = await c.auth.mfa.challenge({ factorId })
  const v = await c.auth.mfa.verify({ factorId, challengeId: ch.data!.id, code: sms.at(-1)!.body.match(/\d{6}/)![0] })
  return { backend, call, c, aal1, aal2: v.data!.access_token, factorId }
}

describe('recovery codes API', () => {
  it('is off unless enabled', async () => {
    const { backend, call, aal2 } = await boot(undefined)
    try {
      const r = await call('factors/recovery-codes', 'POST', {}, aal2)
      expect(r.status).toBe(422)
      expect((await r.json()).error_code).toBe('mfa_recovery_codes_enroll_not_enabled')
      expect((await call('factors/recovery-codes/verify', 'POST', { code: 'x' }, aal2)).status).toBe(422)
    } finally {
      await backend.close()
    }
  })

  it('generates, reports, verifies once, locks out, regenerates and deletes', async () => {
    const { backend, call, c, aal2, factorId } = await boot({ enroll: true, verify: true, count: 4, maxVerifyAttempts: 3, lockoutSeconds: 60 })
    try {
      expect((await call('factors/recovery-codes', 'GET', undefined, aal2)).status).toBe(404)
      // aal1 sessions can't generate (what counts is the session, not the token: this one's was raised since)
      const other = (await c.auth.signInWithPassword({ email: 'rc@example.com', password: 'secret123' })).data.session!.access_token
      const weak = await call('factors/recovery-codes', 'POST', {}, other)
      expect(weak.status).toBe(403)
      expect((await weak.json()).error_code).toBe('insufficient_aal')

      const gen = await call('factors/recovery-codes', 'POST', { friendly_name: 'backup' }, aal2)
      expect(gen.status).toBe(200)
      const g = await gen.json()
      expect(g).toMatchObject({ type: 'recovery_code', friendly_name: 'backup', total: 4 })
      expect(g.codes).toHaveLength(4)
      expect(new Set(g.codes).size).toBe(4)
      for (const c of g.codes) expect(c).toMatch(/^[a-z2-7]{16}$/)
      expect((await call('factors/recovery-codes', 'POST', {}, aal2)).status).toBe(422)

      const st = await (await call('factors/recovery-codes', 'GET', undefined, aal2)).json()
      expect(st).toEqual({ id: g.id, type: 'recovery_code', total: 4, remaining: 4 })
      expect(st.codes).toBeUndefined()

      // verifying from the password-only session upgrades it to aal2
      const code = g.codes[0] as string
      const ok = await call('factors/recovery-codes/verify', 'POST', { code: code.toUpperCase().replace(/(.{4})/g, '$1-') }, other)
      expect(ok.status).toBe(200)
      const session = await ok.json()
      const claims = JSON.parse(atob(session.access_token.split('.')[1]))
      expect(claims.aal).toBe('aal2')
      expect(claims.amr.map((a: any) => a.method).sort()).toEqual(['mfa/recovery_code', 'password'])
      // single use
      expect((await call('factors/recovery-codes/verify', 'POST', { code }, other)).status).toBe(422)
      expect((await (await call('factors/recovery-codes', 'GET', undefined, aal2)).json()).remaining).toBe(3)

      // a code-verified session cannot delete the codes
      const inUse = await call('factors/recovery-codes', 'DELETE', undefined, session.access_token)
      expect(inUse.status).toBe(422)
      expect((await inUse.json()).error_code).toBe('mfa_recovery_codes_in_use')

      // lockout after maxVerifyAttempts failures (one already counted above)
      const bad = () => call('factors/recovery-codes/verify', 'POST', { code: 'a'.repeat(16) }, aal2)
      expect((await bad()).status).toBe(422)
      expect((await bad()).status).toBe(422)
      const locked = await call('factors/recovery-codes/verify', 'POST', { code: g.codes[1] }, aal2)
      expect(locked.status).toBe(429)
      expect((await locked.json()).error_code).toBe('mfa_recovery_codes_locked')

      // regenerate replaces the set and clears the lock
      const re = await (await call('factors/recovery-codes/regenerate', 'POST', undefined, aal2)).json()
      expect(re.codes).toHaveLength(4)
      expect(re.id).toBe(g.id)
      expect((await call('factors/recovery-codes/verify', 'POST', { code: g.codes[1] }, other)).status).toBe(422)
      expect((await call('factors/recovery-codes/verify', 'POST', { code: re.codes[0] }, other)).status).toBe(200)
      // (the session that used the phone may)
      const del = await call('factors/recovery-codes', 'DELETE', undefined, aal2)
      expect(del.status).toBe(200)
      expect((await del.json()).id).toBe(g.id)
      expect((await call('factors/recovery-codes', 'GET', undefined, aal2)).status).toBe(404)
      expect(factorId).toBeTruthy()
    } finally {
      await backend.close()
    }
  }, 60_000)

  it('the generic DELETE /factors/{id} does not take the recovery-code factor', async () => {
    const { backend, call, c, aal2 } = await boot({ enroll: true, verify: true })
    try {
      const other = (await c.auth.signInWithPassword({ email: 'rc@example.com', password: 'secret123' })).data.session!.access_token
      const g = await (await call('factors/recovery-codes', 'POST', {}, aal2)).json()
      // a session that used a code cannot remove the factor that way either
      const used = await (await call('factors/recovery-codes/verify', 'POST', { code: g.codes[0] }, other)).json()
      const blocked = await call(`factors/${g.id}`, 'DELETE', undefined, used.access_token)
      expect(blocked.status).toBe(422)
      expect((await blocked.json()).error_code).toBe('validation_failed')
      const ok = await call('factors/recovery-codes', 'DELETE', undefined, aal2)
      expect(ok.status).toBe(200)
      expect((await call('factors/recovery-codes', 'GET', undefined, aal2)).status).toBe(404)
      const audits = (await backend.db.query(`select payload->>'action' as a from auth.audit_log_entries`)).rows as { a: string }[]
      expect(audits.map((r) => r.a)).toContain('recovery_codes_deleted')
    } finally {
      await backend.close()
    }
  }, 60_000)

  it('an upper-case or malformed factor id cannot dodge the recovery-code gate', async () => {
    const { backend, call, aal1, aal2 } = await boot({ enroll: true, verify: true })
    try {
      const g = await (await call('factors/recovery-codes', 'POST', {}, aal2)).json()
      const used = await (await call('factors/recovery-codes/verify', 'POST', { code: g.codes[0] }, aal1)).json()
      const upper = await call(`factors/${String(g.id).toUpperCase()}`, 'DELETE', undefined, used.access_token)
      expect(upper.status).toBe(422)
      expect((await upper.json()).error_code).toBe('validation_failed')
      const bad = await call(`factors/${g.id}%20`, 'DELETE', undefined, aal2)
      expect(bad.status).toBe(404)
      const still = await backend.db.query(`select 1 from auth.mfa_factors where factor_type = 'recovery_code'`)
      expect(still.rows.length).toBe(1)
    } finally {
      await backend.close()
    }
  }, 60_000)

  it('refuses to be the only second factor', async () => {
    const { backend, call, c, aal2, factorId } = await boot({ enroll: true, verify: true })
    try {
      // drop the phone factor through the admin API, then there is nothing else to back the codes
      await backend.db.query(`delete from auth.mfa_factors where id = $1`, [factorId])
      const r = await call('factors/recovery-codes', 'POST', {}, aal2)
      expect(r.status).toBe(422)
      expect((await r.json()).error_code).toBe('mfa_recovery_codes_sole_factor')
      expect(c).toBeTruthy()
    } finally {
      await backend.close()
    }
  })
})
