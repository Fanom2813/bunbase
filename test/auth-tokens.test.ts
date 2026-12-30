import { describe, expect, it } from 'bun:test'
import { createClient } from '@supabase/supabase-js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { keccak_256 } from '@noble/hashes/sha3.js'
import { testEngine } from './helpers.js'
import { createBackend, decodeJwt, generateSigningKey, verifyJwt, type BackendConfig } from '../src/index.js'

/**
 * Asymmetric signing + JWKS, the custom access token hook and wallet sign-in, driven by the real supabase-js client
 * so the wire shapes are the ones apps see.
 */
const boot = async (config: Partial<BackendConfig> = {}) => {
  const backend = await createBackend({ engine: await testEngine(),  authSettings: { autoconfirm: true }, ...config })
  const client = () =>
    createClient('http://localhost:54321', backend.anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: (i, init) => backend.fetch(new Request(i as any, init)) },
    })
  return { backend, client }
}
const header = (jwt: string) => JSON.parse(atob(jwt.split('.')[0].replace(/-/g, '+').replace(/_/g, '/')))
const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')

describe('asymmetric signing and JWKS', () => {
  it('signs ES256, serves public keys, and getClaims() verifies offline', async () => {
    const key = await generateSigningKey()
    const { backend, client } = await boot({ jwtSigningKeys: [key] })
    try {
      const c = client()
      const { data, error } = await c.auth.signUp({ email: 'a@example.com', password: 'secret123' })
      expect(error).toBeNull()
      const token = data.session!.access_token
      expect(header(token)).toMatchObject({ alg: 'ES256', kid: key.kid, typ: 'JWT' })

      const jwks = (await (await backend.fetch(new Request('http://localhost:54321/auth/v1/.well-known/jwks.json'))).json()) as { keys: Record<string, unknown>[] }
      expect(jwks.keys).toHaveLength(1)
      expect(jwks.keys[0]).toMatchObject({ kty: 'EC', crv: 'P-256', alg: 'ES256', kid: key.kid, key_ops: ['verify'] })
      expect(jwks.keys[0].d, 'no private part is ever served').toBeUndefined()

      const claims = await c.auth.getClaims()
      expect(claims.error).toBeNull()
      expect(claims.data?.claims.email).toBe('a@example.com')
      expect(claims.data?.header.alg).toBe('ES256')
      // the server accepts it everywhere a token is checked, and the HS256 API keys still work
      expect((await c.auth.getUser()).data.user?.email).toBe('a@example.com')
      expect((await backend.fetch(new Request('http://localhost:54321/rest/v1/none', { headers: { apikey: backend.anonKey, authorization: `Bearer ${token}` } }))).status).toBe(404)
    } finally {
      await backend.close()
    }
  })

  it("loads a key file the way Supabase's CLI writes it (RS256, key_ops sign and verify)", async () => {
    const key = { ...(await generateSigningKey('RS256')), key_ops: ['sign', 'verify'] }
    const { backend, client } = await boot({ jwtSigningKeys: [key] })
    try {
      const { data, error } = await client().auth.signUp({ email: 'rsa@example.com', password: 'secret123' })
      expect(error).toBeNull()
      expect(header(data.session!.access_token)).toMatchObject({ alg: 'RS256', kid: key.kid })
      const jwks = (await (await backend.fetch(new Request('http://localhost:54321/auth/v1/.well-known/jwks.json'))).json()) as any
      expect(jwks.keys[0]).toMatchObject({ kty: 'RSA', key_ops: ['verify'] })
      expect(jwks.keys[0].d, 'no private part').toBeUndefined()
      expect((await client().auth.getClaims(data.session!.access_token)).error).toBeNull()
    } finally {
      await backend.close()
    }
  })

  it('refuses a token that picks its own algorithm or key', async () => {
    const key = await generateSigningKey()
    const { backend, client } = await boot({ jwtSigningKeys: [key] })
    try {
      const { data } = await client().auth.signUp({ email: 'b@example.com', password: 'secret123' })
      const [h, p, s] = data.session!.access_token.split('.')
      const secret = 'super-secret-jwt-token-with-at-least-32-characters-long'
      expect(await verifyJwt(`${h}.${p}.${s}`, secret), 'the control: a good token verifies').not.toBeNull()
      const claims = JSON.parse(Buffer.from(p, 'base64url').toString())
      expect(await verifyJwt(`${b64url({ alg: 'none', typ: 'JWT' })}.${p}.`, secret)).toBeNull()
      expect(await verifyJwt(`${b64url({ alg: 'ES256', kid: 'other', typ: 'JWT' })}.${p}.${s}`, secret)).toBeNull()
      expect(await verifyJwt(`${b64url({ alg: 'ES384', kid: key.kid, typ: 'JWT' })}.${p}.${s}`, secret)).toBeNull()
      expect(await verifyJwt(`${h}.${Buffer.from(JSON.stringify({ ...claims, role: 'service_role' })).toString('base64url')}.${s}`, secret), 'tampered payload').toBeNull()
    } finally {
      await backend.close()
    }
  })

  it('keeps HS256 and an empty JWKS when no key is configured, and stays fast', async () => {
    const { backend, client } = await boot()
    try {
      const { data } = await client().auth.signUp({ email: 'c@example.com', password: 'secret123' })
      expect(header(data.session!.access_token).alg).toBe('HS256')
      expect(await (await backend.fetch(new Request('http://localhost:54321/auth/v1/.well-known/jwks.json'))).json()).toEqual({ keys: [] })
    } finally {
      await backend.close()
    }
    // signing and (uncached) verifying one token: jose on Bun is well under a millisecond
    const key = await generateSigningKey()
    const { backend: es } = await boot({ jwtSigningKeys: [key], jwtSecret: 'timing-secret-timing-secret-timing-secret' })
    try {
      const { signToken } = await import('../src/jwt.js')
      const secret = 'timing-secret-timing-secret-timing-secret'
      const n = 300
      const t0 = performance.now()
      const tokens: string[] = []
      for (let i = 0; i < n; i++) tokens.push(await signToken({ secret, keys: [key] }, { sub: 'u', iat: i, exp: 4102444800 }))
      const t1 = performance.now()
      for (const t of tokens) expect(await verifyJwt(t, secret)).not.toBeNull()
      const t2 = performance.now()
      expect((t1 - t0) / n, 'sign ms').toBeLessThan(2)
      expect((t2 - t1) / n, 'verify ms').toBeLessThan(2)
    } finally {
      await es.close()
    }
  })
})

