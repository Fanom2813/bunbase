/** What people do with their own account. */
import { audOf, createFlowState, UUID, type Call } from './api.js'
import { tokenHash } from './crypto.js'
import { badRequest, DUPLICATE_EMAIL, DUPLICATE_PHONE, forbidden, HttpError, json, notFound, unprocessable } from './errors.js'
import { userJson } from './json.js'
import { notify, sendCode, sendEmailChange, sendPhoneCode, smsSender, validChannel, validEmail, validPhone } from './mail.js'
import {
  aalAndAmr, clearOneTimeTokens, duplicateEmail, emailFromIdentities, hasPassword, highestAal, logout as logoutAll, logoutSession, maybe, PKCE_PREFIX, savePassword, updateAppMeta, updateOnly,
  updateProviders, updateUserMeta, userByPhone, type Tx, type User,
} from './models.js'
import { orFail } from './signup.js'
import { checkOwnPassword, storedPassword } from './token.js'
import { emailChangeVerified, phoneVerified } from './verify.js'

export async function getUser(k: Call): Promise<Response> {
  const aud = audOf(k.claims)
  if (!aud || k.aud !== aud) throw badRequest('validation_failed', "Token audience doesn't match request audience")
  return json(200, userJson(k.user!), k.headers)
}

const DAY = 86_400_000
export async function updateUser(k: Call): Promise<Response> {
  const p = await k.body({
    email: 'string', password: 'string?', current_password: 'string?', nonce: 'string', data: 'object', app_metadata: 'object', phone: 'string', channel: 'string', code_challenge: 'string', code_challenge_method: 'string',
  })
  const u = k.user!
  const s = k.session
  const { c } = k
  if (p.email) p.email = validEmail(p.email)
  if (p.phone) {
    p.phone = validPhone(p.phone)
    p.channel ||= 'sms'
    validChannel(k, p.channel)
  }
  if (p.password !== null) await k.checkPassword(p.password)
  if (p.app_metadata && !(c.jwt.aud === u.aud && u.role === c.jwt.adminGroup)) throw forbidden('not_admin', 'Updating app_metadata requires admin privileges')
  const newEmail = !!p.email && p.email !== (u.email ?? '')
  const newPhone = !!p.phone && p.phone !== (u.phone ?? '')
  if (highestAal(u) === 'aal2' && s?.aal !== 'aal2' && (p.password || newEmail || newPhone))
    throw new HttpError(401, 'insufficient_aal', 'AAL2 session is required to update email or password when MFA is enabled.')
  if (u.is_anonymous && p.password && !p.email && !p.phone) throw unprocessable('validation_failed', 'Updating password of an anonymous user without an email or phone is not allowed')
  if (u.is_sso_user && (p.password || newEmail || newPhone || p.nonce)) throw unprocessable('user_sso_managed', 'Updating email, phone, password of a SSO account only possible via SSO')
  if (newEmail && (await duplicateEmail(k.pool, p.email, k.aud, u, c.experimental.linkingDomains).catch(orFail('Database error checking email')))) throw unprocessable('email_exists', DUPLICATE_EMAIL)
  if (newPhone && (await maybe(userByPhone(k.pool, p.phone, k.aud)).catch(orFail('Database error checking phone')))) throw unprocessable('phone_exists', DUPLICATE_PHONE)

  const isFirst = !!p.password && !hasPassword(u)
  if (p.password !== null) {
    if (c.security.reauthenticateForPassword && (!s || Date.now() >= s.created_at.getTime() + DAY)) {
      if (!p.nonce) throw badRequest('reauthentication_needed', 'Password update requires reauthentication')
      await checkNonce(k, u, p.nonce)
    }
    if (p.password && hasPassword(u)) {
      const recovering = s && aalAndAmr(s, u).amr.some((a) => ['otp', 'magiclink', 'recovery'].includes(a.method))
      if (c.security.currentPasswordForPassword && !recovering) {
        const message = 'Current password required when setting new password.'
        if (!p.current_password) throw badRequest('current_password_required', message)
        if (!(await checkOwnPassword(k, u, p.current_password)).valid) throw badRequest('current_password_invalid', message)
      }
      if ((await checkOwnPassword(k, u, p.password)).valid) throw unprocessable('same_password', 'New password should be different from the old password.')
    }
    u.encrypted_password = await storedPassword(k, u.id, p.password)
  }

  await k.transaction(async (tx) => {
    if (p.password !== null) {
      await savePassword(tx, u, s?.id).catch(orFail('Error during password storage'))
      await k.audit(tx, u, 'user_updated_password')
      if (isFirst) await k.ensureEmailIdentity(tx, u)
      await notify(k, tx, u, 'password_changed_notification')
    }
    if (p.data) await updateUserMeta(tx, u, p.data).catch(orFail('Error updating user'))
    if (p.app_metadata) await updateAppMeta(tx, u, p.app_metadata).catch(orFail('Error updating user'))
    if (newEmail) {
      if (u.is_anonymous && c.mailer.autoconfirm) {
        u.email_change = p.email
        await emailChangeVerified(k, tx, u, { token: '', token_hash: '' })
      } else {
        if (p.code_challenge) await createFlowState(tx, 'email_change', 'email_change', p, u.id)
        await sendEmailChange(k, tx, u, p.email, !!p.code_challenge)
      }
    }
    if (newPhone) {
      if (c.sms.autoconfirm) {
        u.phone_change = p.phone
        await phoneVerified(k, tx, u, 'phone_change', p.phone)
      } else await sendPhoneCode(k, tx, u, p.phone, 'phone_change', validChannel(k, p.channel))
    }
    await k.audit(tx, u, 'user_modified')
  })
  return json(200, userJson(u), k.headers)
}

