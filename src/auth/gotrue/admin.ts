/** What a project's own server may do: look after its users, and read the audit log. */
import { UUID, type Call } from './api.js'
import { checkHashFormat, generateOtp, hashPassword, tokenHash } from './crypto.js'
import { badRequest, DUPLICATE_EMAIL, internal, json, notFound, unprocessable } from './errors.js'
import { afterUserCreated, beforeUserCreated } from './hooks.js'
import { factorJson, goQuery, goTime, userJson } from './json.js'
import { actionLink, saveOneTimeToken, validEmail, validPhone } from './mail.js'
import { deleteFactor, downgradeSessions, removeOrphanedCodes } from './mfa.js'
import {
  clearPending, confirmPhone, confirmUser, createUser, duplicateEmail, hasPassword, identityOf, logout, maybe, newUser, NIL, savePassword, softDelete, updateAppMeta, updateIdentityData, updateOnly,
  updateUserMeta, userByEmail, userById, userByPhone, users, type Json, type OneTimeTokenType, type Tx, type User,
} from './models.js'
import { accountData, checkSignup, createInvited, NOBODY_KNOWS, orFail, randomPassword } from './signup.js'
import { storedPassword } from './token.js'

export async function loadUser(k: Call, id: string): Promise<void> {
  if (!UUID.test(id)) throw notFound('validation_failed', 'user_id must be an UUID')
  const u = await maybe(userById(k.pool, id)).catch(orFail('Database error loading user'))
  if (!u) throw notFound('user_not_found', 'User not found')
  k.user = u
}

// ── lists ──
const MAX_UINT = 18446744073709551615n
function uint(k: Call, name: string, fallback: number): number {
  const raw = k.url.searchParams.get(name)
  if (!raw) return fallback
  const fault = !/^\d+$/.test(raw) ? 'invalid syntax' : BigInt(raw) > MAX_UINT ? 'value out of range' : null
  if (fault) throw new Error(`strconv.ParseUint: parsing ${JSON.stringify(raw)}: ${fault}`)
  return Number(raw)
}
interface Page { page: number; perPage: number }
function pageOf(k: Call): Page {
  try {
    return { page: uint(k, 'page', 1), perPage: uint(k, 'per_page', 50) }
  } catch (e) {
    throw badRequest('validation_failed', `Bad Pagination Parameters: ${(e as Error).message}`)
  }
}
/** What is asked of the database; a page of nothing is a page of 20 there. */
const slice = ({ page, perPage }: Page): string => {
  const size = Math.min(perPage || 20, 2 ** 31)
  return `limit ${size} offset ${BigInt(Math.max(page, 1) - 1) * BigInt(size)}`
}
function linkTo(k: Call, params: Record<string, string>): string {
  const q = new URLSearchParams(k.url.searchParams)
  for (const [name, v] of Object.entries(params)) q.set(name, v)
  return `<${k.url.pathname}?${goQuery(q)}>`
}
function pageHeaders(k: Call, { page, perPage }: Page, count: number): void {
  const pages = Math.ceil(count / (perPage || 20))
  k.headers.set('Link', `${pages > page ? `${linkTo(k, { page: String(page + 1) })}; rel="next", ` : ''}${linkTo(k, { page: String(pages) })}; rel="last"`)
  k.headers.set('X-Total-Count', String(count))
}
function direction(k: Call): string[] {
  const asked = k.url.searchParams.getAll('sort')
  if (asked.length === 0) return ['desc']
  return asked.map((value) => {
    const [, field, dir] = /^([^ ]*)(?: ([^]*))?$/.exec(value)!
    const bad = (what: string) => badRequest('validation_failed', `Bad Sort Parameters: ${what}`)
    if (field !== 'created_at') throw bad(`bad field for sort '${field}'`)
    if (dir !== undefined && !/^(asc|desc)$/i.test(dir)) throw bad(`bad direction for sort '${dir}', only 'asc' and 'desc' allowed`)
    return (dir ?? 'desc').toLowerCase()
  })
}

