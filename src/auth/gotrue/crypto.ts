/** GoTrue's crypto package on node:crypto and Bun.password: tokens, secrets at rest, password hashes. */
import { createCipheriv, createDecipheriv, hkdfSync, scrypt } from 'node:crypto'
import { randomBytes, randomInt, safeEqualBytes, sha256, sha256Base64Url, toBase64Url } from '../../crypto.js'

export const generateOtp = (digits: number): string => randomInt(10 ** digits).toString().padStart(digits, '0')
/** What is stored of a code: useless without the address it went to. */
export const tokenHash = (emailOrPhone: string, otp: string): string => new Bun.CryptoHasher('sha224').update(emailOrPhone + otp).digest('hex')
/** The end of a link's token, which only the server can make: the rest follows from the address and a code of six digits. */
export const linkSeal = (secret: string, hash: string): string => new Bun.CryptoHasher('sha256', secret).update(`bunbase:link:${hash}`).digest('hex').slice(0, SEAL)
export const SEAL = 32

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'
export const secureAlphanumeric = (length: number): string => Array.from(randomBytes(length), (b) => BASE32[b & 31]).join('')

/** A secret for one sign-in at another service, and what that service is told of it. */
export function generateVerifier(): { verifier: string; challenge: string } {
  const verifier = toBase64Url(randomBytes(32))
  return { verifier, challenge: sha256Base64Url(verifier) }
}

// ── secrets at rest ──
export interface Encryption { encrypt: boolean; keyId: string; key: string; decryptionKeys: Record<string, string> }
export const NO_ENCRYPTION: Encryption = { encrypt: false, keyId: '', key: '', decryptionKeys: {} }
interface Encrypted { key_id: string; alg: string; data: string; nonce: string }

function derive(id: string, keyId: string, key: string): Buffer {
  const raw = Buffer.from(key, 'base64url')
  if (raw.length !== 32) throw new Error(`crypto: key with ID "${keyId}" is not 256 bits`)
  return Buffer.from(hkdfSync('sha256', raw, '', id, 32))
}
export function encryptString(id: string, data: string, e: Encryption): string {
  const nonce = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', derive(id, e.keyId, e.key), nonce)
  const sealed = Buffer.concat([c.update(data, 'utf8'), c.final(), c.getAuthTag()])
  return JSON.stringify({ key_id: e.keyId, alg: 'aes-gcm-hkdf', data: sealed.toString('base64'), nonce: nonce.toBase64() } satisfies Encrypted)
}
/** @returns null when `s` is no encrypted value */
export function decryptString(id: string, s: string, e: Encryption): { value: string; reencrypt: boolean } | null {
  if (!s.startsWith('{')) return null
  let v: Encrypted
  try {
    v = JSON.parse(s)
  } catch {
    return null
  }
  const nonce = Buffer.from(v.nonce ?? '', 'base64')
  const data = Buffer.from(v.data ?? '', 'base64')
  if (!v.key_id || v.alg !== 'aes-gcm-hkdf' || nonce.length !== 12 || data.length === 0) return null
  const key = e.decryptionKeys[v.key_id]
  if (!key) throw new Error(`crypto: decryption key with name "${v.key_id}" does not exist`)
  const d = createDecipheriv('aes-256-gcm', derive(id, v.key_id, key), nonce)
  d.setAuthTag(data.subarray(-16))
  return { value: Buffer.concat([d.update(data.subarray(0, -16)), d.final()]).toString('utf8'), reencrypt: v.key_id !== e.keyId }
}

// ── refresh tokens, version 2: signed by the session, counted instead of stored ──
export interface CountedToken { sessionId: string; counter: number; signed: Buffer; signature: Buffer }
const SIGNATURE = 16
const CHECKSUM = 4
const sign = (key: Uint8Array, b: Uint8Array): Buffer => new Bun.CryptoHasher('sha256', key).update(b).digest().subarray(0, SIGNATURE)