// ── proving it is still them ──
export async function reauthenticate(k: Call): Promise<Response> {
  const u = k.user!
  if (!u.email && !u.phone) throw badRequest('validation_failed', 'Reauthentication requires the user to have an email or a phone number')
  if (u.email && !u.email_confirmed_at) throw unprocessable('email_not_confirmed', 'Please verify your email first.')
  if (!u.email && !u.phone_confirmed_at) throw unprocessable('phone_not_confirmed', 'Please verify your phone first.')
  const id = await k.transaction(async (tx) => {
    await k.audit(tx, u, 'user_reauthenticate_requested')
    if (!u.email) return sendPhoneCode(k, tx, u, u.phone!, 'reauthentication', 'sms')
    await sendCode(k, tx, u, 'reauthentication')
    return ''
  })
  return json(200, id ? { message_id: id } : {}, k.headers)
}
async function checkNonce(k: Call, u: User, nonce: string): Promise<void> {
  const invalid = () => unprocessable('reauthentication_not_valid', 'Nonce has expired or is invalid')
  if (!u.reauthentication_token || !u.reauthentication_sent_at) throw invalid()
  if (!u.email && u.phone && k.c.sms.sender?.verify) {
    await smsSender(k).verify!(u.phone, nonce).catch((e: unknown) => {
      throw forbidden('otp_expired', 'Token has expired or is invalid').because(e)
    })
    return
  }
  const hash = tokenHash(u.email || u.phone || '', nonce)
  const expiry = u.email ? k.c.mailer.otpExp : k.c.sms.otpExp
  if (Date.now() >= u.reauthentication_sent_at.getTime() + expiry * 1000 || !k.guess(u.reauthentication_token, [hash, PKCE_PREFIX + hash].includes(u.reauthentication_token))) throw invalid()
  u.reauthentication_token = ''
  await updateOnly(k.pool, 'users', u, 'reauthentication_token')
  await clearOneTimeTokens(k.pool, u.id)
}

export async function logout(k: Call): Promise<Response> {
  const scope = k.url.searchParams.get('scope') || 'global'
  if (!['global', 'local', 'others'].includes(scope)) throw badRequest('validation_failed', `Unsupported logout scope ${JSON.stringify(scope)}`)
  await k
    .transaction(async (tx) => {
      await k.audit(tx, k.user!, 'logout')
      if (k.session && scope === 'local') await logoutSession(tx, k.session.id)
      else if (k.session && scope === 'others') await tx.query('delete from auth.sessions where id != $1 and user_id = $2', [k.session.id, k.user!.id])
      else await logoutAll(tx, k.user!.id)
    })
    .catch(orFail('Error logging out user'))
  return new Response(null, { status: 204, headers: k.headers })
}

// ── ways to sign in ──
export async function deleteIdentity(k: Call): Promise<Response> {
  const [id] = k.params
  if (!UUID.test(id)) throw notFound('validation_failed', 'identity_id must be an UUID')
  const aud = audOf(k.claims)
  if (!aud || k.aud !== aud) throw forbidden('unexpected_audience', "Token audience doesn't match request audience")
  const u = k.user!
  if (u.identities.length <= 1) throw unprocessable('single_identity_not_deletable', 'User must have at least 1 identity after unlinking')
  const identity = u.identities.find((i) => i.id === id.toLowerCase())
  if (!identity) throw unprocessable('identity_not_found', "Identity doesn't exist")
  const to = u.email ?? ''
  await k.transaction(async (tx: Tx) => {
    await k.audit(tx, u, 'identity_unlinked', { identity_id: identity.id, provider: identity.provider, provider_id: identity.provider_id }, k.ip).catch(orFail('Error recording audit log entry'))
    await tx.query('delete from auth.identities where id = $1', [identity.id]).catch(orFail('Database error deleting identity'))
    if (identity.provider === 'phone') {
      Object.assign(u, { phone: null, phone_confirmed_at: null })
      await updateOnly(tx, 'users', u, 'phone', 'phone_confirmed_at').catch(orFail('Database error updating user phone'))
    } else if (!(await emailFromIdentities(tx, u, k.c.mailer.autoconfirm).catch(orFail('Database error updating user email'))))
      throw unprocessable('email_conflict_identity_not_deletable', 'Unable to unlink identity due to email conflict')
    await updateProviders(tx, u).catch(orFail('Database error updating user providers'))
  })
  if (to) await notify(k, k.pool, u, 'identity_unlinked_notification', { provider: identity.provider, to })
  return json(200, {}, k.headers)
}