describe('custom access token hook', () => {
  it('a function can add claims, sees the method, and cannot drop required ones', async () => {
    const seen: { method: string; user_id: string }[] = []
    let drop = false
    const { backend, client } = await boot({
      customAccessTokenHook: ({ claims, user_id, authentication_method }) => {
        seen.push({ method: authentication_method, user_id })
        if (drop) {
          const { sub, ...rest } = claims
          return { claims: rest }
        }
        return { claims: { ...claims, user_role: 'editor', app_metadata: { ...(claims.app_metadata as object), tier: 'pro' } } }
      },
    })
    try {
      const c = client()
      const { data, error } = await c.auth.signUp({ email: 'h@example.com', password: 'secret123' })
      expect(error).toBeNull()
      expect(decodeJwt(data.session!.access_token)).toMatchObject({ user_role: 'editor', app_metadata: { tier: 'pro' }, email: 'h@example.com' })
      const refreshed = await c.auth.refreshSession()
      expect(decodeJwt(refreshed.data.session!.access_token)).toMatchObject({ user_role: 'editor' })
      expect(seen.map((s) => s.method)).toEqual(['password', 'token_refresh'])

      drop = true
      const bad = await backend.fetch(new Request('http://localhost:54321/auth/v1/token?grant_type=password', { method: 'POST', headers: { 'content-type': 'application/json', apikey: backend.anonKey }, body: JSON.stringify({ email: 'h@example.com', password: 'secret123' }) }))
      expect(bad.status).toBe(500)
      expect(((await bad.json()) as { msg: string }).msg).toContain('sub is required')
    } finally {
      await backend.close()
    }
  })

  it('an https hook is signed and its refusal comes back with its own status', async () => {
    const calls: { headers: Headers; body: any }[] = []
    let refuse = false
    const hookFetch = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string)
      calls.push({ headers: new Headers(init.headers), body })
      if (refuse) return Response.json({ error: { http_code: 403, message: 'not today' } })
      return Response.json({ claims: { ...body.claims, via: 'http' } })
    }) as typeof fetch
    const { backend, client } = await boot({
      customAccessTokenHook: { uri: 'https://hook.example/token', secret: `v1,whsec_${Buffer.from('k'.repeat(24)).toString('base64')}` },
      hookFetch,
    })
    try {
      const c = client()
      const ok = await c.auth.signUp({ email: 'w@example.com', password: 'secret123' })
      expect(decodeJwt(ok.data.session!.access_token)).toMatchObject({ via: 'http' })
      expect(calls[0].headers.get('webhook-signature')).toMatch(/^v1,/)
      expect(calls[0].body).toMatchObject({ user_id: ok.data.user!.id, authentication_method: 'password' })
      refuse = true
      const no = await c.auth.signInWithPassword({ email: 'w@example.com', password: 'secret123' })
      expect(no.error?.status).toBe(403)
      expect(no.error?.message).toBe('not today')
    } finally {
      await backend.close()
    }
  })

  // PGlite cannot interrupt a running statement; the database cancelling it is the real-Postgres path
  it.skipIf(process.env.BUNBASE_TEST_ENGINE !== 'native')('cancels a Postgres hook that runs too long, in the database', async () => {
    const { backend } = await boot({ customAccessTokenHook: { uri: 'pg-functions://postgres/public/slow_claim' } })
    try {
      await backend.db.query(`create function public.slow_claim(event jsonb) returns jsonb language plpgsql as $$
        begin perform pg_sleep(10); return jsonb_build_object('claims', event->'claims'); end $$`)
      const t = performance.now()
      const res = await backend.fetch(new Request('http://localhost/auth/v1/signup', { method: 'POST', headers: { apikey: backend.anonKey, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'slow@example.com', password: 'secret123' }) }))
      // (GoTrue has hook_timeout for hooks over HTTP only)
      expect([res.status, await res.json()]).toEqual([500, expect.objectContaining({ error_code: 'unexpected_failure', msg: 'Error running hook: customize-access-token' })])
      expect(performance.now() - t, 'answered at the limit, not after the function finished').toBeLessThan(6000)
      await Bun.sleep(300)
      const left = await backend.db.query(`select count(*)::int n from pg_stat_activity where query like '%slow_claim%' and state = 'active' and pid <> pg_backend_pid()`)
      expect((left.rows[0] as any).n, 'nothing keeps running behind the answer').toBe(0)
    } finally {
      await backend.close()
    }
  })

  it('a Postgres function hook (pg-functions://) runs in the database', async () => {
    const { backend, client } = await boot({ customAccessTokenHook: { uri: 'pg-functions://postgres/public/add_claim' } })
    try {
      await backend.db.query(`create function public.add_claim(event jsonb) returns jsonb language plpgsql as $$
        begin return jsonb_build_object('claims', (event->'claims') || jsonb_build_object('from_pg', event->>'authentication_method')); end $$`)
      const { data, error } = await client().auth.signUp({ email: 'p@example.com', password: 'secret123' })
      expect(error).toBeNull()
      expect(decodeJwt(data.session!.access_token)).toMatchObject({ from_pg: 'password' })
    } finally {
      await backend.close()
    }
  })
})

