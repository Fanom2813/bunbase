/** New accounts, and everything that starts with a letter or a text: sign-up, one-time codes, recovery, resending, invitations. */
import { createFlowState, validatePkce, type Call, type Pkce } from './api.js'
import { hashPassword, secureAlphanumeric } from './crypto.js'
import { badRequest, DUPLICATE_EMAIL, HttpError, internal, json, unprocessable } from './errors.js'
import { afterUserCreated, beforeUserCreated } from './hooks.js'
import { tokenJson, userJson } from './json.js'
import { sendCode, sendEmailChange, sendPhoneCode, tooSoon, validChannel, validEmail, validPhone } from './mail.js'
import {
  clearUnconfirmedPassword, confirmPhone, confirmUser, createUser, duplicateEmail, hasPassword, identityOf, maybe, newUser, removeUnconfirmedIdentities, updateOnly, userByEmail, userById,
  userByPhone, type Json, type Tx, type User,
} from './models.js'
import { startSession } from './tokens.js'

/** What the database refused is told in its own words where those are public; `message` stands for the rest. */
export const orFail = (message: string) => (e: unknown): never => {
  throw internal(message).because(e instanceof HttpError ? (e.internal ?? e) : e)
}
export const NOBODY_KNOWS = () => secureAlphanumeric(64)
/** A password nobody knows, with something of every kind the project asks for. */
export function randomPassword(k: Call): string {
  const sets = k.c.password.requiredCharacters.filter(Boolean).map((set) => [...set][Math.floor(Math.random() * [...set].length)])
  return sets.join('') + secureAlphanumeric(33)
}
export const accountData = (provider: string): Json => ({ provider, providers: [provider] })

/** Creates the row, then reads it back: triggers may have changed it. */
export async function saveNewUser(k: Call, tx: Tx, u: User): Promise<void> {
  await createUser(tx, u).catch(orFail('Database error saving new user'))
  u.role = k.c.jwt.defaultGroup.trim()
  await updateOnly(tx, 'users', u, 'role').catch(orFail('Database error updating user'))
  Object.assign(u, await userById(tx, u.id).catch(orFail('Database error loading user after sign-up')))
}
export async function reload(tx: Tx, u: User): Promise<User> {
  return Object.assign(u, await userById(tx, u.id))
}

const SIGNUP = { email: 'string', phone: 'string', password: 'string', data: 'object', channel: 'string', code_challenge: 'string', code_challenge_method: 'string' } as const
export interface SignupParams extends Pkce { email: string; phone: string; password: string; data: Json | null; channel: string }

export async function checkSignup(k: Call, p: SignupParams): Promise<void> {
  if (!p.password) throw badRequest('validation_failed', 'Signup requires a valid password')
  await k.checkPassword(p.password)
  if (p.email && p.phone) throw badRequest('validation_failed', 'Only an email address or phone number should be provided on signup.')
  if (!p.email && p.phone) validChannel(k, p.channel)
  if (p.phone && p.code_challenge) throw badRequest('validation_failed', 'PKCE not supported for phone signups')
  validatePkce(p.code_challenge_method, p.code_challenge)
}

export async function signupRoute(k: Call): Promise<Response> {
  const p = await k.body(SIGNUP)
  if (!p.email && !p.phone) {
    if (!k.c.external.anonymous) throw unprocessable('anonymous_provider_disabled', 'Anonymous sign-ins are disabled')
    k.limit('anonymous')
    return signupAnonymously(k, p.data)
  }
  k.limit('signup')
  return signup(k, p)
}
const signupsClosed = () => unprocessable('signup_disabled', 'Signups not allowed for this instance')

async function signupAnonymously(k: Call, data: Json | null): Promise<Response> {
  if (k.c.disableSignup) throw signupsClosed()
  const u = newUser({ aud: k.aud, data })
  u.is_anonymous = true
  await beforeUserCreated(k, u)
  const t = await k
    .transaction(async (tx) => {
      await saveNewUser(k, tx, u)
      return startSession(k, tx, u, 'anonymous')
    })
    .catch(orFail('Database error creating anonymous user'))
  await afterUserCreated(k, u)
  return json(200, tokenJson(t), k.headers)
}

