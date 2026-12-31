/** GoTrue's models package: the rows of the auth schema and what is done with them. Rows keep their column names. */
import { randomBytes, sha256Base64Url, toBase64Url } from '../../crypto.js'
import type { Database } from '../../db/database.js'
import type { EngineTx } from '../../db/engine.js'
import { decryptString, encryptString, parseRefreshToken, secureAlphanumeric, signatureValid, type CountedToken, type Encryption } from './crypto.js'
import { NotFound } from './errors.js'

export type Tx = Pick<EngineTx, 'query'>
export type Json = Record<string, unknown>
type Time = Date | null

export interface Identity {
  id: string
  provider_id: string
  user_id: string
  identity_data: Json
  provider: string
  last_sign_in_at: Time
  created_at: Date
  updated_at: Date
  email: string | null
}
export interface Factor {
  id: string
  user_id: string
  friendly_name: string | null
  factor_type: 'totp' | 'phone' | 'webauthn' | 'recovery_code'
  status: 'unverified' | 'verified'
  created_at: Date
  updated_at: Date
  secret: string | null
  phone: string | null
  last_challenged_at: Time
  web_authn_credential: Json | null
  web_authn_aaguid: string | null
  last_webauthn_challenge_data: Json | null
}
export interface User {
  id: string
  aud: string | null
  role: string | null
  email: string | null
  encrypted_password: string | null
  email_confirmed_at: Time
  invited_at: Time
  confirmation_token: string | null
  confirmation_sent_at: Time
  recovery_token: string | null
  recovery_sent_at: Time
  email_change_token_new: string | null
  email_change: string | null
  email_change_sent_at: Time
  email_change_token_current: string | null
  email_change_confirm_status: number | null
  last_sign_in_at: Time
  raw_app_meta_data: Json | null
  raw_user_meta_data: Json | null
  created_at: Date
  updated_at: Date
  phone: string | null
  phone_confirmed_at: Time
  phone_change: string | null
  phone_change_token: string | null
  phone_change_sent_at: Time
  confirmed_at: Time
  banned_until: Time
  reauthentication_token: string | null
  reauthentication_sent_at: Time
  is_sso_user: boolean
  deleted_at: Time
  is_anonymous: boolean
  identities: Identity[]
  factors: Factor[]
}
export interface Session {
  id: string
  user_id: string
  created_at: Date
  updated_at: Date
  factor_id: string | null
  aal: string | null
  not_after: Time
  refreshed_at: Time
  user_agent: string | null
  ip: string | null
  tag: string | null
  oauth_client_id: string | null
  refresh_token_hmac_key: string | null
  refresh_token_counter: number | null
  scopes: string | null
  amr: { method: string; at: Date }[]
}
export interface RefreshToken {
  id: string
  token: string
  user_id: string
  parent: string | null
  session_id: string | null
  revoked: boolean
  created_at: Date
  updated_at: Date
}

export const NIL = '00000000-0000-0000-0000-000000000000'
export const uuid = (): string => crypto.randomUUID()
const JSON_COLUMNS = new Set(['raw_app_meta_data', 'raw_user_meta_data', 'identity_data', 'web_authn_credential', 'last_webauthn_challenge_data', 'payload', 'web_authn_session_data', 'session_data', 'attribute_mapping'])