// ── wallets ─────────────────────────────────────────────────────────────

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function toBase58(bytes: Uint8Array): string {
  let n = BigInt('0x' + bytes.toHex())
  let out = ''
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n }
  return '1'.repeat(bytes.findIndex((b) => b !== 0) < 0 ? bytes.length : bytes.findIndex((b) => b !== 0)) + out
}

function ethereumWallet() {
  const sk = secp256k1.utils.randomSecretKey()
  const address = '0x' + keccak_256(secp256k1.Point.fromBytes(secp256k1.getPublicKey(sk)).toBytes(false).subarray(1)).subarray(12).toHex()
  const sign = (message: string) => {
    const m = new TextEncoder().encode(message)
    const hash = keccak_256(new Uint8Array([...new TextEncoder().encode(`\x19Ethereum Signed Message:\n${m.length}`), ...m]))
    const r = secp256k1.sign(hash, sk, { prehash: false, format: 'recovered' })
    return '0x' + new Uint8Array([...r.subarray(1), r[0] + 27]).toHex()
  }
  return {
    address,
    sign,
    // the EIP-1193 surface supabase-js calls
    request: async ({ method, params }: { method: string; params?: any[] }) => {
      if (method === 'eth_requestAccounts') return [address]
      if (method === 'eth_chainId') return '0x1'
      if (method === 'personal_sign') return sign(new TextDecoder().decode(Uint8Array.fromHex(params![0].slice(2))))
      throw new Error(method)
    },
  }
}

