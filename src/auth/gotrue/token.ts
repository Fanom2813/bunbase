/** `POST /token`: trading a password, a code or a refresh token for a session. */
import { flowState, pkceFault, type Call } from './api.js'
import { decryptString, encryptString, hashPassword, passwordMatches } from './crypto.js'
import { badRequest, json, notFound, unprocessable, WeakPassword } from './errors.js'
import { runHook } from './hooks.js'
import { tokenJson } from './json.js'
import { formatPhone } from './mail.js'
import { hasPassword, isBanned, logout, maybe, NIL, userByEmail, userById, userByPhone, type User } from './models.js'
import { orFail } from './signup.js'
import { refreshSession, startSession } from './tokens.js'

export type Grant = (k: Call) => Promise<Response>

/** The hash as it is stored: encrypted, where the project keeps them so. */
export async function storedPassword(k: Call, userId: string, password: string): Promise<string | null> {
  if (!password) return null
  return sealPassword(k, userId, await hashPassword(password))
}
export function sealPassword(k: Call, userId: string, hash: string): string {
  const { encryption } = k.c.security
  return encryption.encrypt ? encryptString(userId, hash, encryption) : hash
}
/** @returns whether it is the user's password, and whether it should be stored anew */
export async function checkOwnPassword(k: Call, u: User, password: string): Promise<{ valid: boolean; renew: boolean }> {
  const stored = u.encrypted_password
  if (!stored) return { valid: false, renew: false }
  const { encryption } = k.c.security
  const open = decryptString(u.id, stored, encryption)
  const hash = open?.value ?? stored
  return { valid: await passwordMatches(hash, password), renew: encryption.encrypt && (open?.reencrypt ?? true) }
}

const WRONG = () => badRequest('invalid_credentials', 'Invalid login credentials')
export async function passwordGrant(k: Call): Promise<Response> {
  const p = await k.body({ email: 'string', phone: 'string', password: 'string' })
  if (p.email && p.phone) throw badRequest('validation_failed', 'Only an email address or phone number should be provided on login.')
  const provider = p.email ? 'email' : 'phone'
  let found: Promise<User>
  if (p.email) {
    if (!k.c.external.email.enabled) throw unprocessable('email_provider_disabled', 'Email logins are disabled')
    found = userByEmail(k.pool, p.email, k.aud)
  } else if (p.phone) {
    if (!k.c.external.phone) throw unprocessable('phone_provider_disabled', 'Phone logins are disabled')
    found = userByPhone(k.pool, formatPhone(p.phone), k.aud)
  } else throw badRequest('validation_failed', 'missing email or phone')
  const u = await maybe(found).catch(orFail('Database error querying schema'))
  const refuse = async (): Promise<never> => {
    if (k.c.strict) await k.audit(k.pool, u ?? { id: NIL, email: p.email || null, phone: p.phone || null, is_sso_user: false, raw_user_meta_data: null }, 'login_failed', { provider })
    throw WRONG()
  }
  if (!u || !hasPassword(u)) return refuse()
  if (isBanned(u)) throw badRequest('user_banned', 'User is banned')

  let checked = u.encrypted_password
  let { valid, renew } = await checkOwnPassword(k, u, p.password)
  let weak: WeakPassword | undefined
  if (valid) {
    await k.checkPassword(p.password).catch((e: unknown) => {
      if (e instanceof WeakPassword) weak = e
    })
    if (renew) {
      const next = await storedPassword(k, u.id, p.password)
      const { rows } = await k.pool.query('update auth.users set encrypted_password = $1, updated_at = $2 where id = $3 and encrypted_password = $4 returning id', [next, new Date(), u.id, checked])
      if (rows.length > 0) checked = u.encrypted_password = next
      else {
        // changed in the meantime: what counts is what is stored now
        const current = await maybe(userById(k.pool, u.id))
        valid = !!current && (await checkOwnPassword(k, current, p.password)).valid
        checked = current?.encrypted_password ?? null
      }
    }
  }
  if (k.c.hooks.password_verification_attempt) {
    const out = await runHook(k, null, 'password_verification_attempt', { user_id: u.id, valid })
    if (out.decision === 'reject') {
      if (out.should_logout_user) await logout(k.pool, u.id)
      throw badRequest('invalid_credentials', String(out.message || 'Further password verification attempts will be rejected.'))
    }
  }
  if (!valid) return refuse()
  if (p.email && !u.email_confirmed_at) throw badRequest('email_not_confirmed', 'Email not confirmed')
  if (!p.email && !u.phone_confirmed_at) throw badRequest('phone_not_confirmed', 'Phone not confirmed')
  const t = await k.transaction(async (tx) => {
    const { rows } = await tx.query<{ encrypted_password: string | null }>('select encrypted_password from auth.users where id = $1 for update', [u.id])
    if (rows.length === 0 || (rows[0].encrypted_password ?? '') !== (checked ?? '')) throw WRONG()
    await k.audit(tx, u, 'login', { provider })
    return startSession(k, tx, u, 'password')
  })
  if (weak) t.weak_password = { message: weak.message, reasons: weak.reasons }
  return json(200, tokenJson(t), k.headers)
}

export async function refreshGrant(k: Call): Promise<Response> {
  const { refresh_token } = await k.body({ refresh_token: 'string' })
  return json(200, tokenJson(await refreshSession(k, refresh_token)), k.headers)
}

export async function pkceGrant(k: Call): Promise<Response> {
  const p = await k.body({ auth_code: 'string', code_verifier: 'string' })
  if (!p.auth_code || !p.code_verifier) throw badRequest('validation_failed', 'invalid request: both auth code and code verifier should be non-empty')
  const f = await flowState(k.pool, 'auth_code = $1', [p.auth_code])
  if (!f?.user_id) throw notFound('flow_state_not_found', 'invalid flow state, no valid flow state found')
  const from = f.auth_code_issued_at && f.authentication_method === 'magiclink' ? f.auth_code_issued_at : f.created_at
  if (Date.now() >= from.getTime() + k.c.external.flowStateExpiry * 1000) throw unprocessable('flow_state_expired', 'invalid flow state, flow state has expired')
  const u = await userById(k.pool, f.user_id)
  const fault = f.code_challenge ? pkceFault(f.code_challenge, f.code_challenge_method ?? '', p.code_verifier) : 'PKCE verification not applicable for implicit flow'
  if (fault) throw badRequest('bad_code_verifier', fault)
  const t = await k.transaction(async (tx) => {
    // a code is good once, also when it is sent twice at the same moment
    const { rows } = await tx.query('delete from auth.flow_state where id = $1 returning id', [f.id])
    if (rows.length === 0) throw notFound('flow_state_not_found', 'invalid flow state, no valid flow state found')
    await k.audit(tx, u, 'login', { provider_type: f.provider_type })
    return startSession(k, tx, u, f.authentication_method)
  })
  t.provider_token = f.provider_access_token ?? ''
  t.provider_refresh_token = f.provider_refresh_token ?? ''
  return json(200, tokenJson(t), k.headers)
}