export async function listUsers(k: Call): Promise<Response> {
  const [dir] = direction(k)
  const q = k.url.searchParams
  const filter = q.get('filter')
  const params: unknown[] = [k.aud]
  let where = 'u.aud = $1'
  if (filter) {
    params.push(`%${filter}%`)
    where += ` and (u.email like $2 or u.raw_user_meta_data->>'full_name' ilike $2)`
  }
  const failed = orFail('Database error finding users')
  if (k.c.experimental.cursorPagination && !q.get('page') && !q.get('per_page')) return listFrom(k, where, params, dir)
  const page = pageOf(k)
  // which users come first: `users` reads the identities and factors of every row it passes, skipped ones too
  const ids = `select u.id from auth.users u where u.instance_id = '${NIL}' and ${where} order by u.created_at ${dir} ${slice(page)}`
  const [found, { rows: [{ n }] }] = await Promise.all([
    users(k.pool, `u.id = any(array(${ids})) order by u.created_at ${dir}`, params),
    k.pool.query<{ n: number }>(`select count(*)::int as n from auth.users u where u.instance_id = '${NIL}' and ${where}`, params),
  ]).catch(failed)
  pageHeaders(k, page, n)
  return json(200, { users: found.map(userJson), aud: k.aud }, k.headers)
}
async function listFrom(k: Call, where: string, params: unknown[], dir: string): Promise<Response> {
  let limit: number
  let after: { created_at: string; id: string } | undefined
  try {
    limit = Math.min(uint(k, 'limit', 50), 1000)
    if (limit === 0) throw new Error('limit must be greater than 0')
    const cursor = k.url.searchParams.get('cursor')
    if (cursor) after = readCursor(cursor)
  } catch (e) {
    throw badRequest('validation_failed', `Bad Pagination Parameters: ${(e as Error).message}`)
  }
  if (after) {
    params.push(after.created_at, after.id)
    where += ` and (u.created_at, u.id) ${dir === 'asc' ? '>' : '<'} ($${params.length - 1}::timestamptz, $${params.length}::uuid)`
  }
  // (the time as text: a cursor has to be exact to the microsecond)
  const found = await users(k.pool, `${where} order by u.created_at ${dir}, u.id ${dir} limit ${limit + 1}`, params).catch(orFail('Database error finding users'))
  const more = found.length > limit
  const shown = found.slice(0, limit)
  let next = ''
  if (more) {
    const last = shown.at(-1)!
    const { rows } = await k.pool.query<{ at: string }>(`select to_char(created_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at from auth.users where id = $1`, [last.id])
    next = Buffer.from(JSON.stringify({ created_at: rows[0].at, id: last.id })).toString('base64url')
    k.headers.set('Link', `${linkTo(k, { cursor: next })}; rel="next"`)
  }
  return json(200, { users: shown.map(userJson), aud: k.aud, pagination: { ...(next ? { next_cursor: next } : {}), has_more: more } }, k.headers)
}
function readCursor(raw: string): { created_at: string; id: string } {
  if (!/^[\w-]+$/.test(raw)) throw new Error('invalid cursor encoding: illegal base64 data')
  let c: { created_at?: unknown; id?: unknown }
  try {
    c = JSON.parse(Buffer.from(raw, 'base64url').toString()) as typeof c
  } catch (e) {
    throw new Error(`invalid cursor: ${(e as Error).message}`)
  }
  if (typeof c?.id !== 'string' || !UUID.test(c.id) || c.id === NIL) throw new Error('invalid cursor: missing id')
  if (typeof c.created_at !== 'string' || Number.isNaN(Date.parse(c.created_at))) throw new Error('invalid cursor: missing created_at')
  return { created_at: c.created_at, id: c.id }
}

