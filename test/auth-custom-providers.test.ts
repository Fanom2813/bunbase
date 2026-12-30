import { describe, expect, it } from 'bun:test'
import { createClient } from '@supabase/supabase-js'
import { testEngine } from './helpers.js'
import { createBackend } from '../src/index.js'
import { checkUrlSafe, publicFetch, setResolver } from '../src/auth/gotrue/safe-url.js'
import { privateHost } from '../src/net/address.js'

/** Custom OAuth2 / OIDC providers: /admin/custom-providers, then /authorize, /callback and signInWithIdToken. */
const BASE = 'http://localhost:54321'
const ISSUER = 'https://idp.example.com'
const b64u = (b: Uint8Array) => b.toBase64({ alphabet: 'base64url', omitPadding: true })
const enc = (o: unknown) => b64u(new TextEncoder().encode(JSON.stringify(o)))
const keys = (await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ['sign', 'verify'])) as CryptoKeyPair
const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }

async function idToken(claims: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000)
  const h = enc({ alg: 'RS256', kid: 'k1' })
  const p = enc({ iss: ISSUER, aud: 'cid', sub: 'u-1', email: 'oidc@example.com', email_verified: true, name: 'Ada', iat: now, exp: now + 600, ...claims })
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(`${h}.${p}`))
  return `${h}.${p}.${b64u(new Uint8Array(sig))}`
}

const seen: { token?: URLSearchParams; authorization?: string | null } = {}
const idpFetch: typeof fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof Request ? input.url : input.toString())
  const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { 'content-type': 'application/json' } })
  if (url.href === `${ISSUER}/.well-known/openid-configuration`) return json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, userinfo_endpoint: `${ISSUER}/userinfo`, jwks_uri: `${ISSUER}/jwks` })
  if (url.href === `${ISSUER}/jwks`) return json({ keys: [jwk] })
  if (url.href === 'https://kauth.kakao.com/.well-known/openid-configuration') return json({ issuer: 'https://kauth.kakao.com', jwks_uri: `${ISSUER}/jwks` })
  if (url.href === 'https://oauth.example.com/token') {
    seen.token = new URLSearchParams(String(init?.body))
    seen.authorization = new Headers(init?.headers).get('authorization')
    return json({ access_token: 'at-1', token_type: 'bearer' })
  }
  if (url.href === 'https://oauth.example.com/userinfo') return json({ id: 77, mail: 'mapped@example.com', email_verified: true, nick: 'ada' })
  throw new Error(`unexpected fetch ${url.href}`)
}

const boot = async (customOAuth: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
  const backend = await createBackend({ engine: await testEngine(), siteUrl: 'http://localhost:3000', oauthFetch: idpFetch, customOAuth, ...extra, authSettings: { autoconfirm: true } } as never)
  const call = (path: string, method = 'GET', body?: unknown) =>
    backend.fetch(new Request(`${BASE}/auth/v1/${path}`, { method, redirect: 'manual', headers: { 'content-type': 'application/json', apikey: backend.serviceRoleKey, authorization: `Bearer ${backend.serviceRoleKey}` }, body: body === undefined ? undefined : JSON.stringify(body) }))
  return { backend, call }
}

