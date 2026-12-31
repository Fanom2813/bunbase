/** What every endpoint of the auth server is given: the request, who is behind it, the configuration, and the database. */
import { safeEqual, sha256Base64Url } from '../../crypto.js'
import { readBody } from '../../http.js'
import { isIP } from 'node:net'
import type { Database } from '../../db/database.js'
import type { Config, LimitName } from './config.js'
import { linkSeal, SEAL } from './crypto.js'
import { verifyToken } from './jwt.js'
import { Issuers } from './oidc.js'
import { badRequest, CommitWith, forbidden, HttpError, internal, NotFound, tooMany, unprocessable, WeakPassword } from './errors.js'
import {
  createIdentity as createIdentityRow, identityOf, insert, isBanned, lookupSession, lookupUser, maybe, NIL, select, sessionFault, highestAal, updateOnly, updateProviders, uuid,
  type Factor, type Identity, type Json, type Session, type Tx, type User,
} from './models.js'

const TRIES = 5
/** Counts requests per client (a bucket that fills up again) and messages per project (so many in each stretch of time). */
export class Limits {
  private buckets = new Map<string, { tokens: number; at: number }>()
  private windows = new Map<string, { from: number; count: number }>()
  private guesses = new Map<string, { wrong: number; at: number }>()
  /** (a client that stays away long enough has a full bucket again: nothing to remember) */
  private sweepAt = 0

  allow(name: string, key: string, rate: { burst: number; perSecond: number }): boolean {
    const now = Date.now()
    if (now > this.sweepAt) {
      for (const [k, b] of this.buckets) if (now - b.at > 3_600_000) this.buckets.delete(k)
      this.sweepAt = now + 60_000
    }
    const id = `${name} ${key}`
    const b = this.buckets.get(id) ?? { tokens: rate.burst, at: now }
    b.tokens = Math.min(rate.burst, b.tokens + ((now - b.at) / 1000) * rate.perSecond)
    b.at = now
    this.buckets.set(id, b)
    if (b.tokens < 1) return false
    b.tokens--
    return true
  }
  /** @param stored what is kept of the code, so that a new one starts afresh @returns whether `right` still counts */
  guess(stored: string, right: boolean): boolean {
    const now = Date.now()
    const g = this.guesses.get(stored)
    if (g && g.wrong >= TRIES) return false
    if (right) return true
    // (a code is short-lived; one that is a day old is none any more)
    if (!g && this.guesses.size >= 10_000) for (const [k, old] of this.guesses) if (now - old.at > 86_400_000) this.guesses.delete(k)
    this.guesses.set(stored, { wrong: (g?.wrong ?? 0) + 1, at: now })
    return false
  }
  allowMessage(kind: string, rate: { events: number; over: number }): boolean {
    const now = Date.now()
    let w = this.windows.get(kind)
    if (!w || now - w.from >= rate.over * 1000) this.windows.set(kind, (w = { from: now, count: 0 }))
    if (w.count >= rate.events) return false
    w.count++
    return true
  }
}

/** What outlives a request. */
export class Shared {
  readonly limits = new Limits()
  readonly issuers: Issuers
  /** @param how what issuers are asked with */
  constructor(how?: typeof fetch) {
    this.issuers = new Issuers(how)
  }
}

export interface Claims extends Json {
  sub?: string
  role?: string
  aud?: string | string[]
  session_id?: string
  client_id?: string
  is_anonymous?: boolean
}
export const audOf = (c: Claims | undefined): string => (Array.isArray(c?.aud) ? c.aud[0] : c?.aud) ?? ''
/** Who an administrator's changes are logged under. */
export type Actor = Pick<User, 'id' | 'email' | 'phone' | 'is_sso_user' | 'raw_user_meta_data'>

/** One request. */
export class Call {
  /** the headers of the answer */
  readonly headers = new Headers()
  params: string[] = []
  claims?: Claims
  user?: User
  session?: Session
  admin?: Actor
  factor?: Factor
  private text?: Promise<string>

  constructor(readonly db: Database, readonly c: Config, readonly req: Request, readonly shared: Shared, readonly now: () => Date, readonly peer: string, readonly url = new URL(req.url)) {}