// ── reading and writing rows ──
/** `T[]` of `auth.<table>`, times as dates. */
export async function insert(tx: Tx, table: string, row: Json): Promise<void> {
  const cols = Object.keys(row)
  await tx.query(`insert into auth.${table} (${cols.join(', ')}) values (${cols.map((c, i) => `$${i + 1}${JSON_COLUMNS.has(c) ? '::jsonb' : ''}`).join(', ')})`, cols.map((c) => row[c]))
}
/** pop's `UpdateOnly`: the row's columns as they are on the object now, and `updated_at`. */
export async function updateOnly<T extends { id: string; updated_at: Date }>(tx: Tx, table: string, row: T, ...cols: (keyof T & string)[]): Promise<void> {
  row.updated_at = new Date()
  const all = [...cols, 'updated_at'] as (keyof T & string)[]
  await tx.query(
    `update auth.${table} set ${all.map((c, i) => `${c} = $${i + 2}${JSON_COLUMNS.has(c) ? '::jsonb' : ''}`).join(', ')} where id = $1`,
    [row.id, ...all.map((c) => row[c])]
  )
}
/** Postgres's json has no zone for a `timestamp` (such as `sessions.refreshed_at`), which holds UTC; `new Date` would take it for local time. */
const dateOf = (v: string): Date => new Date(/(Z|[+-]\d\d(:?\d\d)?)$/i.test(v) ? v : `${v}Z`)
const dated = <T extends object>(rows: T[]): T[] => {
  for (const r of rows as Record<string, unknown>[]) for (const k in r) if ((k.endsWith('_at') || k === 'not_after' || k.endsWith('_until')) && typeof r[k] === 'string') r[k] = dateOf(r[k] as string)
  return rows
}
export async function select<T extends object>(tx: Tx, table: string, where: string, params: unknown[]): Promise<T[]> {
  return dated((await tx.query<T>(`select * from auth.${table} ${where}`, params)).rows)
}

// ── users ──
/** One user with its identities and factors, in one trip. */
const USER = `select u.*,
  (select coalesce(json_agg(i order by i.created_at, i.id), '[]') from auth.identities i where i.user_id = u.id) as identities,
  (select coalesce(json_agg(f order by f.created_at, f.id), '[]') from auth.mfa_factors f where f.user_id = u.id) as factors
  from auth.users u`
export async function users(tx: Tx, where: string, params: unknown[]): Promise<User[]> {
  return whole((await tx.query<User>(`${USER} where u.instance_id = '${NIL}' and ${where}`, params)).rows)
}
function whole(rows: User[]): User[] {
  for (const u of rows) {
    dated(u.identities)
    dated(u.factors)
  }
  return dated(rows)
}
async function findUser(tx: Tx, where: string, params: unknown[]): Promise<User> {
  const [u] = await users(tx, `${where} limit 1`, params)
  if (!u) throw new NotFound('User not found')
  return u
}
export const userById = (tx: Tx, id: string) => findUser(tx, 'u.id = $1', [id])
/** {@link userById} for every call of a signed-in user: outside a transaction, and with a plan that is kept if the engine can. */
export async function lookupUser(db: Database, id: string): Promise<User> {
  const u = await db.lookup<User>(`${USER} where u.instance_id = '${NIL}' and u.id = $1`, [id])
  if (!u) throw new NotFound('User not found')
  return whole([u])[0]
}
export const userByEmail = (tx: Tx, email: string, aud: string) => findUser(tx, 'lower(u.email) = $1 and u.aud = $2 and u.is_sso_user = false', [email.toLowerCase(), aud])
export const userByPhone = (tx: Tx, phone: string, aud: string) => findUser(tx, 'u.phone = $1 and u.aud = $2 and u.is_sso_user = false', [phone, aud])
export const userByPhoneChange = (tx: Tx, phone: string, aud: string) => findUser(tx, 'u.phone_change = $1 and u.aud = $2 and u.is_sso_user = false', [phone, aud])
/** `null` instead of {@link NotFound}. */
export const maybe = <T>(p: Promise<T>): Promise<T | null> => p.catch((e) => {
  if (e instanceof NotFound) return null
  throw e
})