describe('custom providers admin API', () => {
  it('validates, creates, lists, updates and deletes', async () => {
    const strict = await boot()
    try {
      // https only, no loopback, by default
      const bad = await strict.call('admin/custom-providers', 'POST', { provider_type: 'oauth2', identifier: 'custom:a', name: 'A', client_id: 'x', client_secret: 's', authorization_url: 'https://127.0.0.1/a', token_url: 'https://x.com/t', userinfo_url: 'https://x.com/u' })
      expect(bad.status).toBe(400)
    } finally {
      await strict.backend.close()
    }
    const { backend, call } = await boot({ allowInsecureUrls: true })
    try {
      expect((await call('admin/custom-providers', 'POST', { provider_type: 'nope' })).status).toBe(400)
      expect(((await (await call('admin/custom-providers', 'POST', { provider_type: 'oidc', identifier: 'plain', name: 'A', client_id: 'x', client_secret: 's', issuer: ISSUER })).json()) as any).msg).toContain("'custom:' prefix")
      expect(((await (await call('admin/custom-providers', 'POST', { provider_type: 'oauth2', identifier: 'custom:a', name: 'A', client_id: 'x', client_secret: 's', authorization_url: 'https://x.com/a', token_url: 'https://x.com/t', userinfo_url: 'https://x.com/u', authorization_params: { state: 'x' } })).json()) as any).msg).toContain('reserved OAuth parameter: state')
      expect(((await (await call('admin/custom-providers', 'POST', { provider_type: 'oauth2', identifier: 'custom:a', name: 'A', client_id: 'x', client_secret: 's', authorization_url: 'https://x.com/a', token_url: 'https://x.com/t', userinfo_url: 'https://x.com/u', attribute_mapping: { role: 'x' } })).json()) as any).msg).toContain('protected system field: role')

      const made = await call('admin/custom-providers', 'POST', { provider_type: 'oidc', identifier: 'custom:idp', name: 'IdP', client_id: 'cid', client_secret: 'sec', issuer: ISSUER, scopes: ['email'] })
      expect(made.status).toBe(201)
      const body = (await made.json()) as any
      expect(body).toMatchObject({ provider_type: 'oidc', identifier: 'custom:idp', scopes: ['openid', 'email'], pkce_enabled: true, enabled: true, client_auth_method: 'client_secret', issuer: ISSUER })
      expect(body.client_secret).toBeUndefined()
      expect(body.discovery_document.jwks_uri).toBe(`${ISSUER}/jwks`)

      expect((await call('admin/custom-providers', 'POST', { provider_type: 'oidc', identifier: 'custom:idp', name: 'IdP', client_id: 'cid', client_secret: 'sec', issuer: ISSUER })).status).toBe(400)
      expect(((await (await call('admin/custom-providers?type=oauth2')).json()) as any).providers).toEqual([])
      expect(((await (await call('admin/custom-providers?type=oidc')).json()) as any).providers).toHaveLength(1)
      expect((await call('admin/custom-providers?type=x')).status).toBe(400)

      const put = await call('admin/custom-providers/custom:idp', 'PUT', { name: 'Renamed', enabled: false })
      expect(((await put.json()) as any)).toMatchObject({ name: 'Renamed', enabled: false })
      expect((await call('admin/custom-providers/idp')).status).toBe(400)
      expect((await call('admin/custom-providers/custom:missing')).status).toBe(404)
      expect(((await (await call('admin/custom-providers/custom:missing')).json()) as any).error_code).toBe('custom_provider_not_found')
      expect((await call('admin/custom-providers/custom:idp', 'DELETE')).status).toBe(204)
      expect((await call('admin/custom-providers/custom:idp')).status).toBe(404)
    } finally {
      await backend.close()
    }
  })
})