const SCOPES: Record<string, string[]> = { author: ['actor_username', 'actor_name'], action: ['action'], type: ['log_type'] }
export async function auditLog(k: Call): Promise<Response> {
  const page = pageOf(k)
  const query = k.url.searchParams.get('query')
  let where = `where instance_id = '${NIL}'`
  const params: string[] = []
  if (query) {
    const [, scope, value] = /^([^:]*)(?::([^]*))?$/.exec(query)!
    if (value === undefined || !Object.hasOwn(SCOPES, scope)) throw badRequest('validation_failed', `Invalid query scope: ${query}`)
    if (value) {
      params.push(`%${value}%`)
      where += ` and (${SCOPES[scope].map((c) => `payload->>'${c}' ilike $1`).join(' or ')})`
    }
  }
  const [logs, count] = await Promise.all([
    k.pool.query<{ id: string; payload: Json; created_at: Date | string; ip_address: string }>(`select * from auth.audit_log_entries ${where} order by created_at desc ${slice(page)}`, params),
    k.pool.query<{ n: number }>(`select count(*)::int as n from auth.audit_log_entries ${where}`, params),
  ]).catch(orFail('Error searching for audit logs'))
  pageHeaders(k, page, count.rows[0].n)
  return json(200, logs.rows.map((r) => ({ id: r.id, payload: r.payload, created_at: goTime(new Date(r.created_at)), ip_address: r.ip_address })), k.headers)
}

// ── one user ──
const FIELDS = {
  id: 'string', aud: 'string', role: 'string', email: 'string', phone: 'string', password: 'string?', password_hash: 'string', email_confirm: 'boolean', phone_confirm: 'boolean',
  user_metadata: 'object', app_metadata: 'object', ban_duration: 'string',
} as const
const UNITS: Record<string, number> = { ns: 1e-6, us: 1e-3, 'µs': 1e-3, 'μs': 1e-3, ms: 1, s: 1000, m: 60_000, h: 3_600_000 }
/** Go's `time.ParseDuration`, in milliseconds. */
export function goDuration(s: string): number {
  const bad = (why: string) => new Error(`time: ${why} ${JSON.stringify(s)}`)
  const [, sign, rest] = /^([+-]?)([^]*)$/.exec(s)!
  if (rest === '0') return 0
  if (!rest) throw bad('invalid duration')
  let total = 0
  let left = rest
  while (left) {
    const m = /^(\d+\.?\d*|\.\d+)([^\d.]*)/.exec(left)
    if (!m) throw bad('invalid duration')
    if (!m[2]) throw bad('missing unit in duration')
    if (!Object.hasOwn(UNITS, m[2])) throw new Error(`time: unknown unit ${JSON.stringify(m[2])} in duration ${JSON.stringify(s)}`)
    total += Number(m[1]) * UNITS[m[2]]
    left = left.slice(m[0].length)
  }
  if (total > 9_223_372_036_854.775) throw bad('invalid duration')
  return sign === '-' ? -total : total
}
function banOf(duration: string): number | null {
  if (!duration) return null
  if (duration === 'none') return 0
  try {
    return goDuration(duration)
  } catch (e) {
    throw badRequest('validation_failed', `invalid format for ban duration: ${(e as Error).message}`)
  }
}
async function ban(tx: Tx, u: User, ms: number | null): Promise<void> {
  if (ms === null) return
  u.banned_until = ms === 0 ? null : new Date(Date.now() + ms)
  await updateOnly(tx, 'users', u, 'banned_until')
}
async function setRole(tx: Tx, u: User, role: string): Promise<void> {
  u.role = role.trim()
  await updateOnly(tx, 'users', u, 'role')
}
const traits = (u: User): Json => ({ user_id: u.id, user_email: u.email ?? '', user_phone: u.phone ?? '' })

export const getUser = async (k: Call): Promise<Response> => json(200, userJson(k.user!), k.headers)