function varint(n: number): number[] {
  const out: number[] = []
  while (n >= 128) {
    out.push((n % 128) | 128)
    n = Math.floor(n / 128)
  }
  return [...out, n]
}
export function encodeRefreshToken(sessionId: string, counter: number, key: Uint8Array): string {
  const body = Buffer.concat([Buffer.of(0), Buffer.from(sessionId.replaceAll('-', ''), 'hex'), Buffer.from(varint(counter))])
  const signed = Buffer.concat([body, sign(key, body)])
  return Buffer.concat([signed, sha256(signed).subarray(0, CHECKSUM)]).toString('base64url')
}
export function parseRefreshToken(token: string): CountedToken | null {
  const raw = Buffer.from(token, 'base64url')
  if (raw.toString('base64url') !== token || raw.length < 1 + 16 + 1 + SIGNATURE + CHECKSUM || raw[0] !== 0) return null
  const signed = raw.subarray(0, -CHECKSUM)
  if (!safeEqualBytes(sha256(signed).subarray(0, CHECKSUM), raw.subarray(-CHECKSUM))) return null
  const body = signed.subarray(0, -SIGNATURE)
  let counter = 0
  let at = 17
  for (let scale = 1; ; scale *= 128) {
    if (at >= body.length || at > 26) return null
    const b = body[at++]
    counter += (b & 127) * scale
    if (b < 128) break
  }
  if (at !== body.length) return null
  return { sessionId: raw.subarray(1, 17).toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5'), counter, signed: body, signature: signed.subarray(-SIGNATURE) }
}
export const signatureValid = (t: CountedToken, key: Uint8Array): boolean => safeEqualBytes(sign(key, t.signed), t.signature)

// ── passwords ──
/** Go's bcrypt default; hosted Supabase stores the same. */
const COST = 10
export const hashPassword = async (password: string): Promise<string> => (await Bun.password.hash(password, { algorithm: 'bcrypt', cost: COST })).replace('$2b$', '$2a$') // (Go's name for the same thing)

const FIREBASE = /^\$fbscrypt\$v=(\d+),n=(\d+),r=(\d+),p=(\d+)(?:,ss=([^,]+))?(?:,sk=([^$]+))?\$([^$]+)\$(.+)$/
const ARGON2 = /^\$argon2(i|id)\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([^$]+)\$(.+)$/
const BCRYPT = /^\$2[aby]?\$(\d{2})\$[./A-Za-z0-9]{53}$/

/** @throws on a hash no supported algorithm made, or whose settings would cost too much to check */
export function checkHashFormat(hash: string): void {
  if (hash.startsWith('$argon2')) {
    const m = ARGON2.exec(hash)
    if (!m) throw new Error('crypto: incorrect argon2 hash format')
    if (Number(m[2]) > 1024 * 1024) throw new Error(`crypto: argon2 hash has m parameter ${m[2]} exceeds memory limit`)
    if (Number(m[3]) > 20) throw new Error(`crypto: argon2 hash has t parameter ${m[3]} exceeds time limit`)
    if (Number(m[4]) > 16) throw new Error(`crypto: argon2 hash has p parameter ${m[4]} exceeds thread limit`)
  } else if (hash.startsWith('$fbscrypt')) {
    const m = FIREBASE.exec(hash)
    if (!m) throw new Error('crypto: incorrect scrypt hash format')
    if (m[1] !== '1') throw new Error(`crypto: Firebase scrypt hash uses unsupported version "${m[1]}" only version 1 is supported`)
    if ([m[2], m[3], m[4]].some((n) => Number(n) === 0)) throw new Error('crypto: Firebase scrypt hash has a zero parameter')
  } else if (!BCRYPT.test(hash)) throw new Error('crypto/bcrypt: not a valid bcrypt hash')
}

async function firebaseMatches(hash: string, password: string): Promise<boolean> {
  const [, , n, r, p, ss = '', sk = '', salt, want] = FIREBASE.exec(hash)!
  const N = 2 ** Number(n)
  const salted = Buffer.concat([Buffer.from(salt, 'base64'), Buffer.from(ss, 'base64')])
  const key = await new Promise<Buffer>((ok, no) =>
    scrypt(password, salted, 32, { N, r: Number(r), p: Number(p), maxmem: 256 * N * Number(r) }, (e, k) => (e ? no(e) : ok(k)))
  )
  const got = createCipheriv('aes-256-ctr', key, Buffer.alloc(16)).update(Buffer.from(sk, 'base64'))
  const wanted = Buffer.from(want, 'base64')
  return safeEqualBytes(got, wanted)
}
/** Go reads no more of a password than bcrypt does; Bun would hash a longer one first. */
const bcryptInput = (password: string): Uint8Array => Buffer.from(password, 'utf8').subarray(0, 72)

export async function passwordMatches(hash: string, password: string): Promise<boolean> {
  checkHashFormat(hash)
  if (hash.startsWith('$fbscrypt')) return firebaseMatches(hash, password)
  if (hash.startsWith('$argon2')) return Bun.password.verify(password, hash)
  return Bun.password.verify(bcryptInput(password), hash.replace(/^\$2[ay]?\$/, '$2b$'))
}
