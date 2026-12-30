/** `/verify`: a link was opened or a code typed in. */
import { issueAuthCode, type Call } from './api.js'
import { tokenHash } from './crypto.js'
import { badRequest, forbidden, HttpError, json, unprocessable } from './errors.js'
import { afterUserCreated } from './hooks.js'
import { goQuery, tokenJson, withParams, type TokenAnswer } from './json.js'
import { notify, smsSender, testOtp, validEmail, validPhone } from './mail.js'
import {
  clearOneTimeToken, clearOneTimeTokens, clearUnconfirmedPassword, confirmEmailChange, confirmPhone, confirmPhoneChange, confirmUser, hasPassword, identityOf, isBanned, maybe, oneTimeToken,
  PKCE_PREFIX, savePassword, select, updateIdentityData, updateOnly, updateProviders, userByEmail, userById, userByOneTimeToken, userByPhone, userByPhoneChange, userForEmailChange, users,
  type Identity, type OneTimeToken, type OneTimeTokenType, type Tx, type User,
} from './models.js'
import { NOBODY_KNOWS, orFail, reload } from './signup.js'
import { storedPassword } from './token.js'
import { startSession } from './tokens.js'

interface Params { type: string; token: string; token_hash: string; email: string; phone: string; redirect_to: string }
const ACCEPTED = 'Confirmation link accepted. Please proceed to confirm link sent to the other email'
const expiredLink = () => forbidden('otp_expired', 'Email link is invalid or has expired')
const expiredCode = () => forbidden('otp_expired', 'Token has expired or is invalid')
const banned = () => forbidden('user_banned', 'User is banned')
const METHODS = new Set(['oauth', 'password', 'otp', 'totp', 'recovery', 'invite', 'sso/saml', 'magiclink', 'email/signup', 'email_change', 'token_refresh', 'mfa/phone', 'mfa/webauthn', 'mfa/recovery_code', 'web3', 'oauth_provider/authorization_code', 'passkey'])
const ERRORS: Record<number, string> = { 400: 'invalid_request', 401: 'unauthorized_client', 403: 'access_denied', 500: 'server_error', 503: 'temporarily_unavailable' }

export const redirect = (k: Call, to: string, status = 303): Response => {
  const headers = new Headers(k.headers)
  headers.set('Location', to)
  return new Response(null, { status, headers })
}
export function errorRedirect(e: HttpError, to: string, pkce: boolean): string {
  const about: Record<string, string> = { ...(ERRORS[e.status] ? { error: ERRORS[e.status] } : {}), error_code: e.code, error_description: e.message }
  return withParams(to, pkce ? about : null, { ...about, sb: '' })
}
export const tokenRedirect = (t: TokenAnswer, to: string, more: [string, string][] = []): string =>
  `${to}#${goQuery([
    ...more, ['access_token', t.access_token], ['token_type', t.token_type], ['expires_in', String(t.expires_in)], ['expires_at', String(t.expires_at)], ['refresh_token', t.refresh_token], ['sb', ''],
    ...(t.provider_token ? [['provider_token', t.provider_token] as [string, string]] : []), ...(t.provider_refresh_token ? [['provider_refresh_token', t.provider_refresh_token] as [string, string]] : []),
  ])}`

/** Run the after-created hook when needed and build where a completed sign-in sends the browser: the auth code for PKCE, else the session tokens. */
export async function signedInURL(k: Call, u: User, created: boolean, code: string | null, token: TokenAnswer | undefined, back: string, more: [string, string][] = []): Promise<string> {
  if (created) await afterUserCreated(k, u)
  return code ? withParams(back, { code }, null) : tokenRedirect(token!, back, more)
}

export async function verifyGet(k: Call): Promise<Response> {
  const token = await k.form('token')
  const p: Params = { type: await k.form('type'), token, token_hash: token, email: '', phone: '', redirect_to: await k.referrer() }
  if (!p.type) throw badRequest('validation_failed', 'Verify requires a verification type')
  if (!token) throw badRequest('validation_failed', 'Verify requires a token or a token hash')
  const pkce = token.startsWith(PKCE_PREFIX)
  const method = p.type.endsWith('signup') ? 'email/signup' : p.type
  if (pkce && !METHODS.has(method)) throw new Error(`unsupported authentication method "${p.type}"`)
  try {
    const to = await k.transaction(async (tx): Promise<string> => {
      const u = await confirm(k, tx, await userByLink(k, tx, p), p, ['sms', 'phone_change'])
      if (!u) return withParams(p.redirect_to, pkce ? { message: ACCEPTED } : {}, { message: ACCEPTED, sb: '' })
      await updateProviders(tx, u)
      await reload(tx, u)
      if (!pkce) return tokenRedirect(await startSession(k, tx, u, 'otp'), p.redirect_to, [['type', p.type]])
      const code = await issueAuthCode(tx, u, method).catch((e: unknown) => {
        throw badRequest('flow_state_not_found', `No associated flow state found. ${e instanceof HttpError ? `${e.status}: ${e.message}` : (e as Error).message}`)
      })
      return withParams(p.redirect_to, { code }, null)
    })
    return redirect(k, to)
  } catch (e) {
    if (!(e instanceof HttpError)) throw e
    return redirect(k, errorRedirect(e, p.redirect_to, pkce))
  }
}

