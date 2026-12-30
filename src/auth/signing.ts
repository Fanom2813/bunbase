/**
 * The keys a project signs access tokens with (GoTrue's JWT signing keys). They are registered per JWT secret, which is
 * all the rest of the server knows about a project, so `verifyJwt(token, secret)` works in REST, storage and realtime.
 */
import { calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK, type JWK } from 'jose'

type Key = Awaited<ReturnType<typeof importJWK>>

const PRIVATE = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'k', 'oth']

export function algOf(k: JWK): string {
  if (k.alg) return k.alg
  if (k.kty === 'oct') return 'HS256'
  if (k.kty === 'RSA') return 'RS256'
  if (k.kty === 'OKP') return 'EdDSA'
  return k.crv === 'P-384' ? 'ES384' : k.crv === 'P-521' ? 'ES512' : 'ES256'
}

/** What others may know of a key. */
export const publicJwk = (k: JWK): JWK => ({ ...Object.fromEntries(Object.entries(k).filter(([n]) => !PRIVATE.includes(n))), ...(k.key_ops ? { key_ops: ['verify'] } : {}) })

/** Keys as the crypto library holds them, imported once per use: a key file may say key_ops ["sign", "verify"], as Supabase's does. */
const imported = new WeakMap<JWK, Partial<Record<'sign' | 'verify', Promise<Key>>>>()
export function keyFor(k: JWK, use: 'sign' | 'verify'): Promise<Key> {
  let uses = imported.get(k)
  if (!uses) imported.set(k, (uses = {}))
  return (uses[use] ??= importJWK({ ...(use === 'verify' ? publicJwk(k) : k), key_ops: [use] }, algOf(k)) as Promise<Key>)
}

/** A new private signing key (ES256 unless asked otherwise), ready for `jwtSigningKeys` or a `signing_keys.json`. */
export async function generateSigningKey(alg = 'ES256'): Promise<JWK> {
  const { privateKey } = await generateKeyPair(alg, { extractable: true })
  const jwk = await exportJWK(privateKey)
  return { ...jwk, alg, use: 'sig', kid: await calculateJwkThumbprint(publicJwk(jwk)) }
}

const registered = new Map<string, JWK[]>()

/**
 * Register the keys for `secret`; none (or empty) removes them. The first key that has a private part and may sign
 * (`key_ops` absent or including "sign") signs; all of them verify. Symmetric (`oct`) keys are refused: the shared
 * secret already covers HS256, and a JWKS must never carry one.
 */
export async function setSigningKeys(secret: string, keys?: JWK[]): Promise<void> {
  if (!keys?.length) return void registered.delete(secret)
  const whole: JWK[] = []
  for (const jwk of keys) {
    if (jwk.kty === 'oct') throw new Error('jwtSigningKeys: symmetric keys are not accepted; use jwtSecret')
    const signs = jwk.d !== undefined && (!jwk.key_ops || jwk.key_ops.includes('sign'))
    const key: JWK = { ...jwk, alg: algOf(jwk), kid: jwk.kid ?? (await calculateJwkThumbprint(publicJwk(jwk))), use: 'sig', key_ops: signs ? ['sign', 'verify'] : ['verify'] }
    // a key that is no good is found out now, not at the first sign-in
    await keyFor(key, 'verify')
    if (signs) await keyFor(key, 'sign')
    whole.push(key)
  }
  if (!whole.some((k) => k.key_ops!.includes('sign'))) throw new Error('jwtSigningKeys: no key with a private part that may sign')
  registered.set(secret, whole)
}

/** The project's keys; empty: it signs with the shared secret. */
export const signingKeys = (secret: string): JWK[] => registered.get(secret) ?? []

/** Their public half, as `/.well-known/jwks.json` serves it. */
export const publicKeys = (secret: string): JWK[] => signingKeys(secret).map(publicJwk)
