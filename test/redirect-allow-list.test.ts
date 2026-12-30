import { describe, expect, it } from 'bun:test'
import { createBackend, type MailMessage } from '../src/index.js'
import { redirectAllowed } from '../src/auth/gotrue/api.js'

/**
 * The redirect allowlist, which is what decides where an emailed link can send
 * a user. Enforced once the server binds a network-exposed host, so a deployed
 * project only reaches its own reset page if that origin is allowed - by the
 * project's `additional_redirect_urls` or by the platform's
 * BUNBASE_URI_ALLOW_LIST (the CLI merges the two).
 */
describe('redirectAllowed', () => {
  const site = 'https://abc-db.example.dev'
  const allowed = (to: string, uriAllowList: string[] = []) => redirectAllowed({ siteUrl: site, uriAllowList }, to)

  it('allows same-origin targets without any allowlist entry, and nothing else', () => {
    expect(allowed(`${site}/anything`)).toBe(true)
    expect(allowed('https://abc-web.example.dev/reset-password.html')).toBe(false)
    expect(allowed('not a url')).toBe(false)
  })

  it('honours a target matched by an allowlist glob', () => {
    const allow = ['https://abc-web.example.dev/**']
    expect(allowed('https://abc-web.example.dev/reset-password.html', allow)).toBe(true)
    // a different host that merely starts the same must not match
    expect(allowed('https://abc-web.example.dev.evil.test/x', allow)).toBe(false)
  })

  it('is not fooled about the host a browser would go to', () => {
    const allow = ['https://*.example.dev/**', 'myapp://**']
    for (const evil of [
      'https://evil.test\\@abc-db.example.dev/', 'https://evil.test\\@web.example.dev/x', 'https:\\\\evil.test/.example.dev/', '\\\\evil.test', 'https:evil.test', 'https:/evil.test',
      'https://abc-db.example.dev@evil.test/', 'https://abc-db.example.dev:x@evil.test/', 'https://evil.test#@abc-db.example.dev/', 'https://evil.test?@abc-db.example.dev/', 'https://evil.test%00@abc-db.example.dev\\@evil.test/',
    ]) expect([evil, allowed(evil, allow)]).toEqual([evil, false])
    expect(allowed('https://web.example.dev/x', allow)).toBe(true)
    expect(allowed('https://ABC-db.example.dev/x', ['https://ABC-db.example.dev/*'])).toBe(true)
    expect(allowed('myapp://callback', allow)).toBe(true)
  })

  it('* stays within a path segment, ** crosses them', () => {
    expect(allowed('http://localhost:8081/reset', ['http://localhost:*/reset'])).toBe(true)
    expect(allowed('https://a.example.dev/x/y', ['https://a.example.dev/*'])).toBe(false)
    expect(allowed('https://a.example.dev/x/y', ['https://a.example.dev/**'])).toBe(true)
  })
})

