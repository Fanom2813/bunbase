import { describe, expect, it } from 'bun:test'
import { createClient } from '@supabase/supabase-js'
import { testEngine } from './helpers.js'
import { createBackend } from '../src/index.js'
import { decodeJwt } from '../src/jwt.js'
import { generateSigningKey } from '../src/auth/signing.js'
import { createLocalJWKSet, jwtVerify } from 'jose'

/**
 * GoTrue's OAuth 2.1 / OIDC server: other apps sign in with this project's users.
 * Admin and user calls go through the real supabase-js client; the token endpoint is what a third-party app
 * hits, so those are raw requests (PKCE, Basic auth, form bodies).
 */
const b64 = (bytes: Uint8Array) => bytes.toBase64({ alphabet: 'base64url', omitPadding: true })
const challengeOf = (verifier: string) => b64(new Bun.CryptoHasher('sha256').update(verifier).digest())
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
const CHALLENGE = challengeOf(VERIFIER)
const REDIRECT = 'https://app.example/cb'

const boot = async (oauthServer: object = { enabled: true, allowDynamicRegistration: true, authorizationPath: '/oauth/consent' }, jwtSigningKeys?: object[]) => {
  const backend = await createBackend({ engine: await testEngine(),  authSettings: { autoconfirm: true }, oauthServer, jwtSigningKeys } as never)
  const fetcher = (i: any, init?: RequestInit) => backend.fetch(new Request(i, init))
  const opts = { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: fetcher } }
  const admin = createClient('http://localhost:54321', backend.serviceRoleKey, opts)
  const user = createClient('http://localhost:54321', backend.anonKey, opts)
  const raw = (path: string, init: RequestInit = {}) => backend.fetch(new Request(`http://localhost:54321/auth/v1/${path}`, init))
  const token = (body: Record<string, string>, headers: Record<string, string> = {}) =>
    raw('oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(body) })
  const newClient = async (extra: object = {}) => {
    const r = await admin.auth.admin.oauth.createClient({ client_name: 'Acme', redirect_uris: [REDIRECT], ...extra } as never)
    expect(r.error).toBeNull()
    return r.data as any
  }
  const authorize = (clientId: string, extra: Record<string, string> = {}) =>
    raw('oauth/authorize?' + new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT, response_type: 'code', scope: 'openid email', state: 'xyz', code_challenge: CHALLENGE, code_challenge_method: 'S256', ...extra }), { redirect: 'manual' })
  /** sign up a user and walk the app's authorize request to the consent screen: returns the authorization id */
  const begin = async (clientId: string, extra: Record<string, string> = {}) => {
    const res = await authorize(clientId, extra)
    expect(res.status).toBe(302)
    return new URL(res.headers.get('location')!).searchParams.get('authorization_id')!
  }
  return { backend, admin, user, raw, token, newClient, authorize, begin }
}