export function newUser(o: { email?: string; phone?: string; aud: string; data?: Json | null }): User {
  const now = new Date()
  return {
    id: uuid(), aud: o.aud, role: '', email: o.email?.toLowerCase() || null, phone: o.phone || null, encrypted_password: '',
    raw_user_meta_data: o.data ?? {}, raw_app_meta_data: {}, identities: [], factors: [], created_at: now, updated_at: now, is_sso_user: false, is_anonymous: false,
    email_confirmed_at: null, invited_at: null, confirmation_token: '', confirmation_sent_at: null, recovery_token: '', recovery_sent_at: null,
    email_change_token_new: '', email_change: '', email_change_sent_at: null, email_change_token_current: '', email_change_confirm_status: 0, last_sign_in_at: null,
    phone_confirmed_at: null, phone_change: '', phone_change_token: '', phone_change_sent_at: null, confirmed_at: null, banned_until: null,
    reauthentication_token: '', reauthentication_sent_at: null, deleted_at: null,
  }
}
export async function createUser(tx: Tx, u: User): Promise<void> {
  const { identities: _i, factors: _f, confirmed_at: _c, ...row } = u
  await insert(tx, 'users', { instance_id: NIL, ...row })
}

export const isBanned = (u: User): boolean => u.banned_until !== null && Date.now() < u.banned_until.getTime()
export const hasPassword = (u: User): boolean => !!u.encrypted_password
export const highestAal = (u: User): string => (u.factors.some((f) => f.status === 'verified') ? 'aal2' : 'aal1')

/** A null value removes the key. */
function mergeInto(target: Json | null, updates: Json): Json {
  if (!target) return updates
  for (const [k, v] of Object.entries(updates)) {
    if (v === null || v === undefined) delete target[k]
    else target[k] = v
  }
  return target
}
export async function updateUserMeta(tx: Tx, u: User, updates: Json): Promise<void> {
  u.raw_user_meta_data = mergeInto(u.raw_user_meta_data, updates)
  await updateOnly(tx, 'users', u, 'raw_user_meta_data')
}
export async function updateAppMeta(tx: Tx, u: User, updates: Json): Promise<void> {
  u.raw_app_meta_data = mergeInto(u.raw_app_meta_data, updates)
  await updateOnly(tx, 'users', u, 'raw_app_meta_data')
}
export async function updateProviders(tx: Tx, u: User): Promise<void> {
  const { rows } = await tx.query<{ provider: string }>('select provider from auth.identities where user_id = $1 order by created_at asc', [u.id])
  const providers = [...new Set(rows.map((r) => r.provider))]
  await updateAppMeta(tx, u, { providers, ...(providers.length > 0 ? { provider: providers[0] } : {}) })
}