export async function verifyPost(k: Call): Promise<Response> {
  const p: Params = await k.body({ type: 'string', token: 'string', token_hash: 'string', email: 'string', phone: 'string', redirect_to: 'string' })
  if (!p.type) throw badRequest('validation_failed', 'Verify requires a verification type')
  if (!p.token === !p.token_hash) throw badRequest('validation_failed', 'Verify requires either a token or a token hash')
  const byLink = !p.token
  if (byLink) {
    if (p.email || p.phone || p.redirect_to) throw badRequest('validation_failed', 'Only the token_hash and type should be provided')
  } else if (p.phone && !p.email) {
    p.phone = validPhone(p.phone)
    p.token_hash = tokenHash(p.phone, p.token)
  } else if (p.email && !p.phone) {
    try {
      p.email = validEmail(p.email)
    } catch (e) {
      throw unprocessable('validation_failed', 'Invalid email format').because(e)
    }
    p.token_hash = tokenHash(p.email, p.token)
  } else throw badRequest('validation_failed', 'Only an email address or phone number should be provided on verify')
  const t = await k.transaction(async (tx) => {
    const found = byLink ? await userByLink(k, tx, p) : k.c.experimental.ottIsTruth ? await userByStoredCode(k, tx, p) : await userByCode(k, tx, p)
    const u = await confirm(k, tx, found, p, [])
    if (!u) return null
    await updateProviders(tx, u)
    await reload(tx, u)
    return startSession(k, tx, u, 'otp')
  })
  return t ? json(200, tokenJson(t), k.headers) : json(200, { code: '200', msg: ACCEPTED }, k.headers)
}

/** Does what the link or code was sent for. @returns null when the other address has yet to agree */
async function confirm(k: Call, tx: Tx, u: User, p: Params, refused: string[]): Promise<User | null> {
  if (!refused.includes(p.type))
    switch (p.type) {
      case 'signup':
      case 'invite':
        return signupVerified(k, tx, u)
      case 'recovery':
      case 'magiclink':
        return recovered(k, tx, u)
      case 'email_change':
        return emailChangeVerified(k, tx, u, p)
      case 'sms':
      case 'phone_change':
        return phoneVerified(k, tx, u, p.type, p.phone)
    }
  throw badRequest('validation_failed', 'Unsupported verification type')
}

async function signupVerified(k: Call, tx: Tx, u: User): Promise<User> {
  if (!hasPassword(u) && u.invited_at) {
    u.encrypted_password = await storedPassword(k, u.id, NOBODY_KNOWS())
    await savePassword(tx, u).catch(orFail('Error storing password'))
  }
  await k.audit(tx, u, 'user_signedup', { provider: 'email' })
  await confirmUser(tx, u).catch(orFail('Error confirming user'))
  for (const i of u.identities)
    if (i.email && i.email === u.email) await updateIdentityData(tx, i, { email_verified: true }).catch(orFail('Error setting email_verified to true on identity'))
  return u
}
async function recovered(k: Call, tx: Tx, u: User): Promise<User> {
  try {
    u.recovery_token = ''
    await updateOnly(tx, 'users', u, 'recovery_token')
    await clearOneTimeTokens(tx, u.id)
    if (u.email_confirmed_at) await k.audit(tx, u, 'login')
    else {
      await k.audit(tx, u, 'user_signedup', { provider: 'email' })
      await clearUnconfirmedPassword(tx, u)
      await confirmUser(tx, u)
    }
  } catch (e) {
    orFail('Database error updating user')(e)
  }
  return u
}
async function noLongerAnonymous(tx: Tx, u: User): Promise<void> {
  if (!u.is_anonymous) return
  u.is_anonymous = false
  await updateOnly(tx, 'users', u, 'is_anonymous')
}
const refetchIdentities = async (tx: Tx, u: User): Promise<void> => {
  u.identities = await select<Identity>(tx, 'identities', 'where user_id = $1 order by created_at, id', [u.id])
}