describe('web3 sign-in', () => {
  it('does not create accounts when sign-ups are off, but lets a known wallet in', async () => {
    const wallet = ethereumWallet()
    const { backend, client } = await boot({ siteUrl: 'http://localhost:3000', web3: { ethereum: true }, authSettings: { autoconfirm: true, disableSignup: true } })
    try {
      const refused = await client().auth.signInWithWeb3({ chain: 'ethereum', wallet, options: { url: 'http://localhost:3000' } } as any)
      expect(refused.error?.code).toBe('signup_disabled')
      expect((await backend.db.query(`select count(*)::int n from auth.users`)).rows[0]).toEqual({ n: 0 })
      // a wallet that already has an account is not a sign-up
      const u = (await backend.db.query(`insert into auth.users (instance_id, id, aud, role) values ('00000000-0000-0000-0000-000000000000', gen_random_uuid(), 'authenticated', 'authenticated') returning id`)).rows[0] as { id: string }
      await backend.db.query(`insert into auth.identities (user_id, provider, provider_id, identity_data) values ($1, 'web3', $2, '{}'::jsonb)`, [u.id, `web3:ethereum:${wallet.address}`])
      const known = await client().auth.signInWithWeb3({ chain: 'ethereum', wallet, options: { url: 'http://localhost:3000' } } as any)
      expect(known.error).toBeNull()
      expect(known.data.user?.id).toBe(u.id)
    } finally {
      await backend.close()
    }
  })

  // wallet messages are only accepted for the app's own address, as in GoTrue
  const on = { siteUrl: 'http://localhost:3000', web3: { ethereum: true, solana: true } }

  it('Ethereum: a wallet signs in through supabase-js, and signing in again finds the same user', async () => {
    const { backend, client } = await boot(on)
    try {
      const wallet = ethereumWallet()
      const login = () => client().auth.signInWithWeb3({ chain: 'ethereum', wallet, statement: 'Sign in to the shop', options: { url: 'http://localhost:3000' } } as any)
      const first = await login()
      expect(first.error).toBeNull()
      expect(first.data.user?.app_metadata).toMatchObject({ provider: 'web3', providers: ['web3'] })
      expect(first.data.user?.identities?.[0]).toMatchObject({ provider: 'web3', identity_data: { sub: `web3:ethereum:${wallet.address}`, custom_claims: { address: wallet.address, chain: 'ethereum', statement: 'Sign in to the shop', domain: 'localhost:3000' } } })
      expect(decodeJwt(first.data.session!.access_token)!.amr).toMatchObject([{ method: 'web3' }])
      const again = await login()
      expect(again.data.user?.id).toBe(first.data.user?.id)
      expect((await backend.db.query(`select count(*)::int n from auth.users`)).rows[0]).toEqual({ n: 1 })
    } finally {
      await backend.close()
    }
  })

  it('Ethereum: refuses a wrong signature, a stale message, an expired one, and a disabled chain', async () => {
    const { backend } = await boot({ siteUrl: 'http://localhost:3000', web3: { ethereum: true } })
    try {
      const wallet = ethereumWallet(), other = ethereumWallet()
      const msg = (extra = '', issued = new Date()) =>
        `localhost:3000 wants you to sign in with your Ethereum account:\n${wallet.address}\n\nURI: http://localhost:3000\nVersion: 1\nChain ID: 1\nIssued At: ${issued.toISOString()}${extra}`
      const post = async (chain: string, message: string, signature: string) => {
        const r = await backend.fetch(new Request('http://localhost:54321/auth/v1/token?grant_type=web3', { method: 'POST', headers: { 'content-type': 'application/json', apikey: backend.anonKey }, body: JSON.stringify({ chain, message, signature }) }))
        return { status: r.status, body: (await r.json()) as any }
      }
      const good = msg()
      expect((await post('ethereum', good, wallet.sign(good))).status).toBe(200)
      const forged = await post('ethereum', good, other.sign(good))
      expect(forged).toMatchObject({ status: 400, body: { error: 'invalid_grant', error_description: 'Signature does not match address in message' } })
      const old = msg('', new Date(Date.now() - 3600_000))
      expect((await post('ethereum', old, wallet.sign(old))).body.error_description).toBe('Ethereum message was issued too long ago')
      const expired = msg(`\nExpiration Time: ${new Date(Date.now() - 1000).toISOString()}`, new Date(Date.now() - 300_000))
      expect((await post('ethereum', expired, wallet.sign(expired))).body.error_description).toBe('Signed Ethereum message is expired')
      // a signature made for some other site must not sign in here, even with redirect enforcement off (the dev default)
      const elsewhere = `evil.example wants you to sign in with your Ethereum account:\n${wallet.address}\n\nURI: https://evil.example\nVersion: 1\nChain ID: 1\nIssued At: ${new Date().toISOString()}`
      expect((await post('ethereum', elsewhere, wallet.sign(elsewhere))).body.error_description).toMatch(/not allowed on this server/)
      const mismatch = good.replace('localhost:3000 wants', 'localhost:9999 wants')
      expect((await post('ethereum', mismatch, wallet.sign(mismatch))).body.error_description).toMatch(/Domain that does not match/)
      expect((await post('ethereum', 'short', '0x')).body.msg).toBe('message is too short')
      expect((await post('solana', good, 'x')).body).toMatchObject({ error_code: 'web3_provider_disabled' })
      expect((await post('dogecoin', good, 'x')).body).toMatchObject({ error_code: 'web3_unsupported_chain' })
    } finally {
      await backend.close()
    }
  })

  it('Solana: a wallet signs in through supabase-js (plain and Ledger off-chain signing)', async () => {
    const { backend, client } = await boot(on)
    try {
      const sk = ed25519.utils.randomSecretKey(), pk = ed25519.getPublicKey(sk)
      const wallet = { publicKey: { toBase58: () => toBase58(pk) }, signMessage: async (m: Uint8Array) => ed25519.sign(m, sk) }
      const res = await client().auth.signInWithWeb3({ chain: 'solana', wallet, statement: 'hello', options: { url: 'http://localhost:3000' } } as any)
      expect(res.error).toBeNull()
      expect(res.data.user?.identities?.[0]).toMatchObject({ provider: 'web3', identity_data: { custom_claims: { address: toBase58(pk), chain: 'solana' } } })

      // Ledger wraps the message in the off-chain envelope
      const message = `localhost:3000 wants you to sign in with your Solana account:\n${toBase58(pk)}\n\nVersion: 1\nURI: http://localhost:3000\nIssued At: ${new Date().toISOString()}`
      const raw = new TextEncoder().encode(message)
      const domain = new Uint8Array(32)
      domain.set(new TextEncoder().encode('localhost:3000'))
      const wrapped = new Uint8Array([0xff, ...new TextEncoder().encode('solana offchain'), 0, ...domain, 0, 1, ...pk, raw.length & 0xff, raw.length >> 8, ...raw])
      const ledger = await client().auth.signInWithWeb3({ chain: 'solana', message, signature: ed25519.sign(wrapped, sk) } as any)
      expect(ledger.error).toBeNull()
      expect(ledger.data.user?.id).toBe(res.data.user?.id)

      const other = ed25519.utils.randomSecretKey()
      const bad = await client().auth.signInWithWeb3({ chain: 'solana', message, signature: ed25519.sign(raw, other) } as any)
      expect(bad.error?.message).toBe('Signature does not match address in message')
    } finally {
      await backend.close()
    }
  })

  it('is off unless switched on', async () => {
    const { backend, client } = await boot()
    try {
      const r = await client().auth.signInWithWeb3({ chain: 'ethereum', wallet: ethereumWallet(), options: { url: 'http://localhost:3000' } } as any)
      expect(r.error?.code).toBe('web3_provider_disabled')
    } finally {
      await backend.close()
    }
  })
})