describe('signing in with a custom provider', () => {
  it('runs the OAuth2 flow with PKCE to the provider and an attribute mapping', async () => {
    const { backend, call } = await boot({ allowInsecureUrls: true })
    try {
      const made = await call('admin/custom-providers', 'POST', { provider_type: 'oauth2', identifier: 'custom:gh', name: 'GH', client_id: 'cid', client_secret: 'sec', authorization_url: 'https://oauth.example.com/authorize', token_url: 'https://oauth.example.com/token', userinfo_url: 'https://oauth.example.com/userinfo', scopes: ['read'], attribute_mapping: { sub: 'id', email: 'mail', preferred_username: 'nick' }, authorization_params: { prompt: 'consent' } })
      expect(made.status).toBe(201)
      expect(((await backend.db.query(`select client_secret from auth.custom_oauth_providers`)).rows[0] as any).client_secret).toContain('aes-gcm-hkdf')
      const auth = await backend.fetch(new Request(`${BASE}/auth/v1/authorize?provider=custom:gh&redirect_to=${encodeURIComponent('http://localhost:3000/done')}`, { redirect: 'manual' }))
      expect(auth.status).toBe(302)
      const loc = new URL(auth.headers.get('location')!)
      expect(`${loc.origin}${loc.pathname}`).toBe('https://oauth.example.com/authorize')
      expect(loc.searchParams.get('client_id')).toBe('cid')
      expect(loc.searchParams.get('scope')).toBe('read')
      expect(loc.searchParams.get('prompt')).toBe('consent')
      expect(loc.searchParams.get('code_challenge_method')).toBe('S256')
      const cb = await backend.fetch(new Request(`${loc.searchParams.get('redirect_uri')}?code=c1&state=${loc.searchParams.get('state')}`, { redirect: 'manual' }))
      expect(cb.status).toBe(302)
      const hash = new URLSearchParams(new URL(cb.headers.get('location')!).hash.slice(1))
      expect(hash.get('access_token')).toBeTruthy()
      // the verifier whose hash was sent went to the token endpoint
      const challenge = b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(seen.token!.get('code_verifier')!))))
      expect(challenge).toBe(loc.searchParams.get('code_challenge'))
      expect(seen.authorization).toBe(`Basic ${btoa('cid:sec')}`)
      const users = (await backend.db.query(`select email from auth.users`)).rows as { email: string }[]
      expect(users.map((u) => u.email)).toEqual(['mapped@example.com'])
      const ids = (await backend.db.query(`select provider, identity_data from auth.identities`)).rows as any[]
      expect(ids[0].provider).toBe('custom:gh')

      // disabled and unknown providers are refused
      await call('admin/custom-providers/custom:gh', 'PUT', { enabled: false })
      expect((await backend.fetch(new Request(`${BASE}/auth/v1/authorize?provider=custom:gh`, { redirect: 'manual' }))).status).toBe(400)
      expect((await backend.fetch(new Request(`${BASE}/auth/v1/authorize?provider=custom:none`, { redirect: 'manual' }))).status).toBe(400)
    } finally {
      await backend.close()
    }
  })

  it('takes an ID token from a custom OIDC provider (signInWithIdToken)', async () => {
    const { backend, call } = await boot({ allowInsecureUrls: true })
    try {
      await call('admin/custom-providers', 'POST', { provider_type: 'oidc', identifier: 'custom:idp', name: 'IdP', client_id: 'cid', client_secret: 'sec', issuer: ISSUER, acceptable_client_ids: ['other-aud'] })
      const c = createClient(BASE, backend.anonKey, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: ((i: any, init?: any) => backend.fetch(new Request(i, init))) as never } })
      const ok = await c.auth.signInWithIdToken({ provider: 'custom:idp' as never, token: await idToken({ aud: 'cid' }) })
      expect(ok.error).toBeNull()
      expect(ok.data.user?.email).toBe('oidc@example.com')
      expect(ok.data.user?.app_metadata.provider).toBe('custom:idp')
      // an acceptable_client_ids audience is fine too, a stranger is not
      expect((await c.auth.signInWithIdToken({ provider: 'custom:idp' as never, token: await idToken({ aud: 'other-aud', sub: 'u-2', email: 'two@example.com' }) })).error).toBeNull()
      const bad = await c.auth.signInWithIdToken({ provider: 'custom:idp' as never, token: await idToken({ aud: 'stranger' }) })
      expect(bad.error?.message).toContain('Unacceptable audience')
      const wrongIss = await c.auth.signInWithIdToken({ provider: 'custom:idp' as never, token: await idToken({ iss: 'https://evil.example.com' }) })
      expect(wrongIss.error?.message).toContain('Bad ID token')
      expect((await c.auth.signInWithIdToken({ provider: 'custom:missing' as never, token: await idToken() })).error?.message).toContain('not found')
    } finally {
      await backend.close()
    }
  })
})

describe('ID tokens from other OIDC issuers', () => {
  it('accepts Kakao tokens, and an allowed issuer in the issuer + client_id form', async () => {
    const { backend } = await boot({}, { oauthProviders: { kakao: { clientId: 'kk-client', clientSecret: 's', authorizeUrl: 'https://x/a', tokenUrl: 'https://x/t', userInfoUrl: 'https://x/u' } }, allowedIdTokenIssuers: { [ISSUER]: ['cid'] } })
    try {
      const c = createClient(BASE, backend.anonKey, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: ((i: any, init?: any) => backend.fetch(new Request(i, init))) as never } })
      const kk = await c.auth.signInWithIdToken({ provider: 'kakao' as never, token: await idToken({ iss: 'https://kauth.kakao.com', aud: 'kk-client', nickname: 'kk', email: 'kk@example.com' }) })
      expect(kk.error).toBeNull()
      expect(kk.data.user?.email).toBe('kk@example.com')
      expect(kk.data.user?.user_metadata.name).toBe('kk')
      const post = (body: unknown) => backend.fetch(new Request(`${BASE}/auth/v1/token?grant_type=id_token`, { method: 'POST', headers: { 'content-type': 'application/json', apikey: backend.anonKey }, body: JSON.stringify(body) }))
      const ok = await post({ id_token: await idToken({ sub: 'u-9', email: 'allowed@example.com' }), issuer: ISSUER, client_id: 'cid' })
      expect(ok.status).toBe(200)
      expect((await post({ id_token: await idToken(), issuer: 'https://unlisted.example.com', client_id: 'cid' })).status).toBe(400)
      expect((await post({ id_token: await idToken({ aud: 'x' }), issuer: ISSUER, client_id: 'cid' })).status).toBe(400)
      // a client_id the operator did not list is refused, even when the token's aud matches it
      expect((await post({ id_token: await idToken({ aud: 'attacker', sub: 'u-10' }), issuer: ISSUER, client_id: 'attacker' })).status).toBe(400)
    } finally {
      await backend.close()
    }
  })
})

