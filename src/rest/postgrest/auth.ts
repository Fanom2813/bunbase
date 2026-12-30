/** The JWT checks PostgREST makes, with its errors (src/PostgREST/Auth/Jwt.hs). */
import { signedClaims, type JwtClaims } from '../../jwt.js'
import { isObject } from '../../object.js'
import type { RequestContext } from '../../types.js'
import { jwtError } from './errors.js'

/** Clocks may differ by this much. */
const SKEW_SECONDS = 30

/** @throws RestError (401) */
export async function restContext(token: string, secret: string, o: { roleClaim: string; anonRole: string; aud?: string }): Promise<RequestContext> {
  if (token === '') throw jwtError(401, 'PGRST301', 'Empty JWT is sent in Authorization header')
  const parts = token.split('.').length
  if (parts !== 3) throw jwtError(401, 'PGRST301', `Expected 3 parts in JWT; got ${parts}`)
  const claims = await signedClaims(token, secret)
  if (!claims) throw jwtError(401, 'PGRST301', 'No suitable key or wrong key type', 'None of the keys was able to decode the JWT')
  if (typeof claims !== 'object' || Array.isArray(claims)) throw jwtError(401, 'PGRST303', 'Parsing claims failed')
  checkClaims(claims, o.aud)
  const role = walk(claims, o.roleClaim)
  return { role: role === undefined || role === null ? o.anonRole : typeof role === 'string' ? role : JSON.stringify(role), claims }
}

function checkClaims(claims: JwtClaims, aud?: string): void {
  const now = Math.floor(Date.now() / 1000)
  const fail = (message: string): never => {
    throw jwtError(401, 'PGRST303', message)
  }
  const time = (name: 'exp' | 'nbf' | 'iat', wrong: (t: number) => boolean, message: string): void => {
    const t: unknown = claims[name]
    if (t === undefined || t === null) return
    if (typeof t !== 'number') fail(`The JWT '${name}' claim must be a number`)
    else if (wrong(t)) fail(message)
  }
  time('exp', (t) => now - SKEW_SECONDS > t, 'JWT expired')
  time('nbf', (t) => now + SKEW_SECONDS < t, 'JWT not yet valid')
  time('iat', (t) => now + SKEW_SECONDS < t, 'JWT issued at future')
  const given: unknown = claims.aud
  if (given === undefined || given === null) return
  const all = Array.isArray(given) ? given : [given]
  if (!all.every((a) => typeof a === 'string')) fail("The JWT 'aud' claim must be a string or an array of strings")
  if (aud !== undefined && all.length > 0 && !all.includes(aud)) fail('JWT not in audience')
}

/** `jwt-role-claim-key`: `.a."b c"[0]`, or a filter on a list of strings, `.roles[?(@ ^== "app_")]`. */
function walk(value: unknown, path: string): unknown {
  const step = /\.(?:([\p{L}\p{N}_$@]+)|"([^"]*)")|\[(\d+)\]|\[\?\(@\s*(==|!=|\^==|==\^|\*==)\s*"([^"]*)"\)\]/uy
  while (step.lastIndex < path.length) {
    const m = step.exec(path)
    if (!m) return undefined
    const key = m[1] ?? m[2]
    if (key !== undefined) value = isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined
    else if (!Array.isArray(value)) return undefined
    else if (m[3] !== undefined) value = value[Number(m[3])]
    else {
      const wanted = m[5]
      const tests: Record<string, (s: string) => boolean> = {
        '==': (s) => s === wanted, '!=': (s) => s !== wanted, '^==': (s) => s.startsWith(wanted), '==^': (s) => s.endsWith(wanted), '*==': (s) => s.includes(wanted),
      }
      return value.find((s) => typeof s === 'string' && tests[m[4]](s))
    }
  }
  return value
}