export async function phoneVerified(k: Call, tx: Tx, u: User, type: 'sms' | 'phone_change', phone: string): Promise<User> {
  const before = u.phone
  let linked = false
  if (type === 'sms') {
    await k.audit(tx, u, 'user_signedup', { provider: 'phone' })
    await confirmPhone(tx, u).catch(orFail('Error confirming user'))
  } else {
    await k.audit(tx, u, 'user_modified')
    const identity = await maybe(identityOf(tx, u.id, 'phone'))
    if (identity) await updateIdentityData(tx, identity, { phone, phone_verified: true })
    else {
      await k.createIdentity(tx, u, 'phone', { sub: u.id, email_verified: false, phone, phone_verified: true })
      linked = true
    }
    await confirmPhoneChange(tx, u).catch(orFail('Error confirming user'))
  }
  await noLongerAnonymous(tx, u)
  await refetchIdentities(tx, u)
  if (type === 'phone_change' && before && u.phone && before !== u.phone) await notify(k, tx, u, 'phone_changed_notification', { oldPhone: before })
  if (linked) await notify(k, tx, u, 'identity_linked_notification', { provider: 'phone' })
  return u
}

export async function emailChangeVerified(k: Call, tx: Tx, u: User, p: Pick<Params, 'token' | 'token_hash'>): Promise<User | null> {
  if (!k.c.mailer.autoconfirm && k.c.mailer.secureEmailChange && (u.email_change_confirm_status ?? 0) === 0 && u.email) {
    const isFor = async (type: 'email_change_token_current' | 'email_change_token_new') =>
      (!!u[type] && (p.token === u[type] || p.token_hash === u[type])) || !!(await maybe(oneTimeToken(tx, p.token_hash, [type])))
    u.email_change_confirm_status = 1
    for (const type of ['email_change_token_current', 'email_change_token_new'] as const)
      if (await isFor(type)) {
        u[type] = ''
        await clearOneTimeToken(tx, u.id, type)
        break
      }
    await updateOnly(tx, 'users', u, 'email_change_confirm_status', 'email_change_token_current', 'email_change_token_new')
    return null
  }
  const before = u.email
  await k.audit(tx, u, 'user_modified')
  const identity = await maybe(identityOf(tx, u.id, 'email'))
  if (identity) await updateIdentityData(tx, identity, { email: u.email_change ?? '', email_verified: true })
  else await k.createIdentity(tx, u, 'email', { sub: u.id, email: u.email_change ?? '', email_verified: true, phone_verified: false })
  await noLongerAnonymous(tx, u)
  await refetchIdentities(tx, u)
  await confirmEmailChange(tx, u).catch(orFail('Error confirm email'))
  if (before && u.email && before !== u.email) await notify(k, tx, u, 'email_changed_notification', { oldEmail: before })
  return u
}

// ── whose link or code it is ──
const TYPES: Record<string, OneTimeTokenType[]> = {
  email: ['confirmation_token', 'recovery_token'], signup: ['confirmation_token'], invite: ['confirmation_token'], recovery: ['recovery_token'], magiclink: ['recovery_token'],
  email_change: ['email_change_token_current', 'email_change_token_new'],
}
/** (`>=` here and in every other check of the kind: GoTrue's clock is finer, so for it time has always passed within a millisecond) */
const isExpired = (sentAt: Date | null, seconds: number): boolean => !sentAt || Date.now() >= sentAt.getTime() + seconds * 1000

async function userByLink(k: Call, tx: Tx, p: Params): Promise<User> {
  const types = TYPES[p.type]
  if (!types) throw badRequest('validation_failed', 'Invalid email verification type')
  const hash = k.hashOfLink(p.token_hash)
  const u = hash === undefined ? null : await maybe(userByOneTimeToken(tx, hash, ...types)).catch(orFail('Database error finding user from email link'))
  if (!u) throw expiredLink()
  p.token_hash = hash!
  if (isBanned(u)) throw banned()
  if (p.type === 'email') p.type = u.recovery_token === p.token_hash ? 'magiclink' : 'signup'
  const sentAt = p.type === 'email_change' ? u.email_change_sent_at : p.type === 'signup' || p.type === 'invite' ? u.confirmation_sent_at : u.recovery_sent_at
  if (isExpired(sentAt, k.c.mailer.otpExp)) throw expiredLink()
  return u
}