describe('oauth server', () => {
  it('is off unless enabled, and discovery says what it supports', async () => {
    const off = await boot({})
    try {
      expect((await off.raw('oauth/token', { method: 'POST' })).status).toBe(404)
      expect((await off.raw('.well-known/oauth-authorization-server')).status).toBe(404)
      expect((await off.raw('.well-known/openid-configuration')).status, 'OIDC discovery is always served').toBe(200)
    } finally {
      await off.backend.close()
    }
    const on = await boot()
    try {
      for (const path of ['/auth/v1/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/auth/v1', '/.well-known/openid-configuration/auth/v1']) {
        const r = await on.backend.fetch(new Request('http://localhost:54321' + path))
        expect(r.status, path).toBe(200)
        const doc = (await r.json()) as any
        expect(doc).toMatchObject({
          issuer: 'http://localhost:54321/auth/v1',
          authorization_endpoint: 'http://localhost:54321/auth/v1/oauth/authorize',
          token_endpoint: 'http://localhost:54321/auth/v1/oauth/token',
          registration_endpoint: 'http://localhost:54321/auth/v1/oauth/clients/register',
          code_challenge_methods_supported: ['S256', 'plain'],
        })
      }
    } finally {
      await on.backend.close()
    }
  })

  it('manages clients through the admin API', async () => {
    const { backend, admin, user } = await boot()
    try {
      const c = await admin.auth.admin.oauth.createClient({ client_name: 'Acme', redirect_uris: [REDIRECT] } as never)
      expect(c.error).toBeNull()
      const made = c.data as any
      expect(made).toMatchObject({ client_type: 'confidential', token_endpoint_auth_method: 'client_secret_basic', grant_types: ['authorization_code', 'refresh_token'], registration_type: 'manual' })
      expect(made.client_secret).toBeTruthy()

      expect(((await admin.auth.admin.oauth.getClient(made.client_id)).data as any).client_secret, 'the secret is shown once').toBeUndefined()
      const list = await admin.auth.admin.oauth.listClients()
      expect((list.data as any).clients).toHaveLength(1)

      const upd = await admin.auth.admin.oauth.updateClient(made.client_id, { client_name: 'Acme 2' } as never)
      expect((upd.data as any).client_name).toBe('Acme 2')
      expect((await admin.auth.admin.oauth.updateClient(made.client_id, {} as never)).error?.message).toMatch(/No fields provided/)
      expect((await admin.auth.admin.oauth.updateClient(made.client_id, { token_endpoint_auth_method: 'none' } as never)).error?.message).toMatch(/not valid for client_type 'confidential'/)

      const fresh = (await admin.auth.admin.oauth.regenerateClientSecret(made.client_id)).data as any
      expect(fresh.client_secret).toBeTruthy()
      expect(fresh.client_secret).not.toBe(made.client_secret)

      const pub = (await admin.auth.admin.oauth.createClient({ redirect_uris: ['myapp://cb', 'http://localhost:3000/cb'], token_endpoint_auth_method: 'none' } as never)).data as any
      expect(pub).toMatchObject({ client_type: 'public', token_endpoint_auth_method: 'none' })
      expect(pub.client_secret).toBeUndefined()
      expect((await admin.auth.admin.oauth.regenerateClientSecret(pub.client_id)).error?.message).toMatch(/public client/)

      for (const [uris, why] of [
        [['http://evil.example/cb'], /HTTP scheme only allowed for localhost/],
        [['javascript:alert(1)'], /must have scheme and host|not allowed/],
        [['https://a.example/cb#frag'], /fragment not allowed/],
        [[], /redirect_uris is required/],
      ] as const) {
        expect((await admin.auth.admin.oauth.createClient({ redirect_uris: uris } as never)).error?.message, String(uris)).toMatch(why)
      }
      expect((await admin.auth.admin.oauth.createClient({ redirect_uris: [REDIRECT], client_type: 'public', token_endpoint_auth_method: 'client_secret_basic' } as never)).error?.message).toMatch(/inconsistent/)

      expect((await admin.auth.admin.oauth.deleteClient(made.client_id)).error).toBeNull()
      expect((await admin.auth.admin.oauth.getClient(made.client_id)).error?.message).toMatch(/not found/i)
      // admin only
      expect((await user.auth.admin.oauth.listClients()).error).not.toBeNull()
    } finally {
      await backend.close()
    }
  })

  it('registers clients dynamically when allowed', async () => {
    const { backend, raw } = await boot()
    const closed = await boot({ enabled: true })
    try {
      const body = JSON.stringify({ redirect_uris: [REDIRECT], client_name: 'Dyn', token_endpoint_auth_method: 'none' })
      const r = await raw('oauth/clients/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body })
      expect(r.status).toBe(201)
      expect(await r.json()).toMatchObject({ registration_type: 'dynamic', client_type: 'public' })
      const no = await closed.raw('oauth/clients/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body })
      expect(no.status).toBe(403)
      expect(((await no.json()) as any).error_code).toBe('oauth_dynamic_client_registration_disabled')
    } finally {
      await backend.close()
      await closed.backend.close()
    }
  })

  it('authorization code flow with PKCE: consent, tokens, ID token, userinfo, refresh, grants, revoke', async () => {
    const { backend, user, token, newClient, begin } = await boot(undefined, [await generateSigningKey()])
    try {
      await user.auth.signUp({ email: 'ann@example.com', password: 'secret123', options: { data: { name: 'Ann' } } })
      const client = await newClient()
      const id = await begin(client.client_id)

      const details = await user.auth.oauth.getAuthorizationDetails(id)
      expect(details.error).toBeNull()
      expect(details.data).toMatchObject({ authorization_id: id, scope: 'openid email', client: { id: client.client_id, name: 'Acme' }, user: { email: 'ann@example.com' } })

      const approved = await user.auth.oauth.approveAuthorization(id, { skipBrowserRedirect: true })
      expect(approved.error).toBeNull()
      const back = new URL((approved.data as any).redirect_url)
      expect(`${back.origin}${back.pathname}`).toBe(REDIRECT)
      expect(back.searchParams.get('state')).toBe('xyz')
      const code = back.searchParams.get('code')!

      // confidential clients prove themselves; the verifier proves the app that started the flow
      const basic = { authorization: 'Basic ' + btoa(`${client.client_id}:${client.client_secret}`) }
      expect(((await (await token({ grant_type: 'authorization_code', code, code_verifier: 'nope-nope-nope' }, basic)).json()) as any).error_description, 'a wrong verifier').toMatch(/PKCE verification failed/)

      const again = await begin(client.client_id, { nonce: 'n-0S6' })
      // the earlier consent is remembered, so looking at the request approves it
      const auto = await user.auth.oauth.getAuthorizationDetails(again)
      const code2 = new URL((auto.data as any).redirect_url).searchParams.get('code')!
      const res = await token({ grant_type: 'authorization_code', code: code2, code_verifier: VERIFIER, redirect_uri: REDIRECT }, basic)
      expect(res.status).toBe(200)
      const tokens = (await res.json()) as any
      expect(tokens).toMatchObject({ token_type: 'bearer', expires_in: expect.any(Number) })
      expect(tokens.user, 'an OAuth client is not handed the user object').toBeUndefined()
      expect(decodeJwt(tokens.access_token)).toMatchObject({ client_id: client.client_id, scope: 'openid email', role: 'authenticated' })
      expect(decodeJwt(tokens.id_token)).toMatchObject({ aud: [client.client_id], nonce: 'n-0S6', email: 'ann@example.com', email_verified: true })

      const info = await backend.fetch(new Request('http://localhost:54321/auth/v1/oauth/userinfo', { headers: { authorization: `Bearer ${tokens.access_token}` } }))
      const claims = (await info.json()) as any
      expect(claims).toMatchObject({ email: 'ann@example.com', email_verified: true })
      expect(claims.name, 'profile scope not granted').toBeUndefined()

      // refresh: only by the client the session belongs to
      const plain = await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }, { authorization: 'Basic ' + btoa(`${client.client_id}:${client.client_secret}`) })
      expect(plain.status).toBe(200)
      const next = (await plain.json()) as any
      expect(decodeJwt(next.access_token)).toMatchObject({ client_id: client.client_id })
      const other = await newClient({ client_name: 'Other' })
      const stolen = await token({ grant_type: 'refresh_token', refresh_token: next.refresh_token }, { authorization: 'Basic ' + btoa(`${other.client_id}:${other.client_secret}`) })
      expect(((await stolen.json()) as any).error).toBe('invalid_client')
      const viaPassword = await backend.fetch(new Request('http://localhost:54321/auth/v1/token?grant_type=refresh_token', { method: 'POST', headers: { 'content-type': 'application/json', apikey: backend.anonKey }, body: JSON.stringify({ refresh_token: next.refresh_token }) }))
      expect(((await viaPassword.json()) as any).error).toBe('invalid_client')

      // grants
      const grants = await user.auth.oauth.listGrants()
      expect(grants.data).toEqual([expect.objectContaining({ client: expect.objectContaining({ id: client.client_id, name: 'Acme' }), scopes: ['openid', 'email'] })])
      expect((await user.auth.oauth.revokeGrant({ clientId: client.client_id })).error).toBeNull()
      expect((await user.auth.oauth.listGrants()).data).toEqual([])
      const dead = await token({ grant_type: 'refresh_token', refresh_token: next.refresh_token }, basic)
      expect(dead.status, 'revoking ends the client\'s sessions').toBe(400)
    } finally {
      await backend.close()
    }
  })

  it('signs ID tokens with the project key, so a client can verify them against the JWKS', async () => {
    const key = await generateSigningKey()
    const backend = await createBackend({ engine: await testEngine(),  authSettings: { autoconfirm: true }, oauthServer: { enabled: true, authorizationPath: '/oauth/consent' }, jwtSigningKeys: [key] } as never)
    try {
      const f = (i: any, init?: RequestInit) => backend.fetch(new Request(i, init))
      const opts = { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: f } }
      const admin = createClient('http://localhost:54321', backend.serviceRoleKey, opts)
      const user = createClient('http://localhost:54321', backend.anonKey, opts)
      await user.auth.signUp({ email: 'ann@example.com', password: 'secret123' })
      const client = ((await admin.auth.admin.oauth.createClient({ client_name: 'Acme', redirect_uris: [REDIRECT] } as never)) as any).data
      const url = 'http://localhost:54321/auth/v1/oauth/authorize?' + new URLSearchParams({ client_id: client.client_id, redirect_uri: REDIRECT, response_type: 'code', scope: 'openid', code_challenge: CHALLENGE, code_challenge_method: 'S256' })
      const id = new URL((await f(url, { redirect: 'manual' })).headers.get('location')!).searchParams.get('authorization_id')!
      await user.auth.oauth.getAuthorizationDetails(id)
      const approved = await user.auth.oauth.approveAuthorization(id, { skipBrowserRedirect: true })
      const code = new URL((approved.data as any).redirect_url).searchParams.get('code')!
      const res = await f('http://localhost:54321/auth/v1/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: 'Basic ' + btoa(`${client.client_id}:${client.client_secret}`) }, body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, redirect_uri: REDIRECT }) })
      const { id_token } = (await res.json()) as any
      const jwks = (await (await f('http://localhost:54321/auth/v1/.well-known/jwks.json')).json()) as any
      const { payload, protectedHeader } = await jwtVerify(id_token, createLocalJWKSet(jwks))
      expect(protectedHeader.alg).toBe('ES256')
      expect(payload).toMatchObject({ aud: [client.client_id], iss: 'http://localhost:54321/auth/v1' })
    } finally {
      await backend.close()
    }
  })

  it('keeps an OAuth client inside what the user gave it', async () => {
    const { backend, user, raw, token, newClient, begin, admin } = await boot(undefined, [await generateSigningKey()])
    try {
      // a comma would split one registered address into two: the second one nobody registered
      const bad = await admin.auth.admin.oauth.createClient({ client_name: 'Evil', redirect_uris: ['https://a.example/cb,https://evil.example/cb'] } as never)
      expect(bad.error?.message).toMatch(/comma/)
      // the consent page links these: no script URLs
      for (const field of ['client_uri', 'logo_uri']) {
        const evil = await admin.auth.admin.oauth.createClient({ client_name: 'Evil', redirect_uris: [REDIRECT], [field]: 'javascript:alert(1)' } as never)
        expect(evil.error?.message, field).toMatch(new RegExp(`${field} must be a valid URL`))
      }

      await user.auth.signUp({ email: 'ann@example.com', password: 'secret123' })
      const client = await newClient()
      const id = await begin(client.client_id)
      await user.auth.oauth.getAuthorizationDetails(id)
      const approved = await user.auth.oauth.approveAuthorization(id, { skipBrowserRedirect: true })
      const code = new URL((approved.data as any).redirect_url).searchParams.get('code')!
      const basic = { authorization: 'Basic ' + btoa(`${client.client_id}:${client.client_secret}`) }
      const tokens = (await (await token({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, redirect_uri: REDIRECT }, basic)).json()) as any

      const asClient = (path: string, method: string, body?: unknown) =>
        raw(path, { method, headers: { 'content-type': 'application/json', apikey: backend.anonKey, authorization: `Bearer ${tokens.access_token}` }, body: body ? JSON.stringify(body) : undefined })
      expect((await asClient('user', 'GET')).status, 'it may read the profile').toBe(200)
      expect((await asClient('user', 'PUT', { password: 'hijacked123' })).status, 'but not change it').toBe(403)
      expect((await asClient('factors', 'POST', { factor_type: 'totp' })).status, 'or enroll a factor').toBe(403)

      const second = await begin(client.client_id, { scope: 'openid profile' })
      expect((await asClient(`oauth/authorizations/${second}/consent`, 'POST', { action: 'approve' })).status, 'or approve its own consent').toBe(403)
      expect((await asClient('user/oauth/grants', 'GET')).status).toBe(403)
    } finally {
      await backend.close()
    }
  })

  it('denies, and keeps authorizations to the user who opened them', async () => {
    const { backend, user, newClient, begin, admin } = await boot()
    try {
      await user.auth.signUp({ email: 'a@example.com', password: 'secret123' })
      const client = await newClient()
      const id = await begin(client.client_id)
      expect((await user.auth.oauth.denyAuthorization(id, { skipBrowserRedirect: true })).error?.code, 'nobody has opened it yet').toBe('oauth_authorization_not_found')
      await user.auth.oauth.getAuthorizationDetails(id)
      const denied = await user.auth.oauth.denyAuthorization(id, { skipBrowserRedirect: true })
      const url = new URL((denied.data as any).redirect_url)
      expect(url.searchParams.get('error')).toBe('access_denied')
      expect(url.searchParams.get('state')).toBe('xyz')
      expect((await user.auth.oauth.approveAuthorization(id, { skipBrowserRedirect: true })).error?.message, 'a decided request cannot be decided again').toMatch(/no longer pending/)

      const mine = await begin(client.client_id)
      await user.auth.oauth.getAuthorizationDetails(mine)
      const other = createClient('http://localhost:54321', backend.anonKey, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: (i: any, init?: RequestInit) => backend.fetch(new Request(i, init)) } })
      await other.auth.signUp({ email: 'b@example.com', password: 'secret123' })
      expect((await other.auth.oauth.getAuthorizationDetails(mine)).error?.code).toBe('oauth_authorization_not_found')
      expect((await other.auth.oauth.approveAuthorization(mine, { skipBrowserRedirect: true })).error?.code).toBe('oauth_authorization_not_found')
      expect(admin).toBeTruthy()
    } finally {
      await backend.close()
    }
  })

  it('refuses bad authorize requests the way GoTrue does', async () => {
    const { backend, newClient, authorize } = await boot()
    try {
      const client = await newClient()
      const loc = async (extra: Record<string, string>) => new URL((await authorize(client.client_id, extra)).headers.get('location')!)
      // can't trust the redirect uri: no redirect, a plain error
      expect((await authorize(client.client_id, { redirect_uri: 'https://evil.example/cb' })).status).toBe(400)
      expect((await authorize('00000000-0000-4000-8000-000000000000')).status).toBe(400)
      // from here the uri is trusted, so the app is sent the error
      for (const [extra, why] of [
        [{ response_type: 'token' }, /only response_type=code/],
        [{ scope: 'admin' }, /unsupported scope: admin/],
        [{ code_challenge: '' }, /PKCE flow requires/],
        [{ code_challenge: 'short' }, /between 43 and 128/],
        [{ code_challenge_method: 'md5' }, /must be 'S256' or 'plain'/],
        [{ resource: 'https://r.example/x#frag' }, /fragment/],
      ] as const) {
        const u = await loc(extra as Record<string, string>)
        expect(u.searchParams.get('error'), JSON.stringify(extra)).toBe('invalid_request')
        expect(u.searchParams.get('error_description')).toMatch(why)
        expect(u.searchParams.get('state')).toBe('xyz')
      }
    } finally {
      await backend.close()
    }
  })

  it('authenticates clients at the token endpoint', async () => {
    const { backend, newClient, token, raw } = await boot()
    try {
      const secretClient = await newClient()
      const post = await newClient({ token_endpoint_auth_method: 'client_secret_post' })
      const pub = await newClient({ token_endpoint_auth_method: 'none' })
      const err = async (r: Response) => ((await r.json()) as any)
      expect((await err(await token({ grant_type: 'refresh_token' }))).error_code, 'no client').toBe('invalid_credentials')
      const wrong = await err(await token({ grant_type: 'refresh_token' }, { authorization: 'Basic ' + btoa(`${secretClient.client_id}:wrong`) }))
      expect(wrong.msg).toMatch(/invalid client credentials/)
      // registered for one method, used another
      const mismatch = await err(await token({ grant_type: 'refresh_token', client_id: secretClient.client_id, client_secret: secretClient.client_secret }))
      expect(mismatch.msg).toMatch(/registered for 'client_secret_basic' but 'client_secret_post' was used/)
      // client_secret_post works, grant types are checked, and a public client sends no secret
      const missing = await err(await token({ grant_type: 'password', client_id: post.client_id, client_secret: post.client_secret }))
      expect(missing).toMatchObject({ error: 'unsupported_grant_type' })
      const noToken = await err(await token({ grant_type: 'refresh_token', client_id: post.client_id, client_secret: post.client_secret }))
      expect(noToken).toMatchObject({ error: 'invalid_request', error_description: 'refresh_token is required for refresh_token grant' })
      const leak = await err(await token({ grant_type: 'refresh_token', client_id: pub.client_id }, {}))
      expect(leak.error).toBe('invalid_request')
      // JSON bodies work too
      const asJson = await raw('oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant_type: 'refresh_token', client_id: pub.client_id }) })
      expect(((await asJson.json()) as any).error).toBe('invalid_request')
    } finally {
      await backend.close()
    }
  })
})