const NO_TOKENS = {
  confirmation_token: '', confirmation_sent_at: null, recovery_token: '', recovery_sent_at: null, email_change_token_current: '', email_change_token_new: '',
  email_change_sent_at: null, phone_change_token: '', phone_change_sent_at: null, reauthentication_token: '', reauthentication_sent_at: null,
}
const TOKENS = Object.keys(NO_TOKENS) as (keyof typeof NO_TOKENS)[]
/** Every code and link sent to the user stops working, and an address they were changing to is forgotten. */
export async function clearPending(tx: Tx, u: User): Promise<void> {
  Object.assign(u, NO_TOKENS, { email_change: '', email_change_confirm_status: 0, phone_change: '' })
  await updateOnly(tx, 'users', u, 'email_change', 'email_change_confirm_status', 'phone_change', ...TOKENS)
  await clearOneTimeTokens(tx, u.id)
}
/** Stores the password on `u`; every other session ends, or all of them without `keepSession`. */
export async function savePassword(tx: Tx, u: User, keepSession?: string): Promise<void> {
  Object.assign(u, NO_TOKENS)
  await updateOnly(tx, 'users', u, 'encrypted_password', ...TOKENS)
  await clearOneTimeTokens(tx, u.id)
  if (keepSession) await tx.query('delete from auth.sessions where id != $1 and user_id = $2', [keepSession, u.id])
  else await logout(tx, u.id)
}
export async function confirmUser(tx: Tx, u: User): Promise<void> {
  u.confirmation_token = ''
  u.email_confirmed_at = new Date()
  await updateOnly(tx, 'users', u, 'confirmation_token', 'email_confirmed_at')
  await updateUserMeta(tx, u, { email_verified: true })
  await clearOneTimeTokens(tx, u.id)
}
/** A password set before the address was confirmed may be someone else's. */
export async function clearUnconfirmedPassword(tx: Tx, u: User): Promise<void> {
  if (u.email_confirmed_at || !hasPassword(u)) return
  u.encrypted_password = null
  await updateOnly(tx, 'users', u, 'encrypted_password')
}
export async function confirmPhone(tx: Tx, u: User): Promise<void> {
  u.confirmation_token = ''
  u.phone_confirmed_at = new Date()
  await updateOnly(tx, 'users', u, 'confirmation_token', 'phone_confirmed_at')
  await clearOneTimeTokens(tx, u.id)
}
export async function confirmEmailChange(tx: Tx, u: User): Promise<void> {
  const email = u.email_change ?? ''
  Object.assign(u, { email: email || null, email_change: '', email_change_token_current: '', email_change_token_new: '', email_change_confirm_status: 0 })
  await updateOnly(tx, 'users', u, 'email', 'email_change', 'email_change_token_current', 'email_change_token_new', 'email_change_confirm_status')
  await clearOneTimeTokens(tx, u.id)
  if (!u.email_confirmed_at) await confirmUser(tx, u)
  const identity = await maybe(identityOf(tx, u.id, 'email'))
  if (!identity || !('email' in identity.identity_data)) return
  identity.identity_data.email = email.toLowerCase()
  await updateOnly(tx, 'identities', identity, 'identity_data')
}
export async function confirmPhoneChange(tx: Tx, u: User): Promise<void> {
  const phone = u.phone_change ?? ''
  Object.assign(u, { phone: phone || null, phone_change: '', phone_change_token: '', phone_confirmed_at: new Date() })
  await updateOnly(tx, 'users', u, 'phone', 'phone_change', 'phone_change_token', 'phone_confirmed_at')
  await clearOneTimeTokens(tx, u.id)
  const identity = await maybe(identityOf(tx, u.id, 'phone'))
  if (!identity) return
  if ('phone' in identity.identity_data) identity.identity_data.phone = phone
  await updateOnly(tx, 'identities', identity, 'identity_data')
}
/** What was signed up with but never confirmed goes when someone proves the address another way. */
export async function removeUnconfirmedIdentities(tx: Tx, u: User, keep: Identity): Promise<void> {
  if (keep.provider !== 'email' && keep.provider !== 'phone') {
    u.encrypted_password = null
    await updateOnly(tx, 'users', u, 'encrypted_password')
  }
  u.raw_user_meta_data = keep.identity_data
  await updateOnly(tx, 'users', u, 'raw_user_meta_data')
  for (const i of u.identities) if (i.id !== keep.id) await tx.query('delete from auth.identities where id = $1', [i.id])
  await updateProviders(tx, u)
}
/** After an identity is gone: the address becomes one the user still has an identity for. @returns false when none is free */
export async function emailFromIdentities(tx: Tx, u: User, autoconfirm: boolean): Promise<boolean> {
  const identities = await select<Identity>(tx, 'identities', 'where user_id = $1', [u.id])
  if (identities.some((i) => (i.email ?? '') === (u.email ?? ''))) return true
  const verified = (i: Identity) => i.identity_data.email_verified === true
  const rank = (i: Identity) => (!i.email ? 2 : verified(i) ? 0 : 1)
  identities.sort((a, b) => rank(a) - rank(b) || a.created_at.getTime() - b.created_at.getTime() || (a.id < b.id ? -1 : 1))
  let primary: Identity | undefined
  for (const i of identities) {
    if (await maybe(userByEmail(tx, i.email ?? '', u.aud ?? ''))) continue
    primary = i
    break
  }
  if (!primary) return false
  u.email = primary.email || null
  await updateOnly(tx, 'users', u, 'email')
  await clearPending(tx, u)
  if (!primary.email || (!verified(primary) && !autoconfirm)) {
    u.email_confirmed_at = null
    await updateOnly(tx, 'users', u, 'email_confirmed_at')
    await updateUserMeta(tx, u, { email_verified: false })
  }
  return true
}
const obfuscate = (id: string, v: string): string => sha256Base64Url(id + v)
/** The row stays, so that its id is never given again; what identifies the person does not. */
export async function softDelete(tx: Tx, u: User): Promise<void> {
  Object.assign(u, {
    email: obfuscate(u.id, u.email ?? ''), phone: obfuscate(u.id, u.phone ?? '').slice(0, 15), email_change: obfuscate(u.id, u.email_change ?? ''),
    phone_change: obfuscate(u.id, u.phone_change ?? '').slice(0, 15), encrypted_password: null, confirmation_token: '', recovery_token: '',
    email_change_token_current: '', email_change_token_new: '', phone_change_token: '', deleted_at: new Date(), raw_user_meta_data: {}, raw_app_meta_data: {},
  } satisfies Partial<User>)
  await updateOnly(
    tx, 'users', u, 'email', 'phone', 'encrypted_password', 'email_change', 'phone_change', 'confirmation_token', 'recovery_token',
    'email_change_token_current', 'email_change_token_new', 'phone_change_token', 'deleted_at', 'raw_user_meta_data', 'raw_app_meta_data'
  )
  await clearOneTimeTokens(tx, u.id)
  await logout(tx, u.id)
  for (const i of await select<Identity>(tx, 'identities', 'where user_id = $1', [u.id]))
    await tx.query(`update auth.identities set identity_data = '{}', provider_id = $1 where id = $2`, [obfuscate(i.user_id, `${i.provider}:${i.provider_id}`), i.id])
}