async function userByCode(k: Call, tx: Tx, p: Params): Promise<User> {
  const { mailer, sms, hooks } = k.c
  const find = {
    phone_change: () => userByPhoneChange(tx, p.phone, k.aud), sms: () => userByPhone(tx, p.phone, k.aud), email_change: () => userForEmailChange(tx, p.token_hash, mailer.secureEmailChange),
  }[p.type]
  const u = await maybe(find ? find() : userByEmail(tx, p.email, k.aud)).catch(orFail('Database error finding user'))
  if (!u) {
    // (a wrong code for a change of address finds nobody: it was still a guess at one)
    if (k.c.strict && p.type === 'email_change')
      for (const asked of await users(tx, '(u.email = $1 or u.email_change = $1)', [p.email]))
        for (const code of [asked.email_change_token_current, asked.email_change_token_new]) if (code) k.guess(code, false)
    throw expiredCode()
  }
  if (isBanned(u)) throw banned()
  const good = (stored: string | null, sentAt: Date | null, seconds = mailer.otpExp): boolean =>
    !!stored && !isExpired(sentAt, seconds) && k.guess(stored, stored === p.token_hash || stored === PKCE_PREFIX + p.token_hash)
  const bySignup = () => good(u.confirmation_token, u.confirmation_sent_at)
  const byRecovery = () => good(u.recovery_token, u.recovery_sent_at)
  switch (p.type) {
    case 'email':
      if (bySignup()) p.type = 'signup'
      else if (byRecovery()) p.type = 'magiclink'
      else break
      return u
    case 'signup':
    case 'invite':
      if (bySignup()) return u
      break
    case 'recovery':
    case 'magiclink':
      if (byRecovery()) return u
      break
    case 'email_change':
      if (good(u.email_change_token_current, u.email_change_sent_at) || good(u.email_change_token_new, u.email_change_sent_at)) return u
      break
    case 'sms':
    case 'phone_change': {
      if (testOtp(k, p.phone) === p.token) return u
      const change = p.type === 'phone_change'
      if (!hooks.send_sms && sms.sender?.verify) {
        await checkWithProvider(k, change ? (u.phone_change ?? '') : p.phone, p.token)
        return u
      }
      if (change ? good(u.phone_change_token, u.phone_change_sent_at, sms.otpExp) : good(u.confirmation_token, u.confirmation_sent_at, sms.otpExp)) return u
    }
  }
  throw expiredCode()
}
const checkWithProvider = async (k: Call, phone: string, code: string): Promise<void> => {
  await smsSender(k).verify!(phone, code).catch((e: unknown) => {
    throw expiredCode().because(e)
  })
}

/** The same, with the table of one-time tokens as the only truth. */
async function userByStoredCode(k: Call, tx: Tx, p: Params): Promise<User> {
  const phone = p.type === 'sms' || p.type === 'phone_change'
  const type = p.type === 'sms' ? 'confirmation_token' : 'phone_change_token'
  if (phone && testOtp(k, p.phone) === p.token) {
    const u = await maybe(p.type === 'sms' ? userByPhone(tx, p.phone, k.aud) : userByPhoneChange(tx, p.phone, k.aud))
    if (!u) throw expiredCode()
    if (isBanned(u)) throw banned()
    return u
  }
  const external = phone && !k.c.hooks.send_sms && !!k.c.sms.sender?.verify
  let t: OneTimeToken | null
  if (external) [t] = [...(await select<OneTimeToken>(tx, 'one_time_tokens', 'where relates_to = $1 and token_type = $2::auth.one_time_token_type limit 1', [p.phone.toLowerCase(), type])), null]
  else {
    const types = phone ? [type as OneTimeTokenType] : p.type === 'email_change' && !k.c.mailer.secureEmailChange ? (['email_change_token_new'] as const) : TYPES[p.type]
    if (!types) throw expiredCode()
    t = await maybe(oneTimeToken(tx, p.token_hash, [...types], true))
    if (t?.expires_at && new Date() > t.expires_at) throw expiredCode()
  }
  if (!t) throw expiredCode()
  if (p.type === 'email') p.type = t.token_type === 'recovery_token' ? 'magiclink' : 'signup'
  const u = await maybe(userById(tx, t.user_id))
  if (!u || u.is_sso_user || u.aud !== k.aud) throw expiredCode()
  const [asked, expected] =
    p.type === 'sms' ? [p.phone, u.phone] : p.type === 'phone_change' ? [p.phone, u.phone_change] : [p.email, p.type === 'email_change' && t.token_type !== 'email_change_token_current' ? u.email_change : u.email]
  if (!asked || (expected ?? '').toLowerCase() !== asked.toLowerCase()) throw expiredCode()
  if (isBanned(u)) throw banned()
  if (external) await checkWithProvider(k, p.phone, p.token)
  return u
}
