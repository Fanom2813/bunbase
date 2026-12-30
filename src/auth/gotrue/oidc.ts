/** OpenID Connect: finding out about an issuer, and what its ID tokens say about someone. */
import { safeEqualBytes } from '../../crypto.js'
import { compactVerify, importJWK, type JWK } from 'jose'
import { goTime } from './json.js'
import type { Json } from './models.js'

export interface Email { email: string; verified: boolean; primary: boolean }
/** Someone as a provider knows them. `claims` becomes the identity's data. */
export interface Profile { emails: Email[]; claims: Json }

export const TIMEOUT = 10_000
export const get = (url: string, headers: Record<string, string> = {}, how: typeof fetch = fetch): Promise<Response> => how(url, { headers, signal: AbortSignal.timeout(TIMEOUT) })

// ── claims ──
/** The claims a provider may state, by the kind they must be of. */
const KNOWN: Record<string, 'string' | 'boolean' | 'number' | 'strings' | 'time' | 'object'> = {
  iss: 'string', sub: 'string', aud: 'strings', iat: 'number', exp: 'number', name: 'string', family_name: 'string', given_name: 'string', middle_name: 'string', nickname: 'string',
  preferred_username: 'string', profile: 'string', picture: 'string', website: 'string', gender: 'string', birthdate: 'string', zoneinfo: 'string', locale: 'string', updated_at: 'time',
  email: 'string', email_verified: 'boolean', phone: 'string', phone_verified: 'boolean', custom_claims: 'object', full_name: 'string', avatar_url: 'string', slug: 'string',
  provider_id: 'string', user_name: 'string',
}
/** Claims without those that are empty; whether addresses were checked is always told. */
export function claims(c: Json, custom?: Json): Json {
  const out: Json = {}
  for (const [k, v] of Object.entries(c)) if (v !== undefined && v !== null && v !== '' && v !== 0 && v !== false) out[k] = v
  if (custom) out.custom_claims = custom
  out.email_verified = c.email_verified === true
  out.phone_verified = c.phone_verified === true
  return out
}
function readClaim(name: string, v: unknown): unknown {
  const wrong = () => new Error(`json: cannot unmarshal claim ${name}`)
  switch (KNOWN[name]) {
    case 'strings':
      if (typeof v === 'string') return [v]
      if (Array.isArray(v) && v.every((s) => typeof s === 'string')) return v
      throw wrong()
    case 'object':
      if (typeof v !== 'object' || Array.isArray(v)) throw wrong()
      return v
    case 'time': {
      if (typeof v === 'number') return goTime(new Date(Math.trunc(v) * 1000))
      if (v === '') return '0001-01-01T00:00:00Z'
      const at = typeof v === 'string' && /^\d{4}-\d\d-\d\d[Tt]\d\d:\d\d:\d\d/.test(v) ? new Date(v) : null
      if (!at || Number.isNaN(at.getTime())) throw wrong()
      return goTime(at)
    }
    default:
      if (typeof v !== KNOWN[name]) throw wrong()
      return v
  }
}
/** @throws when a claim is of another kind than the standard says */
export const standardClaims = (raw: Json): Json => claims(Object.fromEntries(Object.entries(raw).filter(([k, v]) => k in KNOWN && v !== null && v !== undefined).map(([k, v]) => [k, readClaim(k, v)])))
const text = (raw: Json, name: string): string => {
  const v = raw[name]
  if (v === undefined || v === null) return ''
  if (typeof v !== 'string') throw new Error(`json: cannot unmarshal claim ${name}`)
  return v
}
const one = (email: string, verified: boolean): Email[] => (email ? [{ email, verified, primary: true }] : [])
export const profileOf = (c: Json): Profile => ({ emails: one((c.email as string) ?? '', c.email_verified === true), claims: c })

// ── issuers ──
export const ISSUERS = {
  apple: 'https://appleid.apple.com', google: 'https://accounts.google.com', facebook: 'https://www.facebook.com', kakao: 'https://kauth.kakao.com', linkedin: 'https://www.linkedin.com/oauth',
  snapchat: 'https://accounts.snapchat.com/accounts/oauth2/token', vercel: 'https://marketplace.vercel.com',
} as const
export const isAppleIssuer = (iss: string): boolean => iss === ISSUERS.apple || iss === 'https://account.apple.com'
export const isAzureIssuer = (iss: string): boolean => /^https:\/\/login\.microsoftonline\.com\/[^/]+\/v2\.0\/?$/.test(iss)
export const isAzureCiamIssuer = (iss: string): boolean => /^https:\/\/[a-z0-9-]+\.ciamlogin\.com\/[^/]+\/v2\.0\/?$/.test(iss)