// ── identities ──
export async function identityOf(tx: Tx, providerId: string, provider: string): Promise<Identity> {
  const [i] = await select<Identity>(tx, 'identities', 'where provider_id = $1 and provider = $2', [providerId, provider])
  if (!i) throw new NotFound('Identity not found')
  return i
}
export async function createIdentity(tx: Tx, u: User, provider: string, data: Json): Promise<Identity> {
  if (typeof data.sub !== 'string') throw new Error('error missing provider id')
  if (typeof data.email === 'string') data.email = data.email.toLowerCase()
  const now = new Date()
  const row = { id: uuid(), provider_id: data.sub, user_id: u.id, identity_data: data, provider, last_sign_in_at: now, created_at: now, updated_at: now }
  await insert(tx, 'identities', row)
  return { ...row, email: typeof data.email === 'string' ? data.email : null }
}
export async function updateIdentityData(tx: Tx, i: Identity, updates: Json): Promise<void> {
  i.identity_data = mergeInto(i.identity_data, updates)
  await tx.query('update auth.identities set identity_data = $1::jsonb where id = $2', [i.identity_data, i.id])
}
export const linkingDomain = (provider: string, domains: Record<string, string>): string => (provider.startsWith('sso:') ? provider : (domains[provider] ?? 'default'))

/** Someone else who already has the address, through the account or through one of its identities. */
export async function duplicateEmail(tx: Tx, email: string, aud: string, current: User | null, domains: Record<string, string>): Promise<User | null> {
  const others = await select<Identity>(tx, 'identities', 'where email = $1', [email.toLowerCase()])
  for (const id of new Set(others.filter((i) => linkingDomain(i.provider, domains) === 'default').map((i) => i.user_id))) {
    if (id === current?.id) continue
    const u = await userById(tx, id)
    if (u.aud === aud) return u
  }
  return maybe(userByEmail(tx, email, aud))
}

