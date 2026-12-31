/** An access token as GoTrue reads it: signature, claims and times. */
import { checkTokenOnce, type TokenKeys } from '../../jwt.js'
import type { Claims } from './api.js'

/** @returns the claims, or what is wrong in the words of the library GoTrue uses */
export async function verifyToken(c: TokenKeys, token: string, now: Date): Promise<{ claims: Claims } | { fault: string }> {
  const r = await checkTokenOnce(c, token)
  if ('fault' in r) return r
  const { claims } = r
  for (const name of ['sub', 'role', 'session_id', 'client_id'] as const) if (claims[name] !== undefined && typeof claims[name] !== 'string') return { fault: 'token is malformed: could not JSON decode claim' }
  const seconds = now.getTime() / 1000
  const faults: string[] = []
  if (typeof claims.exp === 'number' && seconds >= claims.exp) faults.push('token is expired')
  if (typeof claims.nbf === 'number' && seconds < claims.nbf) faults.push('token is not valid yet')
  if (faults.length > 0) return { fault: `token has invalid claims: ${faults.join(', ')}` }
  return { claims: claims as Claims }
}