export async function updateUser(k: Call): Promise<Response> {
  const p = await k.body(FIELDS)
  const u = k.user!
  if (p.email) p.email = validEmail(p.email)
  if (p.phone) p.phone = validPhone(p.phone)
  const banFor = banOf(p.ban_duration)
  const isFirst = !!p.password && !hasPassword(u)
  if (p.password !== null) {
    await k.checkPassword(p.password)
    u.encrypted_password = await storedPassword(k, u.id, p.password)
  } else if (p.password_hash) {
    // (GoTrue takes one only with a new account, and says nothing here)
    checkHash(p.password_hash)
    u.encrypted_password = p.password_hash
  }
  await k
    .transaction(async (tx) => {
      if (p.role) await setRole(tx, u, p.role)
      if (p.email_confirm) await confirmUser(tx, u)
      if (p.phone_confirm) await confirmPhone(tx, u)
      if (p.password !== null || p.password_hash) await savePassword(tx, u)
      const added = [
        ...(p.email ? await setAddress(k, tx, u, 'email', p.email, p.email_confirm) : []),
        ...(p.phone ? await setAddress(k, tx, u, 'phone', p.phone, p.phone_confirm) : []),
      ]
      if (p.email || p.phone) await clearPending(tx, u)
      u.identities.push(...added)
      if (isFirst) await k.ensureEmailIdentity(tx, u)
      if (p.app_metadata) await updateAppMeta(tx, u, p.app_metadata)
      if (p.user_metadata) await updateUserMeta(tx, u, p.user_metadata)
      await ban(tx, u, banFor)
      await k.audit(tx, k.admin!, 'user_modified', traits(u))
    })
    .catch(orFail('Error updating user'))
  return json(200, userJson(u), k.headers)
}
async function setAddress(k: Call, tx: Tx, u: User, kind: 'email' | 'phone', value: string, verified: boolean) {
  const identity = await maybe(identityOf(tx, u.id, kind))
  const data: Json = { [kind]: value, [`${kind}_verified`]: verified }
  if (identity) await updateIdentityData(tx, identity, data)
  if (u.is_anonymous && verified) {
    u.is_anonymous = false
    await updateOnly(tx, 'users', u, 'is_anonymous')
  }
  const added = identity ? [] : [await k.createIdentity(tx, u, kind, { sub: u.id, email_verified: false, phone_verified: false, ...data })]
  u[kind] = value
  await updateOnly(tx, 'users', u, kind)
  return added
}

function checkHash(hash: string): void {
  try {
    checkHashFormat(hash)
  } catch (e) {
    throw badRequest('validation_failed', (e as Error).message)
  }
}
export async function createNewUser(k: Call): Promise<Response> {
  const p = await k.body(FIELDS)
  const aud = p.aud || k.aud
  if (!p.email && !p.phone) throw badRequest('validation_failed', 'Cannot create a user without either an email or phone')
  if (p.email) {
    p.email = validEmail(p.email)
    if (await duplicateEmail(k.pool, p.email, aud, null, k.c.experimental.linkingDomains).catch(orFail('Database error checking email'))) throw unprocessable('email_exists', DUPLICATE_EMAIL)
  }
  if (p.phone) {
    p.phone = validPhone(p.phone)
    if (await maybe(userByPhone(k.pool, p.phone, aud)).catch(orFail('Database error checking phone'))) throw unprocessable('phone_exists', 'Phone number already registered by another user')
  }
  if (p.password !== null && p.password_hash) throw badRequest('validation_failed', 'Only a password or a password hash should be provided')
  if (p.password) await k.checkPassword(p.password)
  if (p.password_hash && k.c.strict) checkHash(p.password_hash)
  const u = newUser({ email: p.email, phone: p.phone, aud, data: p.user_metadata })
  try {
    if (p.password_hash) checkHashFormat(p.password_hash)
    u.encrypted_password = p.password_hash || (await hashPassword(p.password || NOBODY_KNOWS()))
  } catch (e) {
    throw internal('Error creating user').because(e)
  }
  if (p.id) {
    if (!UUID.test(p.id)) throw badRequest('validation_failed', 'ID must conform to the uuid v4 format')
    if (p.id === NIL) throw badRequest('validation_failed', 'ID cannot be a nil uuid')
    u.id = p.id.toLowerCase()
  }
  const providers = [...(p.email ? ['email'] : []), ...(p.phone ? ['phone'] : [])]
  u.raw_app_meta_data = { provider: providers[0], providers }
  const banFor = banOf(p.ban_duration)
  await k
    .transaction(async (tx) => {
      await createUser(tx, u)
      const identity = (kind: string, data: Json) => k.createIdentity(tx, u, kind, { sub: u.id, email_verified: false, phone_verified: false, ...data })
      u.identities = [...(u.email ? [await identity('email', { email: u.email })] : []), ...(u.phone ? [await identity('phone', { phone: u.phone })] : [])]
      await k.audit(tx, k.admin!, 'user_signedup', { ...traits(u), provider: providers[0] })
      await setRole(tx, u, p.role || k.c.jwt.defaultGroup)
      if (p.app_metadata) await updateAppMeta(tx, u, p.app_metadata)
      if (p.email_confirm) await confirmUser(tx, u)
      if (p.phone_confirm) await confirmPhone(tx, u)
      await ban(tx, u, banFor)
    })
    .catch(orFail('Database error creating new user'))
  return json(200, userJson(u), k.headers)
}