// ── one-time tokens ──
export type OneTimeTokenType = 'confirmation_token' | 'reauthentication_token' | 'recovery_token' | 'email_change_token_new' | 'email_change_token_current' | 'phone_change_token'
export interface OneTimeToken { id: string; user_id: string; token_type: OneTimeTokenType; token_hash: string; relates_to: string; created_at: Date; updated_at: Date; expires_at: Time }
export const PKCE_PREFIX = 'pkce_'
export const clearOneTimeTokens = (tx: Tx, userId: string) => tx.query('delete from auth.one_time_tokens where user_id = $1', [userId])
export const clearOneTimeToken = (tx: Tx, userId: string, type: OneTimeTokenType) => tx.query('delete from auth.one_time_tokens where token_type = $1 and user_id = $2', [type, userId])
export async function createOneTimeToken(tx: Tx, userId: string, relatesTo: string, hash: string, type: OneTimeTokenType, seconds?: number): Promise<void> {
  await clearOneTimeToken(tx, userId, type)
  await insert(tx, 'one_time_tokens', {
    id: uuid(), user_id: userId, token_type: type, token_hash: hash, relates_to: relatesTo.toLowerCase(), expires_at: seconds === undefined ? null : new Date(Date.now() + seconds * 1000),
  })
}
/** @param pkce also finds the hash as a PKCE flow stores it */
export async function oneTimeToken(tx: Tx, hash: string, types: OneTimeTokenType[], pkce = false): Promise<OneTimeToken> {
  const [t] = await select<OneTimeToken>(
    tx, 'one_time_tokens', 'where token_type::text = any(string_to_array($1, \',\')) and token_hash in ($2, $3) order by token_hash = $2 desc limit 1',
    [types.join(','), hash, pkce ? PKCE_PREFIX + hash : hash]
  )
  if (!t) throw new NotFound('One-time token not found')
  return t
}
export const userByOneTimeToken = async (tx: Tx, hash: string, ...types: OneTimeTokenType[]): Promise<User> => userById(tx, (await oneTimeToken(tx, hash, types)).user_id)
export async function userForEmailChange(tx: Tx, hash: string, secure: boolean): Promise<User> {
  const t = (secure ? await maybe(oneTimeToken(tx, hash, ['email_change_token_current'], true)) : null) ?? (await oneTimeToken(tx, hash, ['email_change_token_new'], true))
  return userById(tx, t.user_id)
}

// ── sessions ──
export interface Grant { factorId?: string | null; notAfter?: Date | null; tag?: string | null; oauthClientId?: string | null; scopes?: string | null; userAgent: string; ip: string }
export function newSession(userId: string, g: Grant): Session {
  const now = new Date()
  return {
    id: uuid(), user_id: userId, created_at: now, updated_at: now, factor_id: g.factorId ?? null, aal: 'aal1', not_after: g.notAfter ?? null, refreshed_at: null,
    user_agent: g.userAgent || null, ip: g.ip || null, tag: g.tag || null, oauth_client_id: g.oauthClientId ?? null, refresh_token_hmac_key: null, refresh_token_counter: null,
    scopes: g.scopes || null, amr: [],
  }
}
export async function createSession(tx: Tx, { amr: _, ...row }: Session): Promise<void> {
  await insert(tx, 'sessions', row)
}
const SESSION = `select s.*, (select coalesce(json_agg(json_build_object('method', a.authentication_method, 'at', a.updated_at)), '[]') from auth.mfa_amr_claims a where a.session_id = s.id) as amr
       from auth.sessions s where s.id = $1`