const ALGORITHMS = ['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'ES512', 'PS256', 'PS384', 'PS512', 'EdDSA']
const KEEP = 3_600_000
const MAX_DOCUMENT = 1 << 20
export interface Issuer { issuer: string; authUrl: string; tokenUrl: string; userinfoUrl: string; jwksUrl: string; algorithms: string[]; keys: JWK[]; fetch?: typeof fetch }

export interface Discovery { from?: string; anyIssuer?: boolean; fetch?: typeof fetch }
export async function discover(issuer: string, { from = `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`, anyIssuer, fetch: how }: Discovery = {}): Promise<Json> {
  const res = await get(from, {}, how)
  if (res.status !== 200) throw new Error(`oidc: discovery request to ${from} returned ${res.status}`)
  const body = await res.text()
  if (body.length > MAX_DOCUMENT) throw new Error(`oidc: discovery document of ${from} is too large`)
  const doc = JSON.parse(body) as Json
  if (!anyIssuer && doc.issuer !== issuer) throw new Error(`oidc: issuer mismatch, expected ${JSON.stringify(issuer)} got ${JSON.stringify(doc.issuer ?? '')}`)
  return doc
}
/** Issuers asked about lately. One that can't be reached stays as it was last known. */
export class Issuers {
  constructor(private readonly how?: typeof fetch) {}
  private known = new Map<string, { at: number; issuer: Promise<Issuer> }>()
  get(issuer: string, asked: Discovery = {}): Promise<Issuer> {
    const how = { ...asked, fetch: asked.fetch ?? this.how }
    const old = this.known.get(issuer)
    if (old && Date.now() - old.at < KEEP) return old.issuer
    const fresh = discover(issuer, how).then((d): Issuer => ({
      issuer: text(d, 'issuer'), authUrl: text(d, 'authorization_endpoint'), tokenUrl: text(d, 'token_endpoint'), userinfoUrl: text(d, 'userinfo_endpoint'), jwksUrl: text(d, 'jwks_uri'),
      algorithms: ((d.id_token_signing_alg_values_supported as string[] | undefined) ?? []).filter((a) => ALGORITHMS.includes(a)), keys: [], fetch: how.fetch,
    })).catch((e: unknown) => {
      if (old) return old.issuer
      this.known.delete(issuer)
      throw e
    })
    this.known.set(issuer, { at: Date.now(), issuer: fresh })
    return fresh
  }
  forget(issuer: string): void {
    this.known.delete(issuer)
  }
}

// ── ID tokens ──
export interface IdToken { issuer: string; subject: string; audience: string[]; nonce: string; atHash: string; raw: Json }
const part = (s: string): Json => {
  const v: unknown = JSON.parse(Buffer.from(s, 'base64url').toString('utf8'))
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('oidc: malformed jwt')
  return v as Json
}
/** Who a token says it is from. Nothing is checked yet. */
export function claimedIssuer(token: string, provider: string): string {
  const parts = token.split('.')
  if (parts.length !== 3) throw new Error(`${provider}: invalid ID token`)
  return text(part(parts[1]), 'iss')
}
const fits = (key: JWK, alg: string): boolean => (alg === 'EdDSA' ? key.kty === 'OKP' : key.kty === (alg.startsWith('ES') ? 'EC' : 'RSA')) && (!key.alg || key.alg === alg) && key.use !== 'enc'
async function signedByIssuer(from: Issuer, token: string, alg: string, kid: unknown): Promise<boolean> {
  const check = async (): Promise<boolean> => {
    for (const key of from.keys) {
      if (!fits(key, alg) || (kid && key.kid !== kid)) continue
      if (await importJWK(key, alg).then((k) => compactVerify(token, k, { algorithms: [alg] })).then(() => true, () => false)) return true
    }
    return false
  }
  if (await check()) return true
  // (issuers replace their keys)
  const res = await get(from.jwksUrl, {}, from.fetch)
  if (res.status !== 200) throw new Error(`oidc: fetching keys: get keys failed: ${res.status}`)
  from.keys = ((await res.json()) as { keys?: JWK[] }).keys ?? []
  return check()
}
const LEEWAY = 300
/** @param clientId whom the token must be for; null when the caller checks that @throws when the token doesn't hold */
export async function verifyIdToken(from: Issuer, token: string, o: { clientId: string | null; anyIssuer?: boolean; accessToken?: string }): Promise<{ token: IdToken; profile: Profile }> {
  const parts = token.split('.')
  if (parts.length !== 3) throw new Error(`oidc: malformed jwt: expected 3 parts got ${parts.length}`)
  const header = part(parts[0])
  const raw = part(parts[1])
  const t: IdToken = { issuer: text(raw, 'iss'), subject: text(raw, 'sub'), audience: raw.aud === undefined ? [] : (readClaim('aud', raw.aud) as string[]), nonce: text(raw, 'nonce'), atHash: text(raw, 'at_hash'), raw }
  if (!o.anyIssuer && t.issuer !== from.issuer && !(from.issuer === ISSUERS.google && t.issuer === 'accounts.google.com')) throw new Error(`oidc: id token issued by a different provider, expected ${JSON.stringify(from.issuer)} got ${JSON.stringify(t.issuer)}`)
  if (o.clientId !== null && !t.audience.includes(o.clientId)) throw new Error(`oidc: expected audience ${JSON.stringify(o.clientId)} got ${JSON.stringify(t.audience)}`)
  const now = Date.now() / 1000
  if (typeof raw.exp !== 'number' || now > raw.exp) throw new Error('oidc: token is expired')
  if (typeof raw.nbf === 'number' && now + LEEWAY < raw.nbf) throw new Error('oidc: current time before the nbf (not before) time')
  const alg = String(header.alg)
  if (!(from.algorithms.length > 0 ? from.algorithms : ['RS256']).includes(alg)) throw new Error(`oidc: id token signed with unsupported algorithm, got ${JSON.stringify(alg)}`)
  if (!(await signedByIssuer(from, token, alg, header.kid))) throw new Error('failed to verify signature: failed to verify id token signature')
  const profile = profileFrom(t)
  if (o.accessToken !== undefined && t.atHash) {
    const hash = new Bun.CryptoHasher(alg.endsWith('384') ? 'sha384' : alg.endsWith('512') || alg === 'EdDSA' ? 'sha512' : 'sha256').update(o.accessToken).digest()
    const [got, want] = [Buffer.from(hash.subarray(0, hash.length / 2).toString('base64url')), Buffer.from(t.atHash)]
    if (!safeEqualBytes(got, want)) throw new Error('access token hash does not match value in ID token')
  }
  return { token: t, profile }
}

const NOT_AZURE_CUSTOM = ['aud', 'iss', 'iat', 'nbf', 'exp', 'c_hash', 'at_hash', 'aio', 'nonce', 'rh', 'uti', 'jti', 'ver', 'sub', 'name', 'preferred_username']
/** Issuers differ in which claims they send and in what an address of theirs is worth. */
function profileFrom({ issuer: iss, subject: sub, raw }: IdToken): Profile {
  const s = (name: string) => text(raw, name)
  const email = s('email')
  const base = { iss, sub, provider_id: sub }
  switch (iss) {
    case ISSUERS.google: {
      const [name, picture, hd] = [s('name'), s('picture'), s('hd')]
      return { emails: one(email, raw.email_verified === true || raw.verified_email === true), claims: claims({ ...base, name, picture, avatar_url: picture, full_name: name }, hd ? { hd } : undefined) }
    }
    case ISSUERS.linkedin: {
      const verified = s('email_verified')
      if (!/^(1|t|T|TRUE|true|True|0|f|F|FALSE|false|False)$/.test(verified)) throw new Error(`strconv.ParseBool: parsing ${JSON.stringify(verified)}: invalid syntax`)
      const [given_name, family_name] = [s('given_name'), s('family_name')]
      return { emails: one(email, /^(1|t|true)$/i.test(verified)), claims: claims({ ...base, name: `${given_name} ${family_name}`.trim(), given_name, family_name, locale: s('locale'), picture: s('picture') }) }
    }
    case ISSUERS.kakao:
      return { emails: one(email, true), claims: claims({ ...base, name: s('nickname'), preferred_username: s('nickname'), picture: s('picture') }) }
    case ISSUERS.vercel: {
      const subject = s('global_user_id') ? `global_user_id:${s('global_user_id')}` : sub
      return { emails: [{ email: s('user_email'), verified: true, primary: true }], claims: claims({ iss, sub: subject, provider_id: subject, name: s('user_name'), picture: s('user_avatar_url') }) }
    }
    case ISSUERS.facebook:
      return { emails: one(email, true), claims: claims({ ...base, name: s('name'), picture: s('picture'), email, email_verified: !!email }) }
    case ISSUERS.snapchat: {
      const c = standardClaims(raw)
      if (email) c.email_verified = true
      return { emails: one(email, true), claims: c }
    }
  }
  if (isAzureIssuer(iss)) {
    const edov = raw.xms_edov
    const custom = Object.fromEntries(Object.entries(raw).filter(([k]) => !NOT_AZURE_CUSTOM.includes(k)))
    return { emails: one(email, edov === undefined || edov === null || edov === true || edov === '1' || edov === 'true'), claims: claims({ ...base, preferred_username: s('preferred_username'), full_name: s('name') }, custom) }
  }
  if (isAppleIssuer(iss)) {
    const custom: Json = {}
    if (raw.is_private_email !== undefined && raw.is_private_email !== null) custom.is_private_email = raw.is_private_email === true || /^(1|t|true)$/i.test(String(raw.is_private_email))
    if (typeof raw.auth_time === 'number') custom.auth_time = raw.auth_time
    if (s('transfer_sub')) custom.transfer_sub = s('transfer_sub')
    return { emails: [{ email, verified: true, primary: true }], claims: claims(base, Object.keys(custom).length > 0 ? custom : undefined) }
  }
  return profileOf(standardClaims(raw))
}