class Exists extends Error {}
export async function signup(k: Call, given: SignupParams): Promise<Response> {
  const { c } = k
  if (c.disableSignup) throw signupsClosed()
  const p = { ...given, data: given.data ?? {}, channel: given.phone && !given.channel ? 'sms' : given.channel }
  await checkSignup(k, p)
  const provider = p.email ? 'email' : p.phone ? 'phone' : ''
  let u: User | null
  if (provider === 'email') {
    if (!c.external.email.enabled) throw badRequest('email_provider_disabled', 'Email signups are disabled')
    p.email = validEmail(p.email)
    u = await duplicateEmail(k.pool, p.email, k.aud, null, c.experimental.linkingDomains).catch(orFail('Database error finding user'))
  } else if (provider === 'phone') {
    if (!c.external.phone) throw badRequest('phone_provider_disabled', 'Phone signups are disabled')
    p.phone = validPhone(p.phone)
    u = await maybe(userByPhone(k.pool, p.phone, k.aud)).catch(orFail('Database error finding user'))
  } else {
    const ways = [c.external.email.enabled && 'email', c.external.phone && 'phone'].filter(Boolean)
    throw badRequest('validation_failed', ways.length > 0 ? `Sign up only available with ${ways.join(' or ')} provider` : 'Sign up with this provider not possible')
  }
  const isNew = !u
  const user = u ?? newUser({ email: p.email, phone: p.phone, aud: k.aud, data: p.data })
  if (isNew) {
    user.encrypted_password = await hashPassword(p.password)
    user.raw_app_meta_data = accountData(provider)
    await beforeUserCreated(k, user)
  }
  const autoconfirm = provider === 'email' ? c.mailer.autoconfirm : c.sms.autoconfirm
  const blocked = !isNew && !!(user.email_confirmed_at || user.phone_confirmed_at)
  /** An answer that doesn't tell a stranger the account exists. */
  const looksNew = (): Response => {
    const now = new Date()
    const fake = newUser({ aud: k.aud, data: p.data, ...(provider === 'email' ? { email: p.email } : { phone: p.phone }) })
    return json(200, userJson({ ...fake, confirmation_sent_at: now, raw_app_meta_data: accountData(provider) }), k.headers)
  }
  try {
    await k.transaction(async (tx) => {
      if (!isNew) {
        if (provider === 'email' ? user.email_confirmed_at : user.phone_confirmed_at) throw new Exists()
      } else await saveNewUser(k, tx, user)
      let identity = await maybe(identityOf(tx, user.id, provider))
      if (!identity && !blocked) {
        const data: Json = { sub: user.id, ...(user.email ? { email: user.email } : {}), email_verified: false, phone_verified: false }
        for (const [name, v] of Object.entries(p.data)) if (!(name in data)) data[name] = v
        identity = await k.createIdentity(tx, user, provider, data)
        await removeUnconfirmedIdentities(tx, user, identity)
      }
      if (identity) user.identities = [identity]
      if (provider === 'email') {
        if (user.email_confirmed_at) return
        if (autoconfirm) {
          await k.audit(tx, user, 'user_signedup', { provider })
          await confirmUser(tx, user).catch(orFail('Database error updating user'))
          return
        }
        await k.audit(tx, user, 'user_confirmation_requested', { provider })
        if (p.code_challenge) await createFlowState(tx, provider, 'email/signup', p, user.id)
        await sendCode(k, tx, user, 'signup', !!p.code_challenge)
      } else {
        if (user.phone_confirmed_at) return
        if (autoconfirm) {
          await k.audit(tx, user, 'user_signedup', { provider, channel: p.channel })
          await confirmPhone(tx, user).catch(orFail('Database error updating user'))
          return
        }
        await k.audit(tx, user, 'user_confirmation_requested', { provider })
        await sendPhoneCode(k, tx, user, p.phone, 'confirmation', validChannel(k, p.channel))
      }
    })
  } catch (e) {
    if (!(e instanceof Exists)) throw e
    await k.audit(k.pool, user, 'user_repeated_signup', { provider })
    if (c.mailer.autoconfirm || c.sms.autoconfirm) throw unprocessable('user_already_exists', 'User already registered')
    return looksNew()
  }
  if (blocked) return looksNew()
  if (user.email_confirmed_at || user.phone_confirmed_at) {
    const t = await k.transaction(async (tx) => {
      await k.audit(tx, user, 'login', { provider })
      return startSession(k, tx, user, 'password')
    })
    return json(200, tokenJson(t), k.headers)
  }
  if (user.invited_at) Object.assign(user, { raw_user_meta_data: {}, identities: [] })
  await afterUserCreated(k, user).catch(orFail('Error invoking hook'))
  return json(200, userJson(user), k.headers)
}