/** @param lock skips a session that another request holds: it counts as not found, and the caller tries again */
export async function sessionById(tx: Tx, id: string, lock = false): Promise<Session> {
  if (lock && (await tx.query('select id from auth.sessions where id = $1 limit 1 for update skip locked', [id])).rows.length === 0) throw new NotFound('Session not found')
  return sessionOf((await tx.query<Session>(SESSION, [id])).rows[0])
}
/** {@link sessionById}, as {@link lookupUser} is to {@link userById}. */
export const lookupSession = async (db: Database, id: string): Promise<Session> => sessionOf(await db.lookup<Session>(SESSION, [id]))
function sessionOf(s: Session | undefined): Session {
  if (!s) throw new NotFound('Session not found')
  s.amr = s.amr.map((a) => ({ method: a.method, at: new Date(a.at) }))
  if (s.refresh_token_counter !== null) s.refresh_token_counter = Number(s.refresh_token_counter)
  return dated([s])[0]
}
export const logout = (tx: Tx, userId: string) => tx.query('delete from auth.sessions where user_id = $1', [userId])
export const logoutSession = (tx: Tx, id: string) => tx.query('delete from auth.sessions where id = $1', [id])
/** Proving one factor ends the user's sessions that proved less. */
export const logoutBelow = (tx: Tx, userId: string, aal: string) =>
  tx.query('delete from auth.sessions where user_id = $1 and (aal is null or aal < $2::auth.aal_level) and oauth_client_id is null', [userId, aal])
export async function addClaim(tx: Tx, sessionId: string, method: string): Promise<void> {
  await tx.query(
    `insert into auth.mfa_amr_claims (id, session_id, created_at, updated_at, authentication_method) values ($1, $2, $3, $3, $4)
     on conflict on constraint mfa_amr_claims_session_id_authentication_method_pkey do update set updated_at = $3`,
    [uuid(), sessionId, new Date(), method]
  )
}
const SECOND_FACTORS = new Set(['totp', 'mfa/phone', 'mfa/webauthn', 'mfa/recovery_code'])
export interface AmrEntry { method: string; timestamp: number; provider?: string }
export function aalAndAmr(s: Session, u: User): { aal: string; amr: AmrEntry[] } {
  const sso = u.identities.length === 1 && u.identities[0].provider.startsWith('sso:') ? u.identities[0].provider.slice(4) : undefined
  const amr = s.amr.map((a): AmrEntry => ({ method: a.method, timestamp: Math.floor(a.at.getTime() / 1000), ...(a.method === 'sso/saml' && sso ? { provider: sso } : {}) }))
  return { aal: s.amr.some((a) => SECOND_FACTORS.has(a.method)) ? 'aal2' : 'aal1', amr: amr.sort((a, b) => b.timestamp - a.timestamp) }
}
export function lastRefreshedAt(s: Session, tokenTime?: Date): Date {
  return s.refreshed_at ?? (tokenTime && tokenTime > s.created_at ? tokenTime : s.created_at)
}
export interface Validity { timebox?: number; inactivity?: number; allowLowAal?: number }
/** Limits in seconds. */
export function sessionFault(s: Session, limits: Validity, now: Date, tokenTime: Date | undefined, highest: string): 'expired' | 'inactive' | 'low-aal' | null {
  const past = (from: Date, seconds: number) => now.getTime() >= from.getTime() + seconds * 1000
  if (s.not_after && now > s.not_after) return 'expired'
  if (limits.timebox && past(s.created_at, limits.timebox)) return 'expired'
  if (limits.inactivity && past(lastRefreshedAt(s, tokenTime), limits.inactivity)) return 'inactive'
  if (limits.allowLowAal && (s.aal ?? 'aal1') < highest && past(s.created_at, limits.allowLowAal)) return 'low-aal'
  return null
}
export const sessionTag = (s: Session, tags: string[]): string => (s.tag && tags.includes(s.tag) ? s.tag : (tags[0] ?? ''))