describe('SSRF and verification guards', () => {
  it('refuses private, loopback and mapped hosts, and redirects', async () => {
    for (const h of ['localhost', 'localhost.', '127.0.0.1', '10.1.2.3', '169.254.169.254', '[::1]', '::ffff:127.0.0.1', '::ffff:7f00:1', 'fd00::1', 'fe80::1', 'a.internal', '100.64.0.1', '64:ff9b::7f00:1', '64:ff9b:1::1', '2002:7f00:1::1', '2001::1', '2001:db8::1', 'fec0::1', 'ff02::1', '192.0.2.1', '198.18.0.1', '240.0.0.1', '3fff::1', '::7f00:1']) expect(privateHost(h), h).toBe(true)
    for (const h of ['example.com', '8.8.8.8', '2606:4700:4700::1111', '2001:4860:4860::8888']) expect(privateHost(h), h).toBe(false)
    expect(await checkUrlSafe('http://example.com/x')).toBe('URL must use HTTPS')
    expect(await checkUrlSafe('https://[::ffff:127.0.0.1]/x')).toContain('private')
    expect(await checkUrlSafe('https://127.0.0.1.')).toContain('localhost')
    const redirecting: typeof fetch = async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } })
    await expect(publicFetch(redirecting, true)('https://x.example.com/t')).rejects.toThrow('redirect')
    await expect(publicFetch(redirecting, false)('https://127.0.0.1/t')).rejects.toThrow('refusing')
  })

  it('rejects a discovery document that points at private endpoints', async () => {
    const f: typeof fetch = async (u) => new Response(JSON.stringify(String(u).endsWith('openid-configuration') ? { issuer: 'https://8.8.8.8', authorization_endpoint: 'https://8.8.8.8/a', token_endpoint: 'https://127.0.0.1/t', jwks_uri: 'https://8.8.8.8/j' } : {}), { headers: { 'content-type': 'application/json' } })
    const backend = await createBackend({ engine: await testEngine(), siteUrl: 'http://localhost:3000', oauthFetch: f } as never)
    try {
      const r = await backend.fetch(new Request(`${BASE}/auth/v1/admin/custom-providers`, { method: 'POST', headers: { 'content-type': 'application/json', apikey: backend.serviceRoleKey, authorization: `Bearer ${backend.serviceRoleKey}` }, body: JSON.stringify({ provider_type: 'oidc', identifier: 'custom:ssrf', name: 'x', client_id: 'c', client_secret: 's', issuer: 'https://8.8.8.8' }) }))
      expect(r.status).toBe(400)
      expect(((await r.json()) as any).msg).toContain('localhost')
    } finally {
      await backend.close()
    }
  })

  it('connects to the validated address, keeping the hostname for Host and TLS, and refuses a rebinding answer', async () => {
    const calls: { url: string; init: any }[] = []
    const base: typeof fetch = (async (u: string, init: any) => (calls.push({ url: String(u), init }), new Response('{}'))) as never
    try {
      setResolver(async () => [{ address: '93.184.216.34', family: 4 }])
      await publicFetch(base, false)('https://idp.example.test/token?x=1', { method: 'POST', body: 'a=b' })
      expect(calls[0].url).toBe('https://93.184.216.34/token?x=1')
      expect(new Headers(calls[0].init.headers).get('host')).toBe('idp.example.test')
      expect(calls[0].init.tls.serverName).toBe('idp.example.test')
      expect(calls[0].init.redirect).toBe('manual')
      // one private address among the answers refuses the lot, and nothing is requested
      calls.length = 0
      setResolver(async () => [{ address: '93.184.216.34', family: 4 }, { address: '64:ff9b::7f00:1', family: 6 }])
      await expect(publicFetch(base, false)('https://idp.example.test/token')).rejects.toThrow('private')
      expect(calls).toHaveLength(0)
    } finally {
      setResolver(null)
    }
  })
})