// ── signing in with a code or a link ──
interface CodeParams extends Pkce { email: string; phone: string; data: Json | null; channel: string }
export async function otp(k: Call): Promise<Response> {
  const p = await k.body({ ...SIGNUP, create_user: 'boolean?' })
  if (p.email && p.phone) throw badRequest('validation_failed', 'Only an email address or phone number should be provided')
  if (p.email && p.channel) throw badRequest('validation_failed', 'Channel should only be specified with Phone OTP')
  validatePkce(p.code_challenge_method, p.code_challenge)
  if (p.create_user === false && (p.email || p.phone)) {
    const known = p.email ? userByEmail(k.pool, validEmail(p.email), k.aud) : userByPhone(k.pool, validPhone(p.phone), k.aud)
    if (!(await maybe(known))) throw unprocessable('otp_disabled', 'Signups not allowed for otp')
  }
  if (p.email) return magicLink(k, p)
  if (p.phone) return smsOtp(k, p)
  throw badRequest('validation_failed', 'One of email or phone must be set')
}
export const magicLinkRoute = async (k: Call): Promise<Response> => magicLink(k, await k.body(SIGNUP))

async function magicLink(k: Call, p: CodeParams): Promise<Response> {
  const { enabled, magicLink: allowed } = k.c.external.email
  if (!enabled) throw unprocessable('email_provider_disabled', 'Email logins are disabled')
  if (!allowed) throw unprocessable('email_provider_disabled', 'Login with magic link is disabled')
  if (!p.email) throw unprocessable('validation_failed', 'Password recovery requires an email')
  const email = validEmail(p.email)
  validatePkce(p.code_challenge_method, p.code_challenge)
  const u = await maybe(userByEmail(k.pool, email, k.aud)).catch(orFail('Database error finding user'))
  if (!u?.email_confirmed_at) {
    if (u && hasPassword(u))
      await k
        .transaction(async (tx) => {
          await clearUnconfirmedPassword(tx, u)
          await k.audit(tx, u, 'user_modified', { reason: 'unconfirmed_password_cleared' })
        })
        .catch(orFail('Database error updating user'))
    await signup(k, { ...p, email, phone: '', channel: '', password: randomPassword(k) })
    return k.c.mailer.autoconfirm ? magicLink(k, p) : json(200, {}, k.headers)
  }
  if (p.code_challenge) await createFlowState(k.pool, 'magiclink', 'magiclink', p, u.id)
  await k.transaction(async (tx) => {
    await k.audit(tx, u, 'user_recovery_requested')
    await sendCode(k, tx, u, 'magiclink', !!p.code_challenge)
  })
  return json(200, {}, k.headers)
}
async function smsOtp(k: Call, p: CodeParams): Promise<Response> {
  if (!k.c.external.phone) throw badRequest('phone_provider_disabled', 'Unsupported phone provider')
  const phone = validPhone(p.phone)
  const channel = validChannel(k, p.channel || 'sms')
  const u = await maybe(userByPhone(k.pool, phone, k.aud)).catch(orFail('Database error finding user'))
  if (!u?.phone_confirmed_at) {
    await signup(k, { email: '', phone, password: `${randomPassword(k)}`, data: p.data, channel, code_challenge: '', code_challenge_method: '' })
    return k.c.sms.autoconfirm ? smsOtp(k, p) : json(200, {}, k.headers)
  }
  const id = await k.transaction(async (tx) => {
    await k.audit(tx, u, 'user_recovery_requested', { channel })
    return sendPhoneCode(k, tx, u, phone, 'confirmation', channel)
  })
  return json(200, id ? { message_id: id } : {}, k.headers)
}

// ── recovery ──
export async function recover(k: Call): Promise<Response> {
  const p = await k.body({ email: 'string', code_challenge: 'string', code_challenge_method: 'string' })
  if (!p.email) throw badRequest('validation_failed', 'Password recovery requires an email')
  const email = validEmail(p.email)
  validatePkce(p.code_challenge_method, p.code_challenge)
  const u = await maybe(userByEmail(k.pool, email, k.aud)).catch(orFail('Unable to process request'))
  if (!u) {
    const { maxFrequency } = k.c.mailer
    if (k.c.strict && maxFrequency > 0 && !k.shared.limits.allow('recovery of nobody', email, { burst: 1, perSecond: 1 / maxFrequency })) tooSoon(new Date(), maxFrequency, 'over_email_send_rate_limit')
    return json(200, {}, k.headers)
  }
  if (p.code_challenge) await createFlowState(k.pool, 'recovery', 'recovery', p, u.id)
  await k.transaction(async (tx) => {
    await k.audit(tx, u, 'user_recovery_requested')
    await sendCode(k, tx, u, 'recovery', !!p.code_challenge)
  })
  return json(200, {}, k.headers)
}