export async function deleteUser(k: Call): Promise<Response> {
  const u = k.user!
  const soft = !!(await k.bodyText()) && (await k.body({ should_soft_delete: 'boolean' })).should_soft_delete
  await k.transaction(async (tx) => {
    await k.audit(tx, k.admin!, 'user_deleted', traits(u)).catch(orFail('Error recording audit log entry'))
    if (!soft) await tx.query('delete from auth.users where id = $1', [u.id]).catch(orFail('Database error deleting user'))
    else if (!u.deleted_at) {
      await softDelete(tx, u).catch(orFail('Error soft deleting user'))
      await tx.query('delete from auth.mfa_factors where user_id = $1', [u.id]).catch(orFail("Error deleting user's factors"))
      await tx.query('delete from auth.webauthn_credentials where user_id = $1', [u.id]).catch(orFail("Error deleting user's WebAuthn credentials"))
      await logout(tx, u.id).catch(orFail("Error deleting user's sessions"))
    }
  })
  return json(200, {}, k.headers)
}

// ── their factors ──
export const listFactors = async (k: Call): Promise<Response> => json(200, k.user!.factors.map(factorJson), k.headers)
export async function removeFactor(k: Call): Promise<Response> {
  const f = k.factor!
  const u = k.user!
  await k.transaction(async (tx) => {
    await k.audit(tx, u, 'factor_deleted', { user_id: u.id, factor_id: f.id }, k.ip)
    await removeOrphanedCodes(k, tx, u, f)
    await deleteFactor(tx, f.id).catch(orFail('Database error deleting factor'))
    await downgradeSessions(tx, f).catch(orFail('Database error downgrading sessions'))
  })
  return json(200, factorJson(f), k.headers)
}
export async function updateFactor(k: Call): Promise<Response> {
  const f = k.factor!
  const p = await k.body({ friendly_name: 'string', phone: 'string' })
  await k.transaction(async (tx) => {
    if (p.friendly_name) f.friendly_name = p.friendly_name
    if (p.phone && f.factor_type === 'phone') f.phone = validPhone(p.phone)
    await updateOnly(tx, 'mfa_factors', f, 'friendly_name', 'phone')
    await k.audit(tx, k.admin!, 'factor_updated', { user_id: k.user!.id, factor_id: f.id, factor_type: f.factor_type })
  })
  return json(200, factorJson(f), k.headers)
}

