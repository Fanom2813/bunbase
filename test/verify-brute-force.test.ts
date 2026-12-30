import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createBackend, type MailMessage, type BunbaseBackend } from '../src/index.js'
import { LIMITS } from '../src/auth/handler.js'
import type { RateLimitRule } from '../src/auth/config.js'

// the five-guess lockout is opt-in (GoTrue only rate-limits verifying), and these tests are about it
beforeAll(() => void (process.env.BUNBASE_OTP_GUESS_LIMIT = '1'))
afterAll(() => void delete process.env.BUNBASE_OTP_GUESS_LIMIT)

/**
 * What bounds guessing a one-time code.
 *
 * Scoping a code to its address (see verify-token-scope.test.ts) is what stops
 * one guess from being tried against every account at once. These cover the two
 * limits that stand behind it: the per-address attempt cap, which only became
 * reachable once a code had to carry its email, and the rate limit on the
 * endpoint itself, whose config key existed with nothing reading it.
 */

const HDR = (b: BunbaseBackend) => ({ 'content-type': 'application/json', apikey: b.anonKey })

async function boot(authRateLimits?: Record<string, RateLimitRule>) {
  const outbox: MailMessage[] = []
  const backend = await createBackend({
    mailer: { send: async (m) => void outbox.push(m) },
    ...(authRateLimits ? { authRateLimits } : {}),
  })
  const post = (path: string, body: unknown) =>
    backend.fetch(
      new Request(`http://localhost:54321/auth/v1/${path}`, {
        method: 'POST',
        headers: HDR(backend),
        body: JSON.stringify(body),
      })
    )
  return { backend, outbox, post }
}

/** The code of the last mail to an address (the database only has its hash). */
const codeFor = (outbox: MailMessage[], email: string): string => outbox.findLast((m) => m.to === email)!.text.match(/\b\d{6}\b/)![0]

describe('verify: the per-address attempt cap', () => {
  it('burns the code after five wrong guesses, so the real one no longer works', async () => {
    const { backend, outbox, post } = await boot()
    try {
      await post('otp', { email: 'capped@example.com' })
      const code = codeFor(outbox, 'capped@example.com')

      // Wrong guesses, each carrying the address - which is the only way to
      // guess at all now, and therefore the only way the counter ever moves.
      for (let i = 0; i < 5; i++) {
        const wrong = await post('verify', { email: 'capped@example.com', token: '000000', type: 'email' })
        expect(wrong.status).toBe(403)
      }

      // The cap is on the code, not on the guess: the correct one is gone too.
      const real = await post('verify', { email: 'capped@example.com', token: code, type: 'email' })
      expect(real.status).toBe(403)
      expect(await real.json()).not.toHaveProperty('access_token')

      // a new code starts afresh
      await backend.db.query(`update auth.users set recovery_sent_at = now() - interval '5 minutes', confirmation_sent_at = now() - interval '5 minutes'`)
      await post('otp', { email: 'capped@example.com' })
      const next = await post('verify', { email: 'capped@example.com', token: codeFor(outbox, 'capped@example.com'), type: 'email' })
      expect(next.status).toBe(200)
    } finally {
      await backend.close()
    }
  })

  it('cannot be sidestepped by dropping the email, on the login path too', async () => {
    const { backend, outbox, post } = await boot()
    try {
      await post('otp', { email: 'untouched@example.com' })
      const code = codeFor(outbox, 'untouched@example.com')

      // The cap counts per address, so an attacker who sends no address used to
      // get an uncounted, unlimited run at the table - and with no `type`, the
      // default redeems the otp + magiclink pair, which is where a login code
      // lives. Presenting the *correct* code here is the whole bypass.
      for (let i = 0; i < 9; i++) {
        expect((await post('verify', { token: '000000' })).status).toBe(400)
      }
      const bypass = await post('verify', { token: code })
      expect(bypass.status).toBe(400)
      expect(await bypass.json()).not.toHaveProperty('access_token')

      // And none of it counted against the owner: refused before the query, so
      // an anonymous guesser cannot lock an address out of its own code.
      const real = await post('verify', { email: 'untouched@example.com', token: code, type: 'email' })
      expect(real.status).toBe(200)
      expect(await real.json()).toHaveProperty('access_token')
    } finally {
      await backend.close()
    }
  })
})

describe('verify: the endpoint rate limit', () => {
  it('carries a default, matching what Supabase calls token_verifications', () => {
    expect(LIMITS.verify).toEqual({ limit: 30, windowMs: 5 * 60 * 1000 })
  })

  it('answers 429 over_request_rate_limit once the window is spent', async () => {
    // A small window makes the boundary the subject of the test rather than a
    // thousand requests; the default is asserted above.
    const { backend, post } = await boot({ verify: { limit: 3, windowMs: 60_000 } })
    try {
      for (let i = 0; i < 3; i++) {
        expect((await post('verify', { email: 'rl@example.com', token: '000000', type: 'email' })).status).toBe(403)
      }
      const limited = await post('verify', { email: 'rl@example.com', token: '000000', type: 'email' })
      expect(limited.status).toBe(429)
      expect(await limited.json()).toMatchObject({ error_code: 'over_request_rate_limit' })
    } finally {
      await backend.close()
    }
  })

  it('lets a project use all it asked for at once, above the usual 30', async () => {
    const { backend, post } = await boot({ verify: { limit: 40, windowMs: 3_600_000 } })
    try {
      const answers = await Promise.all(Array.from({ length: 41 }, () => post('verify', { email: 'many@example.com', token: '000000', type: 'email' })))
      expect(answers.filter((r) => r.status === 429)).toHaveLength(1)
    } finally {
      await backend.close()
    }
  })

  it('counts opened links too, as GoTrue does: they work again once the window has passed', async () => {
    const { backend, outbox, post } = await boot({ verify: { limit: 1, windowMs: 1000 } })
    try {
      await post('otp', { email: 'linkstillworks@example.com' })
      const link = outbox[outbox.length - 1].text.match(/(https?:\S+verify\S+)/)?.[1]
      expect(link).toBeTruthy()

      await post('verify', { email: 'linkstillworks@example.com', token: '000000', type: 'email' })
      await post('verify', { email: 'linkstillworks@example.com', token: '000000', type: 'email' })

      expect((await backend.fetch(new Request(link!, { redirect: 'manual' }))).status).toBe(429)
      await Bun.sleep(1100)
      const res = await backend.fetch(new Request(link!, { redirect: 'manual' }))
      expect(res.status).toBe(303)
      expect(res.headers.get('location')).toContain('#access_token=')
    } finally {
      await backend.close()
    }
  })
})