// ── once more ──
export async function resend(k: Call): Promise<Response> {
  const p = await k.body({ type: 'string', email: 'string', phone: 'string', code_challenge: 'string', code_challenge_method: 'string' })
  if (p.type === 'signup' || p.type === 'email_change') validatePkce(p.code_challenge_method, p.code_challenge)
  else if (p.type !== 'sms' && p.type !== 'phone_change') throw badRequest('validation_failed', 'Missing one of these types: signup, email_change, sms, phone_change')
  if (!p.email && p.type === 'signup') throw badRequest('validation_failed', 'Type provided requires an email address')
  if (!p.phone && p.type === 'sms') throw badRequest('validation_failed', 'Type provided requires a phone number')
  if (p.email && p.phone) throw badRequest('validation_failed', 'Only an email address or phone number should be provided.')
  if (p.email) {
    if (!k.c.external.email.enabled) throw badRequest('email_provider_disabled', 'Email logins are disabled')
    p.email = validEmail(p.email)
  } else if (p.phone) {
    if (!k.c.external.phone) throw badRequest('phone_provider_disabled', 'Phone logins are disabled')
    p.phone = validPhone(p.phone)
  } else throw badRequest('validation_failed', 'Missing email address or phone number')
  const u = await maybe(p.email ? userByEmail(k.pool, p.email, k.aud) : userByPhone(k.pool, p.phone, k.aud)).catch(orFail('Unable to process request'))
  const waiting = u && { signup: !u.email_confirmed_at, sms: !u.phone_confirmed_at, email_change: !!u.email_change, phone_change: !!u.phone_change }[p.type]
  if (!waiting) return json(200, {}, k.headers)
  const pkce = !!p.code_challenge
  const id = await k.transaction(async (tx): Promise<string> => {
    switch (p.type) {
      case 'signup':
        await k.audit(tx, u, 'user_confirmation_requested')
        if (pkce) await createFlowState(tx, 'email/signup', 'email/signup', p, u.id)
        await sendCode(k, tx, u, 'signup', pkce)
        return ''
      case 'sms':
        await k.audit(tx, u, 'user_recovery_requested')
        return sendPhoneCode(k, tx, u, p.phone, 'confirmation', 'sms')
      case 'email_change':
        if (pkce) await createFlowState(tx, 'email_change', 'email_change', p, u.id)
        await sendEmailChange(k, tx, u, u.email_change!, pkce)
        return ''
      default:
        return sendPhoneCode(k, tx, u, u.phone_change!, 'phone_change', 'sms')
    }
  })
  return json(200, id ? { message_id: id } : {}, k.headers)
}

// ── invitations ──
/** The account someone is invited to: made without a password, to be confirmed by the letter. */
export async function createInvited(k: Call, tx: Tx, u: User): Promise<void> {
  await saveNewUser(k, tx, u)
  u.identities = [await k.createIdentity(tx, u, 'email', { sub: u.id, email: u.email, email_verified: false, phone_verified: false })]
}
export async function invite(k: Call): Promise<Response> {
  const p = await k.body({ email: 'string', data: 'object' })
  const email = validEmail(p.email)
  const existing = await maybe(userByEmail(k.pool, email, k.aud)).catch(orFail('Database error finding user'))
  const u = existing ?? newUser({ email, aud: k.aud, data: p.data })
  if (!existing) {
    u.raw_app_meta_data = accountData('email')
    await beforeUserCreated(k, u)
  }
  await k.transaction(async (tx) => {
    if (existing?.email_confirmed_at) throw unprocessable('email_exists', DUPLICATE_EMAIL)
    if (!existing) await createInvited(k, tx, u)
    await k.audit(tx, k.admin!, 'user_invited', { user_id: u.id, user_email: u.email ?? '' })
    await sendCode(k, tx, u, 'invite')
  })
  await afterUserCreated(k, u)
  return json(200, userJson(u), k.headers)
}