// ── links to send oneself ──
export async function generateLink(k: Call): Promise<Response> {
  const p = await k.body({ type: 'string', email: 'string', new_email: 'string', password: 'string', data: 'object', redirect_to: 'string' })
  const email = validEmail(p.email)
  const redirectTo = k.redirectAllowed(p.redirect_to) ? p.redirect_to : await k.referrer()
  const existing = await maybe(userByEmail(k.pool, email, k.aud)).catch(orFail('Database error finding user'))
  if (!existing) {
    if (p.type === 'magiclink') Object.assign(p, { type: 'signup', password: randomPassword(k) })
    else if (['recovery', 'email_change_current', 'email_change_new'].includes(p.type)) throw notFound('user_not_found', 'User with this email not found')
  }
  const otp = generateOtp(k.c.mailer.otpLength)
  const hash = tokenHash(email, otp)
  const now = new Date()
  const u = existing ?? newUser({ email, aud: k.aud, data: p.data })
  const isNew = !existing && (p.type === 'signup' || p.type === 'invite')
  if (isNew) {
    if (p.type === 'signup') {
      await checkSignup(k, { email, phone: '', password: p.password, data: p.data, channel: '', code_challenge: '', code_challenge_method: '' })
      u.encrypted_password = await hashPassword(p.password)
    }
    u.raw_app_meta_data = accountData('email')
    await beforeUserCreated(k, u)
  }
  const keep = (tx: Tx, relatesTo: string, h: string, type: OneTimeTokenType) => saveOneTimeToken(k, tx, u, relatesTo, h, type)
  const link = await k.transaction(async (tx): Promise<string> => {
    switch (p.type) {
      case 'magiclink':
      case 'recovery':
        await k.audit(tx, u, 'user_recovery_requested')
        Object.assign(u, { recovery_token: hash, recovery_sent_at: now })
        await updateOnly(tx, 'users', u, 'recovery_token', 'recovery_sent_at')
        await keep(tx, u.email ?? '', hash, 'recovery_token')
        return actionLink(k, p.type, hash, redirectTo)
      case 'invite':
      case 'signup':
        if (existing?.email_confirmed_at) throw unprocessable('email_exists', DUPLICATE_EMAIL)
        if (isNew) await createInvited(k, tx, u)
        else if (p.type === 'signup' && p.data) await updateUserMeta(tx, u, p.data).catch(orFail('Database error updating user'))
        if (p.type === 'invite') await k.audit(tx, k.admin!, 'user_invited', { user_id: u.id, user_email: u.email ?? '' })
        Object.assign(u, { confirmation_token: hash, confirmation_sent_at: now, ...(p.type === 'invite' ? { invited_at: now } : {}) })
        await updateOnly(tx, 'users', u, 'confirmation_token', 'confirmation_sent_at', 'invited_at')
        await keep(tx, u.email ?? '', hash, 'confirmation_token')
        return actionLink(k, p.type, hash, redirectTo)
      case 'email_change_current':
      case 'email_change_new': {
        const current = p.type === 'email_change_current'
        if (current && !k.c.mailer.secureEmailChange) throw badRequest('validation_failed', 'Enable secure email change to generate link for current email')
        const to = validEmail(p.new_email)
        if (await duplicateEmail(tx, to, u.aud ?? '', u, k.c.experimental.linkingDomains).catch(orFail('Database error checking email'))) throw unprocessable('email_exists', DUPLICATE_EMAIL)
        const token = current ? hash : tokenHash(to, otp)
        Object.assign(u, { email_change: to, email_change_sent_at: now, email_change_confirm_status: 0, [current ? 'email_change_token_current' : 'email_change_token_new']: token })
        await updateOnly(tx, 'users', u, 'email_change_token_current', 'email_change_token_new', 'email_change', 'email_change_sent_at', 'email_change_confirm_status')
        if (u.email_change_token_current) await keep(tx, u.email ?? '', u.email_change_token_current, 'email_change_token_current')
        if (u.email_change_token_new) await keep(tx, to, u.email_change_token_new, 'email_change_token_new')
        return actionLink(k, 'email_change', token, redirectTo)
      }
      default:
        throw badRequest('validation_failed', `Invalid email action link type requested: ${p.type}`)
    }
  })
  if (isNew) await afterUserCreated(k, u)
  return json(200, { ...userJson(u), action_link: link, email_otp: otp, hashed_token: k.linkToken(hash), verification_type: p.type, redirect_to: redirectTo }, k.headers)
}

// ── what is held about someone, for them to have ──
/** What would let its holder in is no part of it. */
const SECRET = /^encrypted_password$|_token(_new|_current)?$/
export async function exportUser(k: Call): Promise<Response> {
  const u = k.user!
  const about = (table: string, columns: string) => k.pool.query(`select ${columns} from auth.${table} where user_id = $1 order by created_at`, [u.id]).then((r) => r.rows)
  const { rows: [record] } = await k.pool.query<Json>('select * from auth.users where id = $1', [u.id])
  const [identities, sessions, factors] = await Promise.all([
    about('identities', 'id, provider, provider_id, identity_data, last_sign_in_at, created_at, updated_at'), about('sessions', 'id, aal, ip, user_agent, created_at, updated_at, refreshed_at, not_after'),
    about('mfa_factors', 'id, friendly_name, factor_type, status, created_at, updated_at'),
  ])
  await k.audit(k.pool, k.admin!, 'user_data_exported', { user_id: u.id })
  const kept = Object.fromEntries(Object.entries(record).filter(([name]) => !SECRET.test(name)))
  return json(200, { exported_at: new Date().toISOString(), user: userJson(u), user_record: kept, identities, sessions, mfa_factors: factors }, k.headers)
}
