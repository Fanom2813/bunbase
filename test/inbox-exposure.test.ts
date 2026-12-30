import { describe, expect, it } from 'bun:test'
import { createBackend } from '../src/index.js'

/**
 * The dev inbox shows every captured message in full, including reset links and
 * OTP codes, and it has no authentication. That is right for local development
 * and wrong for anything a stranger can reach - the same distinction
 * enforceRedirectAllowList already makes, drawn on the same signal.
 */
describe('the dev inbox is not reachable from a network-exposed host', () => {
  it('serves /inbox on a loopback bind', async () => {
    const b = await createBackend({ jwtSecret: 'test-secret-at-least-32-characters-long' })
    try {
      const res = await b.fetch(new Request('http://127.0.0.1:54321/inbox'))
      expect(res.status).toBe(200)
    } finally {
      await b.close()
    }
  })

  it('does not serve /inbox when bound to a non-loopback host', async () => {
    const b = await createBackend({
      host: '0.0.0.0',
      jwtSecret: 'test-secret-at-least-32-characters-long',
    })
    try {
      const res = await b.fetch(new Request('https://db.example.dev/inbox'))
      expect(res.status, 'an unauthenticated view of every reset link must not be public').not.toBe(200)
    } finally {
      await b.close()
    }
  })

  it('still captures messages when exposed, so nothing silently stops working', async () => {
    const b = await createBackend({
      host: '0.0.0.0',
      jwtSecret: 'test-secret-at-least-32-characters-long',
    })
    try {
      const hdr = { 'content-type': 'application/json', apikey: b.anonKey }
      await b.fetch(new Request('https://db.example.dev/auth/v1/signup', {
        method: 'POST', headers: hdr,
        body: JSON.stringify({ email: 'captured@example.com', password: 'password123' }),
      }))
      await b.fetch(new Request('https://db.example.dev/auth/v1/recover', {
        method: 'POST', headers: hdr, body: JSON.stringify({ email: 'captured@example.com' }),
      }))
      // Reachable in-process (tests, an embedder), just not over HTTP.
      expect(b.inbox!.messages.length).toBeGreaterThan(0)
    } finally {
      await b.close()
    }
  })

  it('gives other websites and other host names no way to read it', async () => {
    const b = await createBackend({ jwtSecret: 'test-secret-at-least-32-characters-long' })
    try {
      const own = await b.fetch(new Request('http://localhost:54321/inbox', { headers: { origin: 'http://localhost:54321' } }))
      expect(own.status).toBe(200)
      expect(own.headers.get('access-control-allow-origin')).toBeNull()
      const other = await b.fetch(new Request('http://localhost:54321/inbox/api/messages', { headers: { origin: 'https://evil.example' } }))
      expect(other.status).toBe(403)
      const rebound = await b.fetch(new Request('http://evil.example:54321/inbox/api/messages'))
      expect(rebound.status).toBe(403)
      const preflight = await b.fetch(new Request('http://localhost:54321/inbox/api/messages', { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' } }))
      expect(preflight.headers.get('access-control-allow-origin')).toBeNull()
    } finally {
      await b.close()
    }
  })
})