  // ── database ──
  readonly pool: Tx = { query: (sql, params) => this.db.query(sql, params) }
  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    let kept: Error | undefined
    const out = await this.db.transaction(async (q) => {
      try {
        return await fn({ query: q as Tx['query'] })
      } catch (e) {
        if (!(e instanceof CommitWith)) throw e
        kept = e.error
      }
    })
    if (kept) throw kept
    return out as T
  }

  // ── what was sent ──
  bodyText(): Promise<string> {
    return (this.text ??= readBodyText(this.req))
  }
  /** The JSON body, with only fields of the kinds asked for: Go refuses a body that has another. */
  async body<T extends Record<string, Kind>>(kinds: T): Promise<Fields<T>> {
    const text = await this.bodyText()
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (e) {
      throw badRequest('bad_json', `Could not parse request body as JSON: ${text.trim() === '' ? 'unexpected end of JSON input' : (e as Error).message}`)
    }
    if (raw === null) raw = {}
    if (typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('bad_json', `Could not parse request body as JSON: json: cannot unmarshal ${goKind(raw)} into Go value`)
    const given = raw as Json
    // (Go matches a field's name whatever its case)
    const byName = new Map(Object.entries(given).map(([k, v]) => [k.toLowerCase(), v]))
    const out: Json = {}
    for (const [name, kind] of Object.entries(kinds)) {
      const v = name in given ? given[name] : byName.get(name)
      if (v === undefined || v === null) out[name] = EMPTY[kind]
      else if (!IS[kind](v)) throw badRequest('bad_json', `Could not parse request body as JSON: json: cannot unmarshal ${goKind(v)} into Go struct field .${name} of type ${GO[kind]}`)
      else out[name] = v
    }
    return out as Fields<T>
  }
  /** A parameter of the address or of a posted form. */
  async form(name: string): Promise<string> {
    if (/^application\/x-www-form-urlencoded/i.test(this.req.headers.get('content-type') ?? '') && ['POST', 'PUT', 'PATCH'].includes(this.req.method)) {
      const v = new URLSearchParams(await this.bodyText()).get(name)
      if (v !== null) return v
    }
    return this.url.searchParams.get(name) ?? ''
  }

  // ── who sent it ──
  get ip(): string {
    return this.trustedIp ?? firstIp(this.req.headers.get('x-forwarded-for')) ?? this.peer
  }
  private get trustedIp(): string | undefined {
    if (!this.c.security.trustSbForwardedFor) return undefined
    const first = (this.req.headers.get('sb-forwarded-for') ?? '').split(',')[0].trim()
    return isIP(first) ? first : undefined
  }
  get userAgent(): string {
    return this.req.headers.get('user-agent') ?? ''
  }
  get aud(): string {
    const asked = this.req.headers.get('x-jwt-aud')
    if (asked) return asked
    if (this.claims && !this.c.jwt.adminRoles.includes(this.claims.role ?? '') && audOf(this.claims)) return audOf(this.claims)
    return this.c.jwt.aud
  }
  async readToken(): Promise<void> {
    const token = /^bearer (\S+)$/i.exec(this.req.headers.get('authorization') ?? '')?.[1]
    if (!token) throw new HttpError(401, 'no_authorization', 'This endpoint requires a valid Bearer token')
    const r = await verifyToken(this.c.jwt, token, this.now())
    if ('fault' in r) throw forbidden('bad_jwt', `invalid JWT: unable to parse or verify signature, ${r.fault}`)
    this.claims = r.claims
  }
  private async loadUserAndSession(): Promise<void> {
    const { sub, session_id } = this.claims!
    if (!sub) throw forbidden('bad_jwt', 'invalid claim: missing sub claim')
    if (!UUID.test(sub)) throw badRequest('bad_jwt', 'invalid claim: sub claim must be a UUID')
    const named = session_id && session_id !== NIL
    // side by side: every call of a signed-in user waits for both
    const [user, session] = await Promise.all([
      maybe(lookupUser(this.db, sub)),
      named && UUID.test(session_id) ? maybe(lookupSession(this.db, session_id)) : null,
    ])
    if (!user) throw forbidden('user_not_found', 'User from sub claim in JWT does not exist')
    this.user = user
    if (!named) return
    if (!UUID.test(session_id)) throw forbidden('bad_jwt', 'invalid claim: session_id claim must be a UUID')
    if (!session) throw forbidden('session_not_found', 'Session from session_id claim in JWT does not exist')
    this.session = session
  }
  async authenticate(allowOAuthClient = false): Promise<void> {
    await this.readToken()
    await this.loadUserAndSession()
    if (this.claims!.client_id && !this.session) throw forbidden('bad_jwt', 'invalid JWT: OAuth client tokens must reference a session')
    if (isBanned(this.user!)) throw forbidden('user_banned', 'User is banned')
    if (!allowOAuthClient && this.session?.oauth_client_id) throw OAUTH_CLIENT_REFUSED()
  }
  async authenticateAdmin(): Promise<void> {
    await this.readToken()
    const claims = this.claims!
    if (claims.session_id && claims.session_id !== NIL) {
      await this.loadUserAndSession()
      if (this.session?.oauth_client_id) throw OAUTH_CLIENT_REFUSED()
      if (isBanned(this.user!)) throw forbidden('user_banned', 'User is banned')
      if (this.session && sessionFault(this.session, this.c.sessions, new Date(), undefined, highestAal(this.user!))) throw forbidden('session_expired', 'Session is no longer valid')
    }
    const role = claims.role ?? ''
    if (!this.c.jwt.adminRoles.includes(role)) throw forbidden('not_admin', 'User not allowed')
    this.admin = { id: NIL, email: role, phone: null, is_sso_user: false, raw_user_meta_data: null }
  }
  requireNotAnonymous(): void {
    if (this.claims!.is_anonymous) throw forbidden('no_authorization', 'Anonymous user not allowed to perform these actions')
  }

  // ── how much of it there may be ──
  limit(name: LimitName): void {
    const rate = this.c.limits[name]
    if (!rate) return
    const key = this.trustedIp ?? (this.c.rateLimitHeader ? (this.req.headers.get(this.c.rateLimitHeader) ?? '').split(',')[0].trim() : '')
    if (key && !this.shared.limits.allow(name, key, rate)) throw tooMany('over_request_rate_limit', 'Request rate limit reached')
  }

  /** Whether a typed code is the one that was sent, and may still be tried. */
  guess(stored: string, right: boolean): boolean {
    return this.c.strict && this.c.guessLimit ? this.shared.limits.guess(stored, right) : right
  }

  /** What a link carries for a stored hash. Sealed, or a link made up for a guessed code would get round the limit on guesses. */
  linkToken(hash: string): string {
    return hash && this.c.strict ? hash + linkSeal(this.c.jwt.secret, hash) : hash
  }
  /** The stored hash a link's token is for, or undefined if the token wasn't made here. */
  hashOfLink(token: string): string | undefined {
    if (!this.c.strict) return token
    const hash = token.slice(0, -SEAL)
    return hash && safeEqual(token.slice(-SEAL), linkSeal(this.c.jwt.secret, hash)) ? hash : undefined
  }

  // ── addresses ──
  /** Where links in messages lead: the address the request came in on, if that is one of ours. */
  get externalUrl(): string {
    const hosts = this.c.mailer.externalHosts
    if (hosts.length > 0) {
      const forwarded = this.req.headers.get('x-forwarded-host')
      const host = forwarded || this.url.hostname
      if (hosts.includes(host)) return `${host === 'localhost' && (this.req.headers.get('x-forwarded-proto') === 'http' || this.url.protocol === 'http:') ? 'http' : 'https'}://${host}`
    }
    return this.c.externalUrl
  }
  redirectAllowed(to: string): boolean {
    return redirectAllowed(this.c, to)
  }
  /** Where to send the browser afterwards: what was asked for, else where it came from, if either is allowed; else the site. */
  async referrer(): Promise<string> {
    const asked = this.req.headers.get('redirect_to') || (await this.form('redirect_to'))
    if (this.redirectAllowed(asked) || (this.c.anyRedirect && ownScheme(asked))) return asked
    const from = this.req.headers.get('referer') ?? ''
    return this.redirectAllowed(from) ? from : this.c.siteUrl
  }

  // ── the audit log ──
  async audit(tx: Tx, actor: Actor, action: string, traits?: Json, ip = ''): Promise<void> {
    if (!this.c.auditToPostgres) return
    const name = actor.raw_user_meta_data?.full_name
    const payload = {
      action, actor_id: actor.id, ...(name !== undefined ? { actor_name: name } : {}), actor_username: actor.phone || actor.email || '', actor_via_sso: actor.is_sso_user,
      log_type: LOG_TYPE[action] ?? 'user', ...(traits ? { traits } : {}),
    }
    // the database's clock: a request can leave several entries within a millisecond, and they are read in order
    await tx.query('insert into auth.audit_log_entries (instance_id, id, created_at, ip_address, payload) values ($1, $2, clock_timestamp(), $3, $4::json)', [NIL, uuid(), ip, JSON.stringify(payload)])
  }

  // ── identities ──
  async createIdentity(tx: Tx, u: User, provider: string, data: Json): Promise<Identity> {
    try {
      return await createIdentityRow(tx, u, provider, data)
    } catch (e) {
      throw internal('Error creating identity').because(e)
    }
  }
  /** A first password makes the confirmed address one to sign in with, where the project wants that. */
  async ensureEmailIdentity(tx: Tx, u: User): Promise<void> {
    if (!this.c.experimental.emailIdentityOnPassword || u.is_sso_user || u.is_anonymous || !u.email || !u.email_confirmed_at) return
    const existing = await select<Identity>(tx, 'identities', 'where user_id = $1', [u.id])
    if (existing.some((i) => i.provider === 'email')) return
    u.identities.push(await this.createIdentity(tx, u, 'email', { sub: u.id, email: u.email, email_verified: true, phone_verified: false }))
    await updateProviders(tx, u)
  }

  // ── passwords ──
  async checkPassword(password: string): Promise<void> {
    if (Buffer.byteLength(password) > 72) throw badRequest('validation_failed', 'Password cannot be longer than 72 characters')
    const { minLength, requiredCharacters: sets, hibp } = this.c.password
    const reasons: string[] = []
    const messages: string[] = []
    if ([...password].length < minLength) {
      reasons.push('length')
      messages.push(`Password should be at least ${minLength} characters.`)
    }
    if (sets.some((set) => set && ![...set].some((ch) => password.includes(ch)))) {
      reasons.push('characters')
      messages.push(`Password should contain at least one character of each: ${sets.join(', ')}.`)
    }
    if (hibp.enabled) {
      const pwned = await isPwned(password, hibp.userAgent).catch((e: unknown) => {
        if (hibp.failClosed) throw internal('Unable to perform password strength check with HaveIBeenPwned.org.').because(e)
        console.warn('[bunbase] auth: could not ask HaveIBeenPwned.org about a password; it is allowed:', (e as Error).message)
        return false
      })
      if (pwned) {
        reasons.push('pwned')
        messages.push('Password is known to be weak and easy to guess, please choose a different one.')
      }
    }
    if (reasons.length > 0) throw new WeakPassword(messages.join(' '), reasons)
  }
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const OAUTH_CLIENT_REFUSED = () => forbidden('no_authorization', 'OAuth client access tokens are not allowed to access this endpoint')

const LOG_TYPE: Record<string, string> = Object.fromEntries(
  Object.entries({
    account: ['login', 'login_failed', 'logout', 'invite_accepted'],
    team: ['user_signedup', 'user_invited', 'user_deleted'],
    token: ['token_revoked', 'token_refreshed'],
    factor: [
      'factor_in_progress', 'factor_unenrolled', 'challenge_created', 'verification_attempted', 'factor_deleted', 'factor_updated', 'recovery_codes_generated',
      'recovery_codes_verified', 'recovery_codes_regenerated', 'recovery_codes_deleted',
    ],
  }).flatMap(([type, actions]) => actions.map((a) => [a, type]))
)

// ── the kinds of field a body may have ──
type Kind = 'string' | 'string?' | 'object' | 'boolean' | 'boolean?' | 'number' | 'strings' | 'any'
type Of<K extends Kind> = K extends 'string' ? string : K extends 'string?' ? string | null : K extends 'object' ? Json | null : K extends 'boolean' ? boolean
  : K extends 'boolean?' ? boolean | null : K extends 'number' ? number : K extends 'strings' ? string[] | null : unknown
export type Fields<T extends Record<string, Kind>> = { -readonly [N in keyof T]: Of<T[N]> }
const EMPTY: Record<Kind, unknown> = { string: '', 'string?': null, object: null, boolean: false, 'boolean?': null, number: 0, strings: null, any: undefined }
const isString = (v: unknown) => typeof v === 'string'
const isBoolean = (v: unknown) => typeof v === 'boolean'
const IS: Record<Kind, (v: unknown) => boolean> = {
  string: isString, 'string?': isString, boolean: isBoolean, 'boolean?': isBoolean, number: (v) => typeof v === 'number',
  object: (v) => typeof v === 'object' && !Array.isArray(v), strings: (v) => Array.isArray(v) && v.every(isString), any: () => true,
}
const GO: Record<Kind, string> = { string: 'string', 'string?': 'string', object: 'map[string]interface {}', boolean: 'bool', 'boolean?': 'bool', number: 'int', strings: '[]string', any: 'interface {}' }
const goKind = (v: unknown): string => (Array.isArray(v) ? 'array' : typeof v === 'boolean' ? 'bool' : typeof v)

const MAX_BODY = 1 << 20
const readBodyText = (req: Request): Promise<string> =>
  readBody(req, MAX_BODY, () => new HttpError(413, 'request_entity_too_large', `Request body too large (max ${MAX_BODY} bytes)`)).then((b) => Buffer.from(b).toString('utf8'))
function firstIp(list: string | null): string | undefined {
  return list?.split(',').map((ip) => ip.trim()).find((ip) => isIP(ip))
}

async function isPwned(password: string, userAgent: string): Promise<boolean> {
  const sha1 = new Bun.CryptoHasher('sha1').update(password).digest('hex').toUpperCase()
  const res = await fetch(`https://api.pwnedpasswords.com/range/${sha1.slice(0, 5)}`, { headers: { 'User-Agent': userAgent, 'Add-Padding': 'true' }, signal: AbortSignal.timeout(5000) })
  if (!res.ok) throw new Error(`HaveIBeenPwned.org answered ${res.status}`)
  return (await res.text()).split('\n').some((line) => line.startsWith(sha1.slice(5)) && Number(line.split(':')[1]) > 0)
}

// ── allowed redirects ──
/** (RFC 8252: native apps listen on whichever port is free) */
const ANY_PORT = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])$/i
const LOOPBACK = /^(127(\.\d+){3}|::1|::ffff:127(\.\d+){3})$/i
/** gobwas/glob with `.` and `/` as separators: `*` stops at one, `**` doesn't. */
export function globMatches(pattern: string, text: string): boolean {
  let re = ''
  let depth = 0
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        re += '[^]*'
        while (pattern[i + 1] === '*') i++
      } else re += '[^./]*'
    } else if (ch === '?') re += '[^./]'
    else if (ch === '[') {
      const end = pattern.indexOf(']', i + 1)
      if (end < 0) return false
      const set = pattern.slice(i + 1, end)
      re += `[${set.startsWith('!') ? '^' : ''}${set.replace(/^!/, '').replace(/[\\\]^]/g, '\\$&')}]`
      i = end
    } else if (ch === '{') {
      re += '(?:'
      depth++
    } else if (ch === '}' && depth > 0) {
      re += ')'
      depth--
    } else if (ch === ',' && depth > 0) re += '|'
    else re += (ch === '\\' && i + 1 < pattern.length ? pattern[++i] : ch).replace(/[$()*+.?[\\\]^{|}/]/g, '\\$&')
  }
  try {
    return new RegExp(`^${re}$`, 'u').test(text)
  } catch {
    return false
  }
}
/** An address of its own to go to, and not a script to run. */
const ownScheme = (to: string): boolean => {
  const url = URL.parse(to)
  return !!url && !['javascript:', 'data:', 'vbscript:', 'file:', 'blob:'].includes(url.protocol)
}
export function redirectAllowed(c: Pick<Config, 'siteUrl' | 'uriAllowList'>, to: string): boolean {
  if (!to) return false
  const base = goUrl(c.siteUrl)
  const ref = goUrl(to)
  if (!base || !ref) return false
  // whatever the rules below make of it, a browser has to go to the host that they are asked about
  if (/^https?$/.test(ref.scheme) && /^[\x00-\x7f]*$/.test(ref.host) && (!URL.canParse(to) || new URL(to).hostname !== ref.host.toLowerCase())) return false
  if (base.host === ref.host && base.scheme === ref.scheme && (base.port === ref.port || ANY_PORT.test(ref.host))) return true
  const host = ref.host.replace(/^\[|\]$/g, '')
  if (/^[0-9]+$/.test(host)) return false
  if (isIP(host)) return LOOPBACK.test(host)
  if (/^https?$/i.test(ref.scheme) && !/^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(host)) return false
  const [plain] = to.split('#')
  return c.uriAllowList.some((p) => globMatches(p, plain))
}
/** An address as Go takes it apart: nothing is corrected, so what is compared is what a browser would be given. */
function goUrl(s: string): { scheme: string; host: string; port: string } | null {
  if (/[\x00-\x1f\x7f]/.test(s)) return null
  const m = /^(?:([a-zA-Z][a-zA-Z0-9+.-]*):)?(?:\/\/([^/?#]*))?/.exec(s)!
  // (looked at whole: a browser ends the host at a backslash, so https://evil.test\@good.test is evil.test to it)
  const whole = m[2] ?? ''
  const at = whole.lastIndexOf('@')
  if (/[\s<>"\\^`{|}]/.test(whole) || (at >= 0 && !/^[A-Za-z0-9\-._:~!$&'()*+,;=%@]*$/.test(whole.slice(0, at)))) return null
  const authority = whole.slice(at + 1)
  const h = /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/.exec(authority)
  if (!h || (!m[1] && /^[^/?#]*:/.test(s))) return null
  return { scheme: (m[1] ?? '').toLowerCase(), host: h[1], port: h[2] ?? '' }
}

// ── PKCE ──
export interface FlowState {
  id: string
  user_id: string | null
  auth_code: string | null
  code_challenge_method: string | null
  code_challenge: string | null
  provider_type: string
  provider_access_token: string | null
  provider_refresh_token: string | null
  created_at: Date
  updated_at: Date
  authentication_method: string
  auth_code_issued_at: Date | null
  invite_token: string | null
  referrer: string | null
  oauth_client_state_id: string | null
  linking_target_id: string | null
  email_optional: boolean
}
export function validatePkce(method: string, challenge: string): void {
  if (!challenge !== !method) throw badRequest('validation_failed', 'PKCE flow requires code_challenge_method and code_challenge')
  if (!challenge) return
  if (challenge.length < 43 || challenge.length > 128) throw badRequest('validation_failed', 'code challenge has to be between 43 and 128 characters')
  if (!/^[a-zA-Z._~0-9-]+$/.test(challenge)) throw badRequest('validation_failed', 'code challenge can only contain alphanumeric characters, hyphens, periods, underscores and tildes')
}
export interface Pkce { code_challenge: string; code_challenge_method: string }
export async function createFlowState(tx: Tx, provider: string, method: string, pkce: Pkce, userId: string | null, more: Partial<FlowState> = {}): Promise<FlowState> {
  const how = pkce.code_challenge_method.toLowerCase()
  if (pkce.code_challenge && how !== 's256' && how !== 'plain') throw new Error(`unsupported code_challenge method "${pkce.code_challenge_method}"`)
  const now = new Date()
  const row: FlowState = {
    id: uuid(), user_id: userId, auth_code: pkce.code_challenge ? uuid() : null, code_challenge: pkce.code_challenge || null, code_challenge_method: pkce.code_challenge ? how : null,
    provider_type: provider, provider_access_token: '', provider_refresh_token: '', created_at: now, updated_at: now, authentication_method: method, auth_code_issued_at: null,
    invite_token: null, referrer: null, oauth_client_state_id: null, linking_target_id: null, email_optional: false, ...more,
  }
  await insert(tx, 'flow_state', { ...row })
  return row
}
export async function flowState(tx: Tx, where: string, params: unknown[]): Promise<FlowState | null> {
  return (await select<FlowState>(tx, 'flow_state', `where ${where} limit 1`, params))[0] ?? null
}
export async function issueAuthCode(tx: Tx, u: User, method: string): Promise<string> {
  const f = await flowState(tx, 'user_id = $1 and authentication_method = $2 order by created_at desc', [u.id, method])
  if (!f) throw unprocessable('flow_state_not_found', 'No valid flow state found for user.')
  if (!f.code_challenge) throw unprocessable('flow_state_not_found', 'Flow state does not have an auth code (not a PKCE flow).')
  f.auth_code_issued_at = new Date()
  await updateOnly(tx, 'flow_state', f, 'auth_code_issued_at')
  return f.auth_code!
}

/** Lock a PKCE flow as a sign-in finishes and mark it claimed by `u`, recording any extra `more` columns. @returns its auth code */
export async function claimFlowState(tx: Tx, flow: FlowState, u: User, more: Partial<FlowState> = {}): Promise<string | null> {
  await tx.query('select id from auth.flow_state where id = $1 for update', [flow.id])
  const now = await flowState(tx, 'id = $1', [flow.id])
  if (!now) throw internal('Flow State not found')
  if (now.user_id) throw badRequest('flow_state_already_used', 'State has already been used')
  Object.assign(now, more, { user_id: u.id })
  await updateOnly(tx, 'flow_state', now, 'user_id', ...(Object.keys(more) as (keyof FlowState)[]))
  return now.auth_code
}
/** @returns what is wrong with the verifier, if anything */
export function pkceFault(challenge: string, method: string, verifier: string): string | null {
  const got = method.toLowerCase() === 's256' ? sha256Base64Url(verifier) : verifier
  return safeEqual(got, challenge) ? null : 'code challenge does not match previously saved code verifier'
}