// ── refresh tokens ──
export function setupCounter(s: Session, e: Encryption): void {
  const key = toBase64Url(randomBytes(32))
  s.refresh_token_hmac_key = e.encrypt ? encryptString(s.id, key, e) : key
  s.refresh_token_counter = 0
}
export function sessionKey(s: Session, e: Encryption): { key: Buffer; reencrypt: boolean } {
  const stored = s.refresh_token_hmac_key!
  const open = decryptString(s.id, stored, e)
  return { key: Buffer.from(open?.value ?? stored, 'base64url'), reencrypt: e.encrypt && (open?.reencrypt ?? true) }
}
export type Presented = { kind: 'stored'; token: RefreshToken } | { kind: 'counted'; token: CountedToken }
/** Whose refresh token this is. The session is null when it has ended. */
export async function byRefreshToken(tx: Tx, e: Encryption, raw: string, lock: boolean): Promise<{ user: User; presented: Presented; session: Session | null }> {
  if (raw.length < 12) throw new NotFound('Session not found')
  // (longer ones that aren't signed are from before the schema was GoTrue's: they are looked up like the short ones)
  const token = raw.length > 12 ? parseRefreshToken(raw) : null
  if (token) {
    const session = await sessionById(tx, token.sessionId, lock)
    if (session.refresh_token_hmac_key === null || session.refresh_token_counter === null) throw new NotFound('Session not found')
    const { key, reencrypt } = sessionKey(session, e)
    if (!signatureValid(token, key)) throw new NotFound('Session not found')
    if (reencrypt && lock) {
      session.refresh_token_hmac_key = encryptString(session.id, key.toString('base64url'), e)
      await updateOnly(tx, 'sessions', session, 'refresh_token_hmac_key')
    }
    return { user: await userById(tx, session.user_id), presented: { kind: 'counted', token }, session }
  }
  const [stored] = await select<RefreshToken>(tx, 'refresh_tokens', `where token = $1 limit 1${lock ? ' for update skip locked' : ''}`, [raw])
  if (!stored) throw new NotFound('Refresh Token not found')
  const user = await userById(tx, stored.user_id)
  const id = stored.session_id
  const session = !id || id === NIL ? null : lock ? await sessionById(tx, id, true) : await maybe(sessionById(tx, id))
  return { user, presented: { kind: 'stored', token: stored }, session }
}
export async function createRefreshToken(tx: Tx, u: User, old: RefreshToken | null, g: Grant): Promise<RefreshToken> {
  let sessionId = old?.session_id ?? null
  if (!sessionId) {
    const s = newSession(u.id, g)
    await createSession(tx, s)
    sessionId = s.id
  }
  const now = new Date()
  const row = { token: secureAlphanumeric(12), user_id: u.id, parent: old?.token ?? null, session_id: sessionId, revoked: false, created_at: now, updated_at: now }
  const { rows } = await tx.query<{ id: string }>(
    `insert into auth.refresh_tokens (instance_id, token, user_id, parent, session_id, revoked, created_at, updated_at) values ('${NIL}', $1, $2, $3, $4, $5, $6, $7) returning id::text`,
    [row.token, row.user_id, row.parent, row.session_id, row.revoked, now, now]
  )
  await updateOnly(tx, 'users', u, 'last_sign_in_at')
  return { id: rows[0].id, ...row }
}
export async function activeToken(tx: Tx, sessionId: string): Promise<RefreshToken | null> {
  return (await select<RefreshToken>(tx, 'refresh_tokens', 'where session_id = $1 and revoked is false order by id desc limit 1', [sessionId]))[0] ?? null
}
export async function revokeFamily(tx: Tx, t: RefreshToken): Promise<void> {
  if (t.session_id) return void (await tx.query('update auth.refresh_tokens set revoked = true, updated_at = now() where session_id = $1 and revoked = false', [t.session_id]))
  await tx.query(
    `with recursive family as (
       select id, token from auth.refresh_tokens where parent = $1
       union select r.id, r.token from auth.refresh_tokens r join family f on f.token = r.parent
     ) update auth.refresh_tokens r set revoked = true from family where family.id = r.id`, [t.token])
}
