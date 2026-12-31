/** Signing and checking the project's tokens: with its secret (HS256), or the keys registered with {@link useSigningKeys}. */
import { compactVerify, CompactSign, type JWK } from 'jose'
import { fromBase64Url, hmac, safeEqual, toBase64Url } from './crypto.js'
import { asObject } from './object.js'
import { DEFAULT_JWT_SECRET } from './types.js'
import { algOf, keyFor, setSigningKeys, signingKeys } from './auth/signing.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const encodeJson = (v: unknown): string => toBase64Url(encoder.encode(JSON.stringify(v)))
/** null when it is not an object */
function decodeObject(s: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(decoder.decode(fromBase64Url(s)))
    return asObject(v)
  } catch {
    return null
  }
}

/** Standard + Supabase/GoTrue claims carried in an access token. Open-ended: any extra claims are preserved. */
export interface JwtClaims {
  [key: string]: unknown
  sub?: string
  role?: string
  exp?: number
  iat?: number
  iss?: string
  aud?: string
  email?: string
  /** authenticator assurance level: 'aal1' (single-factor) or 'aal2' (MFA-verified) */
  aal?: string
  /** authentication methods references, e.g. [{ method: 'password' | 'totp', timestamp }] */
  amr?: { method: string; timestamp: number }[]
}

/** What a project's tokens are signed with: its own keys, or else the shared secret. */
export interface TokenKeys {
  secret: string
  keys: JWK[]
}

/** The key that signs. */
export const signingKey = (c: TokenKeys): JWK =>
  c.keys.find((k) => (k.key_ops ? k.key_ops.includes('sign') : k.d || k.k)) ?? { kty: 'oct', k: Buffer.from(c.secret).toString('base64url'), alg: 'HS256' }

/** Sign claims with the project's key. */
export async function signToken(c: TokenKeys, claims: object): Promise<string> {
  const key = signingKey(c)
  const alg = algOf(key)
  const header = { alg, ...(key.kid ? { kid: key.kid } : {}), typ: 'JWT' }
  if (alg !== 'HS256') return new CompactSign(encoder.encode(JSON.stringify(claims))).setProtectedHeader(header).sign(await keyFor(key, 'sign'))
  const data = `${encodeJson(header)}.${encodeJson(claims)}`
  return `${data}.${toBase64Url(hmac(fromBase64Url(key.k!), data))}`
}

/** Sign claims with the shared secret (HS256), as the API keys are. */
export const signJwt = (claims: JwtClaims, secret: string): Promise<string> => signToken({ secret, keys: [] }, claims)

/**
 * Whether the project signed this token; its times are not looked at. The key decides the algorithm, never the token,
 * which stops `alg: none` and one algorithm posing as another.
 *
 * @returns the claims, or what is wrong in the words of the library GoTrue uses
 */
export async function checkToken(c: TokenKeys, token: string): Promise<{ claims: JwtClaims } | { fault: string }> {
  const parts = token.split('.')
  if (parts.length !== 3) return { fault: 'token is malformed: token contains an invalid number of segments' }
  const header = decodeObject(parts[0])
  const claims = decodeObject(parts[1])
  if (!header) return { fault: 'token is malformed: could not JSON decode header' }
  if (!claims) return { fault: 'token is malformed: could not JSON decode claim' }
  const alg = String(header.alg)
  if (alg !== 'HS256' && !c.keys.some((k) => algOf(k) === alg)) return { fault: `token signature is invalid: signing method ${alg} is invalid` }
  const key = typeof header.kid === 'string' ? c.keys.find((k) => (k.kid ?? '') === header.kid) : undefined
  if (!key && alg !== 'HS256') return { fault: `token is unverifiable: error while executing keyfunc: unrecognized JWT kid ${header.kid ?? '<nil>'} for algorithm ${alg}` }
  const badSignature = { fault: 'token signature is invalid: signature is invalid' }
  if (key && algOf(key) !== alg) return badSignature
  if (alg === 'HS256') {
    const secret = key?.k ? fromBase64Url(key.k) : encoder.encode(c.secret)
    if (secret.length === 0 || !safeEqual(toBase64Url(hmac(secret, `${parts[0]}.${parts[1]}`)), parts[2])) return badSignature
  } else if (!(await compactVerify(token, await keyFor(key!, 'verify'), { algorithms: [alg] }).catch(() => null))) return badSignature
  return { claims }
}

/** Register (or, with none, clear) the asymmetric signing keys for a project's secret. */
export async function useSigningKeys(secret: string, keys?: JWK[]): Promise<void> {
  await setSigningKeys(secret, keys)
  verified.delete(secret)
}

/** Tokens that passed the check lately, per secret: a client sends the same one with every request. */
const verified = new Map<string, Map<string, JwtClaims>>()
const MAX_VERIFIED = 1000
const MAX_VERIFIED_LENGTH = 4096

