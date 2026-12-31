import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'bun:test'
import { generateSigningKey, signingKeys } from '../src/auth/signing.js'
import { verifyToken } from '../src/auth/gotrue/jwt.js'
import { checkTokenOnce, deriveApiKeys, signJwt, signToken, useSigningKeys, verifyJwt } from '../src/jwt.js'
import { DEFAULT_JWT_SECRET } from '../src/types.js'

const SECRET = 'test-secret-at-least-32-characters-long!!'

function b64url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64url')
}

describe('jwt', () => {
  it('signs and verifies a valid HS256 token', async () => {
    const token = await signJwt({ sub: 'u1', role: 'authenticated' }, SECRET)
    const claims = await verifyJwt(token, SECRET)
    expect(claims?.sub).toBe('u1')
  })

  it('rejects an expired token', async () => {
    const token = await signJwt({ sub: 'u1', exp: 1 }, SECRET)
    expect(await verifyJwt(token, SECRET)).toBeNull()
  })

  it('rejects a bad signature', async () => {
    const token = await signJwt({ sub: 'u1' }, SECRET)
    expect(await verifyJwt(token, 'a-different-secret-that-is-also-32-chars')).toBeNull()
  })

  it('rejects an alg:none token (header alg is pinned to HS256)', async () => {
    // an attacker crafts a token with alg:none and no/empty signature
    const forged = `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({ sub: 'admin', role: 'service_role' })}.`
    expect(await verifyJwt(forged, SECRET)).toBeNull()
  })

  it('rejects a correctly signed token whose header names another alg', async () => {
    const data = `${b64url({ alg: 'HS512', typ: 'JWT' })}.${b64url({ sub: 'u1' })}`
    const sig = createHmac('sha256', SECRET).update(data).digest('base64url')
    expect(await verifyJwt(`${data}.${sig}`, SECRET)).toBeNull()
  })

  it('refuses an empty secret, which anyone could sign with', async () => {
    const data = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ role: 'service_role' })}`
    const sig = createHmac('sha256', '').update(data).digest('base64url')
    expect(await verifyJwt(`${data}.${sig}`, '')).toBeNull()
    await expect(signJwt({ sub: 'u1' }, '')).rejects.toThrow()
  })

  it('rejects a signature that is cut short, padded or followed by junk', async () => {
    const token = await signJwt({ sub: 'u1' }, SECRET)
    for (const bad of [token.slice(0, -1), `${token}=`, `${token}!`, `${token}A`, token.replace(/[^.]+$/, '')]) {
      expect(await verifyJwt(bad, SECRET)).toBeNull()
    }
  })

  it('verifies tokens made by another HS256 implementation', async () => {
    const data = `${b64url({ typ: 'JWT', alg: 'HS256' })}.${b64url({ sub: 'zoë ✓' })}`
    const sig = createHmac('sha256', SECRET).update(data).digest('base64url')
    expect((await verifyJwt(`${data}.${sig}`, SECRET))?.sub).toBe('zoë ✓')
  })

  it('rejects a token whose header claims a non-HS256 alg', async () => {
    const valid = await signJwt({ sub: 'u1' }, SECRET)
    const [, payload, sig] = valid.split('.')
    const swapped = `${b64url({ alg: 'RS256', typ: 'JWT' })}.${payload}.${sig}`
    expect(await verifyJwt(swapped, SECRET)).toBeNull()
  })
})

describe('deriveApiKeys', () => {
  it('with the default secret, deterministic keys are byte-identical to the Supabase demo keys', async () => {
    const { anonKey, serviceRoleKey } = await deriveApiKeys(DEFAULT_JWT_SECRET)
    expect(anonKey).toBe(
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0'
    )
    expect(serviceRoleKey).toBe(
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'
    )
  })

  it('deterministic keys are stable across calls for a custom secret and verify against it', async () => {
    const a = await deriveApiKeys(SECRET)
    const b = await deriveApiKeys(SECRET)
    expect(a).toEqual(b)
    expect((await verifyJwt(a.anonKey, SECRET))?.role).toBe('anon')
    expect((await verifyJwt(a.serviceRoleKey, SECRET))?.role).toBe('service_role')
  })

  it('unique mode signs fresh keys carrying an iat', async () => {
    const { anonKey } = await deriveApiKeys(SECRET, 'unique')
    const claims = await verifyJwt(anonKey, SECRET)
    expect(claims?.role).toBe('anon')
    expect(typeof claims?.iat).toBe('number')
  })
})

it('checks the expiry of a token it has already accepted, each time', async () => {
  const token = await signJwt({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + 60 }, SECRET)
  expect((await verifyJwt(token, SECRET))?.sub).toBe('u1')
  expect(await verifyJwt(token, `${SECRET}-other`)).toBeNull()
  const realNow = Date.now
  Date.now = () => realNow() + 61_000
  try {
    expect(await verifyJwt(token, SECRET)).toBeNull()
  } finally {
    Date.now = realNow
  }
})

it('forgets the tokens it accepted when the signing keys change, and never mixes key sets', async () => {
  const secret = 'signing-keys-secret-at-least-32-characters'
  try {
    await useSigningKeys(secret, [await generateSigningKey()])
    const c = { secret, keys: signingKeys(secret) }
    const now = new Date()
    const token = await signToken(c, { sub: 'u1', exp: Math.floor(now.getTime() / 1000) + 60 })
    for (let i = 0; i < 2; i++) expect(await verifyToken(c, token, now)).toMatchObject({ claims: { sub: 'u1' } })
    // remembered, and its times still count
    expect(await verifyToken(c, token, new Date(now.getTime() + 61_000))).toEqual({ fault: 'token has invalid claims: token is expired' })
    // the last character of a signature may carry unused bits: change one in the middle
    const at = token.length - 20
    expect(await verifyToken(c, token.slice(0, at) + (token[at] === 'A' ? 'B' : 'A') + token.slice(at + 1), now)).toHaveProperty('fault')
    // someone else's keys under the same secret don't get this project's answers
    expect(await checkTokenOnce({ secret, keys: [await generateSigningKey()] }, token)).toHaveProperty('fault')
    await useSigningKeys(secret, [await generateSigningKey()])
    expect(await verifyToken({ secret, keys: signingKeys(secret) }, token, now)).toHaveProperty('fault')
  } finally {
    await useSigningKeys(secret)
  }
})
