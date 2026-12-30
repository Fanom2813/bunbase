/** Hashing on `Bun.CryptoHasher`, which needs no key import and no await. */

/** SHA-256 digest as bytes. */
export function sha256(data: string | Uint8Array): Uint8Array {
  return new Bun.CryptoHasher('sha256').update(data).digest()
}

/** SHA-256 as lowercase hex. */
export function sha256Hex(data: string | Uint8Array): string {
  return new Bun.CryptoHasher('sha256').update(data).digest('hex')
}

/** SHA-256 as unpadded base64url. */
export function sha256Base64Url(data: string | Uint8Array): string {
  return toBase64Url(sha256(data))
}

/**
 * HMAC with SHA-256 (or SHA-1).
 *
 * @throws on an empty key: Bun would sign with it, and anyone can do the same.
 */
export function hmac(key: string | Uint8Array, data: string | Uint8Array, alg: 'sha256' | 'sha1' = 'sha256'): Uint8Array {
  if (key.length === 0) throw new Error('HMAC key is empty')
  return new Bun.CryptoHasher(alg, key).update(data).digest()
}

/** Compare two byte strings in constant time. @throws when their lengths differ, so check that first. */
export const timingSafeEqual = (a: Uint8Array, b: Uint8Array): boolean => crypto.timingSafeEqual(a, b)

/** Compare two byte strings in constant time; different lengths are simply unequal. */
export function safeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Compare two strings in time that depends only on their length. */
export function safeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** `n` random bytes from the system's secure source. */
export const randomBytes = (n: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(n))

/**
 * A uniform random integer in [0, max), with no modulo bias.
 *
 * @throws RangeError unless `max` is an integer from 1 to 2^53
 */
export function randomInt(max: number): number {
  if (!Number.isInteger(max) || max < 1 || max > 2 ** 53) throw new RangeError(`randomInt: max must be an integer from 1 to 2^53, got ${max}`)
  const one = new Uint32Array(2)
  if (max <= 2 ** 32) {
    const limit = 2 ** 32 - (2 ** 32 % max)
    do crypto.getRandomValues(one.subarray(0, 1))
    while (one[0] >= limit)
    return one[0] % max
  }
  // 53 random bits: 21 from one word and 32 from the other
  const limit = 2 ** 53 - (2 ** 53 % max)
  let v: number
  do {
    crypto.getRandomValues(one)
    v = (one[0] & 0x1fffff) * 2 ** 32 + one[1]
  } while (v >= limit)
  return v % max
}

export function toBase64Url(bytes: Uint8Array): string {
  return bytes.toBase64({ alphabet: 'base64url', omitPadding: true })
}

/** @throws SyntaxError when `s` is not base64url */
export function fromBase64Url(s: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.fromBase64(s, { alphabet: 'base64url' })
}