const expired = (claims: JwtClaims): boolean => typeof claims.exp === 'number' && claims.exp * 1000 < Date.now()

/** Verifies signature and expiry. Returns claims (read-only), or null when invalid. */
export async function verifyJwt(token: string, secret: string): Promise<JwtClaims | null> {
  const claims = await signedClaims(token, secret)
  return claims && !expired(claims) ? claims : null
}

/** The claims (read-only) of a token whose signature is good, even if it has expired. */
export async function signedClaims(token: string, secret: string): Promise<JwtClaims | null> {
  const r = await checkTokenOnce({ secret, keys: signingKeys(secret) }, token)
  return 'fault' in r ? null : r.claims
}

/** {@link checkToken}, which remembers the good tokens of the project's registered keys. Their claims are read-only. */
export async function checkTokenOnce(c: TokenKeys, token: string): Promise<{ claims: JwtClaims } | { fault: string }> {
  const own = signingKeys(c.secret)
  if (c.keys !== own && (c.keys.length > 0 || own.length > 0)) return checkToken(c, token)
  let known = verified.get(c.secret)
  const hit = known?.get(token)
  if (hit) return { claims: hit }
  const r = await checkToken(c, token)
  if ('fault' in r || token.length > MAX_VERIFIED_LENGTH) return r
  // the keys were changed meanwhile: this answer is of the old ones
  if (own.length > 0 && signingKeys(c.secret) !== own) return r
  known = verified.get(c.secret)
  if (!known) verified.set(c.secret, (known = new Map()))
  if (known.size >= MAX_VERIFIED) known.delete(known.keys().next().value!)
  known.set(token, Object.freeze(r.claims))
  return r
}

/** Why a token that {@link verifyJwt} refused is not valid. */
export async function jwtFault(token: string, secret: string): Promise<'malformed' | 'signature' | 'expired'> {
  if (!decodeJwt(token)) return 'malformed'
  return (await signedClaims(token, secret)) ? 'expired' : 'signature'
}

/** Expiry claim (2032-11-11) shared by all deterministic dev keys — the same value Supabase's local demo keys use. */
export const DEMO_KEY_EXP = 1983812996

/**
 * Derive the anon/service_role API keys for a backend.
 *
 * `'deterministic'` (local dev): signs the same fixed claims Supabase's local
 * stack uses (`iss: "supabase-demo"`, `exp` {@link DEMO_KEY_EXP}), so the keys
 * are stable across restarts and machines — with the default secret they are
 * byte-identical to the well-known Supabase demo keys, so a `.env.local` can be
 * committed and shared.
 *
 * `'unique'` (production): signs fresh claims with `iat` = now and a 10-year
 * expiry, so every start yields distinct keys.
 */
export async function deriveApiKeys(
  jwtSecret: string,
  mode: 'deterministic' | 'unique' = 'deterministic'
): Promise<{ anonKey: string; serviceRoleKey: string }> {
  if (mode === 'unique') {
    const now = Math.floor(Date.now() / 1000)
    const exp = now + 10 * 365 * 24 * 3600
    return {
      anonKey: await signJwt({ iss: 'supabase', ref: 'bunbase', role: 'anon', iat: now, exp }, jwtSecret),
      serviceRoleKey: await signJwt({ iss: 'supabase', ref: 'bunbase', role: 'service_role', iat: now, exp }, jwtSecret),
    }
  }
  return {
    anonKey: await signJwt({ iss: 'supabase-demo', role: 'anon', exp: DEMO_KEY_EXP }, jwtSecret),
    serviceRoleKey: await signJwt({ iss: 'supabase-demo', role: 'service_role', exp: DEMO_KEY_EXP }, jwtSecret),
  }
}

/**
 * The new-style API keys, which stand for the anon and the service_role key: with the default secret those of the Supabase
 * CLI, else derived from the secret.
 */
export function deriveOpaqueKeys(jwtSecret: string): { publishableKey: string; secretKey: string } {
  if (jwtSecret === DEFAULT_JWT_SECRET) return { publishableKey: 'sb_publishable_ACJWlzQHlZjBrEguHvfOxg_3BJgxAaH', secretKey: 'sb_secret_N7UND0UgjKTVK-Uodkm0Hg_xSvEMPvz' }
  const key = (kind: string) => {
    const s = new Bun.CryptoHasher('sha256', jwtSecret).update(`bunbase:api-key:${kind}`).digest('base64url')
    return `sb_${kind}_${s.slice(0, 22)}_${s.slice(22, 30)}`
  }
  return { publishableKey: key('publishable'), secretKey: key('secret') }
}

/** Decode without verification (for introspection/debugging only). */
export function decodeJwt(token: string): JwtClaims | null {
  const parts = token.split('.')
  return parts.length === 3 ? decodeObject(parts[1]) : null
}