describe('emailed recovery link honours the allowlist', () => {
  it('redirects to an allowed app origin, not the site URL', async () => {
    const outbox: MailMessage[] = []
    const backend = await createBackend({
      mailer: { send: async (m) => void outbox.push(m) },
      siteUrl: 'https://abc-db.example.dev',
      // what the platform injects for the project's own web workload
      uriAllowList: ['https://abc-web.example.dev/**'],
      // a non-loopback bind is what turns enforcement on, as in a container
      host: '0.0.0.0',
      jwtSecret: 'test-secret-at-least-32-characters-long',
    })
    try {
      const appUrl = 'https://abc-web.example.dev/reset-password.html'
      await backend.fetch(
        new Request(`https://abc-db.example.dev/auth/v1/signup`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', apikey: backend.anonKey },
          body: JSON.stringify({ email: 'reset@example.com', password: 'password123' }),
        })
      )
      await backend.fetch(
        new Request(`https://abc-db.example.dev/auth/v1/recover?redirect_to=${encodeURIComponent(appUrl)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', apikey: backend.anonKey },
          body: JSON.stringify({ email: 'reset@example.com' }),
        })
      )
      const link = outbox[outbox.length - 1].text.match(/(https?:\S+verify\S+)/)?.[1]
      expect(link).toBeTruthy()

      const res = await backend.fetch(new Request(link!, { redirect: 'manual' }))
      expect(res.status).toBe(303)
      expect(res.headers.get('location')).toContain(`${appUrl}#access_token=`)
    } finally {
      await backend.close()
    }
  })

  it('falls back to the site URL when the app origin is not allowed', async () => {
    const outbox: MailMessage[] = []
    const backend = await createBackend({
      mailer: { send: async (m) => void outbox.push(m) },
      siteUrl: 'https://abc-db.example.dev',
      uriAllowList: [],
      host: '0.0.0.0',
      jwtSecret: 'test-secret-at-least-32-characters-long',
    })
    try {
      await backend.fetch(
        new Request(`https://abc-db.example.dev/auth/v1/signup`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', apikey: backend.anonKey },
          body: JSON.stringify({ email: 'reset2@example.com', password: 'password123' }),
        })
      )
      await backend.fetch(
        new Request(
          `https://abc-db.example.dev/auth/v1/recover?redirect_to=${encodeURIComponent('https://abc-web.example.dev/reset-password.html')}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', apikey: backend.anonKey },
            body: JSON.stringify({ email: 'reset2@example.com' }),
          }
        )
      )
      const link = outbox[outbox.length - 1].text.match(/(https?:\S+verify\S+)/)?.[1]
      const res = await backend.fetch(new Request(link!, { redirect: 'manual' }))
      expect(res.headers.get('location')).toContain('https://abc-db.example.dev#access_token=')
    } finally {
      await backend.close()
    }
  })

  it('builds the link on the API URL and falls back to the app, when the two differ', async () => {
    const outbox: MailMessage[] = []
    const backend = await createBackend({
      mailer: { send: async (m) => void outbox.push(m) },
      // The app and this server are different hosts, which is the normal shape
      // once a platform routes them separately.
      siteUrl: 'https://abc-web.example.dev',
      apiExternalUrl: 'https://abc-db.example.dev',
      uriAllowList: [],
      host: '0.0.0.0',
      jwtSecret: 'test-secret-at-least-32-characters-long',
    })
    try {
      await backend.fetch(
        new Request(`https://abc-db.example.dev/auth/v1/signup`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', apikey: backend.anonKey },
          body: JSON.stringify({ email: 'split@example.com', password: 'password123' }),
        })
      )
      await backend.fetch(
        new Request(
          `https://abc-db.example.dev/auth/v1/recover?redirect_to=${encodeURIComponent('myapp://cb')}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', apikey: backend.anonKey },
            body: JSON.stringify({ email: 'split@example.com' }),
          }
        )
      )
      const link = outbox[outbox.length - 1].text.match(/(https?:\S+verify\S+)/)?.[1]
      // The link has to come back to this server - the app cannot verify a token.
      expect(link).toContain('https://abc-db.example.dev/auth/v1/verify')

      // myapp:// is not allowed, so it falls back - to the app, not to this
      // server's root, which is the whole point of separating the two.
      const res = await backend.fetch(new Request(link!, { redirect: 'manual' }))
      expect(res.status).toBe(303)
      expect(res.headers.get('location')).toContain('https://abc-web.example.dev#access_token=')
    } finally {
      await backend.close()
    }
  })

  it('defaults the API URL to the site URL, so an unsplit deployment is unchanged', async () => {
    const outbox: MailMessage[] = []
    const backend = await createBackend({
      mailer: { send: async (m) => void outbox.push(m) },
      siteUrl: 'https://abc-db.example.dev',
      uriAllowList: [],
      host: '0.0.0.0',
      jwtSecret: 'test-secret-at-least-32-characters-long',
    })
    try {
      await backend.fetch(
        new Request(`https://abc-db.example.dev/auth/v1/signup`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', apikey: backend.anonKey },
          body: JSON.stringify({ email: 'unsplit@example.com', password: 'password123' }),
        })
      )
      await backend.fetch(
        new Request(`https://abc-db.example.dev/auth/v1/recover`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', apikey: backend.anonKey },
          body: JSON.stringify({ email: 'unsplit@example.com' }),
        })
      )
      const link = outbox[outbox.length - 1].text.match(/(https?:\S+verify\S+)/)?.[1]
      expect(link).toContain('https://abc-db.example.dev/auth/v1/verify')
    } finally {
      await backend.close()
    }
  })
})
