/** Second factors: an authenticator app, a phone, a security key, and codes for when all of those are lost. */
import { UUID, type Call } from './api.js'
import { safeEqual } from '../../crypto.js'
import { decryptString, encryptString, generateOtp } from './crypto.js'
import { badRequest, CommitWith, forbidden, HttpError, internal, json, notFound, tooMany, unprocessable } from './errors.js'
import { runHook } from './hooks.js'
import { tokenJson, userJson, type TokenAnswer } from './json.js'
import { notify, renderTemplate, smsSender, tooSoon, validChannel, validPhone } from './mail.js'
import { insert, logout, logoutBelow, NIL, select, updateOnly, userById, uuid, type Factor, type Json, type Tx, type User } from './models.js'
import { qrSvg } from '../qr.js'
import { generateTotpSecret, verifyTotp } from '../totp.js'
import { orFail } from './signup.js'
import { raiseSession } from './tokens.js'
import * as keys from './security-keys.js'

export interface Challenge { id: string; factor_id: string; created_at: Date; verified_at: Date | null; ip_address: string; otp_code: string | null; web_authn_session_data: Json | null }
interface CodeSet { id: string; user_id: string; mfa_factor_id: string; failed_verification_count: number; verification_locked_until: Date | null; created_at: Date; updated_at: Date }
type Kind = 'totp' | 'phone' | 'webauthn'

const AMR: Record<string, string> = { totp: 'totp', phone: 'mfa/phone', webauthn: 'mfa/webauthn', recovery_code: 'mfa/recovery_code' }
const LABEL: Record<Kind, string> = { totp: 'TOTP', phone: 'Phone', webauthn: 'WebAuthn' }
const UNKNOWN_TYPE = () => badRequest('validation_failed', 'factor_type needs to be totp, phone, or webauthn')
const factors = (tx: Tx, userId: string) => select<Factor>(tx, 'mfa_factors', 'where user_id = $1 order by created_at, id', [userId])
const factorById = async (tx: Tx, id: string): Promise<Factor | undefined> => (await select<Factor>(tx, 'mfa_factors', 'where id = $1', [id]))[0]
export const deleteFactor = (tx: Tx, id: string) => tx.query('delete from auth.mfa_factors where id = $1', [id])

/** The factor in the address, which has to be the user's own. */
export async function loadFactor(k: Call, id: string): Promise<void> {
  if (!UUID.test(id)) throw notFound('validation_failed', 'factor_id must be an UUID')
  const [f] = await select<Factor>(k.pool, 'mfa_factors', 'where user_id = $1 and id = $2', [k.user!.id, id]).catch(orFail('Database error loading factor'))
  if (!f) throw notFound('mfa_factor_not_found', 'Factor not found')
  k.factor = f
}

function newFactor(u: User, name: string, type: Factor['factor_type'], status: Factor['status'], more: Partial<Factor> = {}): Factor {
  const now = new Date()
  return {
    id: uuid(), user_id: u.id, friendly_name: name, factor_type: type, status, created_at: now, updated_at: now, secret: '', phone: null, last_challenged_at: null,
    web_authn_credential: null, web_authn_aaguid: null, last_webauthn_challenge_data: null, ...more,
  }
}
/** Sessions that got their level from this factor lose it. */
export async function downgradeSessions(tx: Tx, f: Factor): Promise<void> {
  await tx.query('delete from auth.mfa_amr_claims where authentication_method = $2 and session_id in (select id from auth.sessions where factor_id = $1)', [f.id, AMR[f.factor_type]])
  await tx.query(`update auth.sessions set aal = 'aal1', factor_id = null where user_id = $1 and factor_id = $2`, [f.user_id, f.id])
}

/** Whether another one may be added; brings `u.factors` up to date. */
async function checkRoom(k: Call, u: User, name: string): Promise<void> {
  const { mfa } = k.c
  await k.pool.query(
    `delete from auth.mfa_factors where status != 'verified' and not exists (select 1 from auth.mfa_challenges c where c.factor_id = mfa_factors.id)
       and created_at <= $1`,
    [new Date(Date.now() - mfa.factorExpiry * 1000)]
  )
  u.factors = await factors(k.pool, u.id)
  if (u.factors.some((f) => (f.friendly_name ?? '') === name)) throw unprocessable('mfa_factor_name_conflict', `A factor with the friendly name ${JSON.stringify(name)} for this user already exists`)
  const verified = u.factors.filter((f) => f.status === 'verified').length
  if (u.factors.length >= mfa.maxEnrolled || verified >= mfa.maxVerified)
    throw unprocessable('too_many_enrolled_mfa_factors', 'Maximum number of verified factors reached, unenroll to continue')
  if (verified > 0 && k.session && k.session.aal !== 'aal2') throw forbidden('insufficient_aal', 'AAL2 required to enroll a new factor')
}

// ── adding one ──
export async function enroll(k: Call): Promise<Response> {
  if (!k.session) throw internal('A valid session and a registered user are required to enroll a factor')
  const p = await k.body({ friendly_name: 'string', factor_type: 'string', issuer: 'string', phone: 'string' })
  const kind = p.factor_type as Kind
  if (!Object.hasOwn(LABEL, kind)) throw UNKNOWN_TYPE()
  if (!k.c.mfa[kind].enroll) throw unprocessable(`mfa_${kind}_enroll_not_enabled`, `MFA enroll is disabled for ${LABEL[kind]}`)
  const u = k.user!
  const f = newFactor(u, p.friendly_name, kind, 'unverified')
  let more: Json = {}
  if (kind === 'phone') {
    if (!p.phone) throw badRequest('validation_failed', 'Phone number required to enroll Phone factor')
    f.phone = validPhone(p.phone)
    const same = u.factors.filter((o) => o.factor_type === 'phone' && o.phone === f.phone)
    if (same.some((o) => o.status === 'verified')) throw unprocessable('mfa_verified_factor_exists', 'A verified phone factor already exists, unenroll the existing factor to continue')
    // (or enrolling the number again would be a way to have it sent text after text)
    if (k.c.strict) f.last_challenged_at = same.map((o) => o.last_challenged_at).filter((at) => at !== null).sort((a, b) => +b - +a)[0] ?? null
    for (const o of same) await deleteFactor(k.pool, o.id).catch(orFail('Database error deleting unverified phone factors'))
    more = { phone: p.phone }
  }
  let issuer = p.issuer
  if (kind === 'totp' && !issuer) {
    if (!URL.canParse(k.c.siteUrl)) throw internal('site url is improperly formatted')
    issuer = new URL(k.c.siteUrl).host
  }
  await checkRoom(k, u, p.friendly_name)
  if (kind === 'totp') {
    if (!u.email) throw internal('Error generating QR Code')
    const secret = generateTotpSecret()
    const query = new URLSearchParams({ algorithm: 'SHA1', digits: '6', issuer, period: '30', secret }).toString().replaceAll('+', '%20')
    const uri = `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURI(u.email)}?${query}`
    f.secret = seal(k, f.id, secret)
    more = { totp: { qr_code: qrSvg(uri), secret, uri } }
  }
  await k.transaction(async (tx) => {
    await insert(tx, 'mfa_factors', { ...f })
    await k.audit(tx, u, 'factor_in_progress', { factor_id: f.id, ...(kind === 'totp' ? {} : { factor_type: kind }) }, k.ip)
  })
  return json(200, { id: f.id, type: kind, friendly_name: p.friendly_name, ...more }, k.headers)
}
const seal = (k: Call, id: string, secret: string): string => (k.c.security.encryption.encrypt ? encryptString(id, secret, k.c.security.encryption) : secret)
function unseal(k: Call, id: string, stored: string, failure: string): { value: string; reseal: boolean } {
  const { encryption } = k.c.security
  try {
    const open = decryptString(id, stored, encryption)
    return open ? { value: open.value, reseal: encryption.encrypt && open.reencrypt } : { value: stored, reseal: encryption.encrypt }
  } catch (e) {
    throw internal(failure).because(e)
  }
}

// ── asking for it ──
export function newChallenge(k: Call, f: Factor, more: Partial<Challenge> = {}): Challenge {
  return { id: uuid(), factor_id: f.id, created_at: new Date(), verified_at: null, ip_address: k.ip, otp_code: '', web_authn_session_data: null, ...more }
}
async function saveChallenge(tx: Tx, f: Factor, c: Challenge): Promise<void> {
  await insert(tx, 'mfa_challenges', { ...c })
  f.last_challenged_at = new Date()
  await updateOnly(tx, 'mfa_factors', f, 'last_challenged_at')
}
export async function challenge(k: Call): Promise<Response> {
  const f = k.factor!
  const u = k.user!
  const kind = f.factor_type as Kind
  if (!Object.hasOwn(LABEL, kind)) throw UNKNOWN_TYPE()
  if (!k.c.mfa[kind].verify) throw unprocessable(`mfa_${kind}_verify_not_enabled`, `MFA verification is disabled for ${LABEL[kind]}`)
  let c = newChallenge(k, f)
  let more: Json = {}
  if (kind === 'webauthn') {
    const asked = await keys.challenge(k, u, f)
    c = { ...c, web_authn_session_data: asked.session }
    more = { webauthn: { type: asked.type, credential_options: asked.options } }
    await saveChallenge(k.pool, f, c)
  } else {
    if (kind === 'phone') c.otp_code = seal(k, c.id, await textCode(k, u, f))
    await k.transaction(async (tx) => {
      await saveChallenge(tx, f, c)
      await k.audit(tx, u, 'challenge_created', { factor_id: f.id, factor_status: f.status }, k.ip)
    })
  }
  return json(200, { id: c.id, type: kind, expires_at: Math.floor(expiry(k, c) / 1000), ...more }, k.headers)
}
const expiry = (k: Call, c: Challenge): number => c.created_at.getTime() + k.c.mfa.challengeExpiry * 1000

async function textCode(k: Call, u: User, f: Factor): Promise<string> {
  const { otpLength, maxFrequency, template } = k.c.mfa.phone
  const channel = validChannel(k, (await k.body({ channel: 'string' })).channel || 'sms')
  tooSoon(f.last_challenged_at, maxFrequency, 'over_sms_send_rate_limit')
  const otp = generateOtp(otpLength)
  const phone = f.phone!
  if (k.c.hooks.send_sms) {
    await runHook(k, null, 'send_sms', { user: userJson(u), sms: { otp, sms_type: 'mfa', phone } }).catch(orFail('error invoking hook'))
    return otp
  }
  const message = renderTemplate(template || 'Your code is {{ .Code }}', { Code: otp }, false)
  const sender = smsSender(k, 'Failed to get SMS provider')
  await sender.send(phone, message, channel, otp).catch(orFail('error sending message'))
  return otp
}

// ── proving it ──
async function openChallenge(k: Call, f: Factor, id: string): Promise<Challenge> {
  const [c] = await select<Challenge>(k.pool, 'mfa_challenges', 'where id = $1 and factor_id = $2', [id, f.id]).catch(orFail('Database error finding Challenge'))
  if (!c) throw unprocessable('mfa_factor_not_found', 'MFA factor with the provided challenge ID not found')
  if (c.verified_at || c.ip_address.replace(/\/\d+$/, '') !== k.ip) throw unprocessable('mfa_ip_address_mismatch', 'Challenge and verify IP addresses mismatch.')
  if (Date.now() >= expiry(k, c)) {
    await k.pool.query('delete from auth.mfa_challenges where id = $1', [c.id]).catch(orFail('Database error deleting challenge'))
    throw unprocessable('mfa_challenge_expired', `MFA challenge ${c.id} has expired, verify against another challenge or create a new challenge.`)
  }
  return c
}
async function askHook(k: Call, f: Factor, valid: boolean): Promise<void> {
  if (!k.c.hooks.mfa_verification_attempt) return
  const out = await runHook(k, null, 'mfa_verification_attempt', { user_id: f.user_id, factor_id: f.id, factor_type: f.factor_type, valid })
  if (out.decision !== 'reject') return
  await logout(k.pool, f.user_id)
  throw forbidden('mfa_verification_rejected', String(out.message || 'Further MFA verification attempts will be rejected.'))
}

export async function verify(k: Call): Promise<Response> {
  const p = await k.body({ challenge_id: 'string', code: 'string', webauthn: 'object' })
  if (p.challenge_id && !UUID.test(p.challenge_id)) throw badRequest('bad_json', `Could not parse request body as JSON: uuid: incorrect UUID length ${p.challenge_id.length} in string ${JSON.stringify(p.challenge_id)}`)
  const f = k.factor!
  const kind = f.factor_type as Kind
  if (!p.code && kind !== 'webauthn') throw badRequest('validation_failed', 'Code needs to be non-empty')
  if (!Object.hasOwn(LABEL, kind)) throw UNKNOWN_TYPE()
  // (GoTrue answers with the code for enrolling here)
  if (!k.c.mfa[kind].verify) throw unprocessable(kind === 'webauthn' ? 'mfa_webauthn_enroll_not_enabled' : `mfa_${kind}_verify_not_enabled`, `MFA verification is disabled for ${LABEL[kind]}`)
  const challengeId = p.challenge_id || NIL
  if (kind === 'webauthn') return verifyKey(k, f, challengeId, p.webauthn)

  const c = await openChallenge(k, f, challengeId)
  let valid = false
  let reseal: ((tx: Tx) => Promise<void>) | undefined
  if (kind === 'totp') {
    const secret = unseal(k, f.id, f.secret ?? '', 'Database error verifying MFA TOTP secret')
    valid = await verifyTotp(secret.value, p.code.trim())
    if (secret.reseal)
      reseal = async (tx) => {
        f.secret = seal(k, f.id, secret.value)
        await updateOnly(tx, 'mfa_factors', f, 'secret')
      }
  } else if (k.c.sms.sender?.verify) {
    await smsSender(k).verify!(f.phone!, p.code).catch((e: unknown) => {
      throw forbidden('otp_expired', 'Token has expired or is invalid').because(e)
    })
    valid = true
  } else {
    const code = unseal(k, c.id, c.otp_code ?? '', 'Database error verifying MFA TOTP secret')
    valid = safeEqual(code.value, p.code)
  }
  await askHook(k, f, valid)
  if (!valid) {
    await reseal?.(k.pool)
    throw unprocessable('mfa_verification_failed', kind === 'totp' ? 'Invalid TOTP code entered' : 'Invalid MFA Phone code entered')
  }
  return proven(k, f, c, async (tx) => {
    // a code is good once, also when it is sent twice at the same moment
    const { rows } = await tx.query('update auth.mfa_challenges set verified_at = $2 where id = $1 and verified_at is null returning id', [c.id, new Date()])
    if (rows.length === 0) throw unprocessable('mfa_ip_address_mismatch', 'Challenge and verify IP addresses mismatch.')
    if (f.status !== 'verified') await setVerified(tx, f)
    await reseal?.(tx)
  })
}
async function setVerified(tx: Tx, f: Factor): Promise<void> {
  f.status = 'verified'
  await updateOnly(tx, 'mfa_factors', f, 'status')
}
/** What follows for every kind of factor: a better session, and the end of those that have less. */
async function proven(k: Call, f: Factor, c: Challenge, record: (tx: Tx) => Promise<void>): Promise<Response> {
  const isNew = f.status !== 'verified'
  let u = k.user!
  const t = await k.transaction(async (tx): Promise<TokenAnswer> => {
    await k.audit(tx, u, 'verification_attempted', { factor_id: f.id, challenge_id: c.id, factor_type: f.factor_type }, k.ip)
    await record(tx)
    u = await userById(tx, u.id)
    const t = await raiseSession(k, tx, u, AMR[f.factor_type], f.id)
    await logoutBelow(tx, u.id, 'aal2').catch(orFail('Failed to update sessions.'))
    await tx.query(`delete from auth.mfa_factors where user_id = $1 and status = 'unverified' and factor_type = $2`, [u.id, f.factor_type]).catch(orFail('Error removing unverified factors.'))
    return t
  })
  if (isNew) await notify(k, k.pool, u, 'mfa_factor_enrolled_notification', { factorType: f.factor_type })
  return json(200, tokenJson(t), k.headers)
}
async function verifyKey(k: Call, f: Factor, challengeId: string, p: Json | null): Promise<Response> {
  if (!p) throw badRequest('validation_failed', 'WebAuthn config required')
  if (p.type !== 'create' && p.type !== 'request') throw badRequest('validation_failed', 'WebAuthn type must be create or request')
  if (!p.credential_response) throw badRequest('validation_failed', 'credential_response required')
  // Not the caller's to choose, though GoTrue lets them: a new key "created" for a factor in use would do for the one it has.
  if (p.type !== (f.status === 'verified' ? 'request' : 'create')) throw badRequest('validation_failed', `WebAuthn type can't be ${p.type} for ${f.status === 'verified' ? 'a verified' : 'an unverified'} factor`)
  const c = await openChallenge(k, f, challengeId)
  const answer = await keys.verify(k, k.user!, c.web_authn_session_data!, p.type, p.credential_response)
  const { rows } = await k.pool.query('delete from auth.mfa_challenges where id = $1 returning id', [c.id]).catch(orFail('Database error deleting challenge'))
  if (rows.length === 0) throw unprocessable('mfa_factor_not_found', 'MFA factor with the provided challenge ID not found')
  return proven(k, f, c, async (tx) => {
    if (f.status !== 'verified') {
      await setVerified(tx, f)
      f.web_authn_credential = answer.credential
      f.web_authn_aaguid = answer.aaguid
      await updateOnly(tx, 'mfa_factors', f, 'web_authn_credential', 'web_authn_aaguid')
    }
    f.last_webauthn_challenge_data = { challenge: { challenge_id: c.id, factor_id: c.factor_id, created_at: c.created_at, ip_address: c.ip_address, web_authn_session_data: c.web_authn_session_data }, type: p.type, credential_response: answer.response }
    await updateOnly(tx, 'mfa_factors', f, 'last_webauthn_challenge_data')
  })
}

// ── giving it up ──
export async function unenroll(k: Call): Promise<Response> {
  const f = k.factor!
  const u = k.user!
  if (!k.session) throw internal('A valid session and factor are required to unenroll a factor')
  if (f.factor_type === 'recovery_code') throw unprocessable('validation_failed', 'Recovery codes cannot be unenrolled with this endpoint, use DELETE /factors/recovery-codes')
  if (f.status === 'verified' && k.session.aal !== 'aal2') throw unprocessable('insufficient_aal', 'AAL2 required to unenroll verified factor')
  await k.transaction(async (tx) => {
    await removeOrphanedCodes(k, tx, u, f)
    await deleteFactor(tx, f.id)
    await k.audit(tx, u, 'factor_unenrolled', { factor_id: f.id, factor_status: f.status, session_id: k.session!.id }, k.ip)
    await downgradeSessions(tx, f)
  })
  await notify(k, k.pool, u, 'mfa_factor_unenrolled_notification', { factorType: f.factor_type })
  return json(200, { id: f.id }, k.headers)
}
/** Recovery codes stand in for another factor: with the last of those goes the reason for them. */
export async function removeOrphanedCodes(k: Call, tx: Tx, u: User, leaving: Factor): Promise<void> {
  if (leaving.status !== 'verified' || leaving.factor_type === 'recovery_code') return
  const set = await codeSet(tx, u.id, true).catch(orFail('Database error locking recovery code set'))
  if (!set) return
  u.factors = await factors(tx, u.id).catch(orFail('Database error loading factors'))
  if (u.factors.some((f) => f.id !== leaving.id && f.status === 'verified' && f.factor_type !== 'recovery_code')) return
  const codes = await factorById(tx, set.mfa_factor_id).catch(orFail('Database error finding recovery code factor'))
  if (!codes) throw internal('Database error finding recovery code factor')
  await deleteFactor(tx, codes.id).catch(orFail('Database error deleting recovery code factor'))
  await k.audit(tx, u, 'recovery_codes_deleted', { factor_id: codes.id, reason: 'last_factor_removed' }, k.ip)
  await downgradeSessions(tx, codes).catch(orFail('Database error downgrading sessions'))
}

// ── recovery codes ──
const codeSet = async (tx: Tx, userId: string, lock = false): Promise<CodeSet | undefined> =>
  (await select<CodeSet>(tx, 'mfa_recovery_code_sets', `where user_id = $1 limit 1${lock ? ' for update' : ''}`, [userId]))[0]
const NOT_ENROLLED = () => notFound('mfa_factor_not_found', 'The user has not enrolled recovery codes')
const WRONG_CODE = () => unprocessable('mfa_verification_failed', 'Invalid recovery code entered')
const LOCKED = () => tooMany('mfa_recovery_codes_locked', 'Too many failed verification attempts, try again later')
const ENROLL_OFF = () => unprocessable('mfa_recovery_codes_enroll_not_enabled', 'MFA enroll is disabled for recovery codes')
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'
const ARGON2 = { algorithm: 'argon2id', memoryCost: 19456, timeCost: 2 } as const
const needSession = (k: Call, what: string): void => {
  if (!k.session) throw internal(`A valid session and a registered user are required to ${what} recovery codes`)
}

async function newCodes(k: Call): Promise<{ codes: string[]; hashes: string[] }> {
  const { count, codeLength } = k.c.mfa.recoveryCodes
  const codes = new Set<string>()
  while (codes.size < count) codes.add(Array.from(crypto.getRandomValues(new Uint8Array(codeLength)), (b) => ALPHABET[b & 31]).join(''))
  const all = [...codes]
  const hashes: string[] = []
  for (const code of all) hashes.push(await Bun.password.hash(code, ARGON2))
  return { codes: all, hashes }
}
const saveCodes = (tx: Tx, setId: string, hashes: string[]) =>
  tx.query(`insert into auth.mfa_recovery_codes (id, mfa_recovery_code_set_id, code_hash, created_at) select gen_random_uuid(), $1, h, now() from unnest($2::text[]) h`, [setId, hashes])
async function countCodes(tx: Tx, setId: string): Promise<{ total: number; remaining: number }> {
  const { rows } = await tx
    .query<{ total: number; remaining: number }>('select count(*)::int as total, count(*) filter (where consumed_at is null)::int as remaining from auth.mfa_recovery_codes where mfa_recovery_code_set_id = $1', [setId])
    .catch(orFail('Database error counting recovery codes'))
  return rows[0]
}

export async function codesStatus(k: Call): Promise<Response> {
  const set = await codeSet(k.pool, k.user!.id).catch(orFail('Database error finding recovery code set'))
  if (!set) throw NOT_ENROLLED()
  return json(200, { id: set.mfa_factor_id, type: 'recovery_code', ...(await countCodes(k.pool, set.id)) }, k.headers)
}
export async function codesGenerate(k: Call): Promise<Response> {
  needSession(k, 'generate')
  const { mfa } = k.c
  const u = k.user!
  if (!mfa.recoveryCodes.enroll) throw ENROLL_OFF()
  const p = (await k.bodyText()) ? await k.body({ friendly_name: 'string' }) : { friendly_name: '' }
  if (k.session!.aal !== 'aal2') throw forbidden('insufficient_aal', 'AAL2 required to generate recovery codes')
  if (await codeSet(k.pool, u.id).catch(orFail('Database error finding recovery code set')))
    throw unprocessable('mfa_verified_factor_exists', 'Recovery codes are already enrolled for this user, use regenerate to rotate them')
  const f = newFactor(u, p.friendly_name.trim() ? p.friendly_name : 'Recovery codes', 'recovery_code', 'verified')
  await checkRoom(k, u, f.friendly_name!)
  if (!u.factors.some((o) => o.status === 'verified' && Object.hasOwn(LABEL, o.factor_type) && mfa[o.factor_type as Kind].verify))
    throw unprocessable('mfa_recovery_codes_sole_factor', 'At least one other verified factor is required to generate recovery codes')
  const { codes, hashes } = await newCodes(k)
  await k.transaction(async (tx) => {
    await insert(tx, 'mfa_factors', { ...f }).catch(orFail('Database error creating factor'))
    const id = uuid()
    const now = new Date()
    await insert(tx, 'mfa_recovery_code_sets', { id, user_id: u.id, mfa_factor_id: f.id, failed_verification_count: 0, verification_locked_until: null, created_at: now, updated_at: now })
      .then(() => saveCodes(tx, id, hashes))
      .catch(orFail('Database error creating recovery codes'))
    await k.audit(tx, u, 'recovery_codes_generated', { factor_id: f.id, count: codes.length }, k.ip)
  })
  await notify(k, k.pool, u, 'mfa_factor_enrolled_notification', { factorType: f.factor_type })
  return json(200, { id: f.id, type: 'recovery_code', friendly_name: f.friendly_name, total: codes.length, codes }, k.headers)
}
export async function codesRegenerate(k: Call): Promise<Response> {
  needSession(k, 'regenerate')
  const u = k.user!
  if (!k.c.mfa.recoveryCodes.enroll) throw ENROLL_OFF()
  if (k.session!.aal !== 'aal2') throw forbidden('insufficient_aal', 'AAL2 required to regenerate recovery codes')
  const set = await codeSet(k.pool, u.id).catch(orFail('Database error finding recovery code set'))
  const f = set && (await factorById(k.pool, set.mfa_factor_id).catch(orFail('Database error finding recovery code factor')))
  if (!f) throw NOT_ENROLLED()
  const { codes, hashes } = await newCodes(k)
  await k.transaction(async (tx) => {
    try {
      const { rows } = await tx.query(
        'update auth.mfa_recovery_code_sets set failed_verification_count = 0, verification_locked_until = null, updated_at = $2 where id = $1 returning id', [set.id, new Date()]
      )
      if (rows.length === 0) throw NOT_ENROLLED()
      await tx.query('delete from auth.mfa_recovery_codes where mfa_recovery_code_set_id = $1', [set.id])
      await saveCodes(tx, set.id, hashes)
    } catch (e) {
      if (e instanceof HttpError) throw e
      orFail('Database error replacing recovery codes')(e)
    }
    await k.audit(tx, u, 'recovery_codes_regenerated', { factor_id: f.id, count: codes.length }, k.ip)
  })
  return json(200, { id: f.id, type: 'recovery_code', ...(f.friendly_name ? { friendly_name: f.friendly_name } : {}), total: codes.length, codes }, k.headers)
}
const isLocked = (s: CodeSet, now: Date): boolean => !!s.verification_locked_until && now < s.verification_locked_until

export async function codesVerify(k: Call): Promise<Response> {
  needSession(k, 'verify')
  const { recoveryCodes: rules } = k.c.mfa
  if (!rules.verify) throw unprocessable('mfa_recovery_codes_verify_not_enabled', 'MFA verification is disabled for recovery codes')
  const code = (await k.body({ code: 'string' })).code.replace(/[-\s]/g, '').toLowerCase()
  if (!code) throw badRequest('validation_failed', 'Code needs to be non-empty')
  let u = k.user!
  const set = await codeSet(k.pool, u.id).catch(orFail('Database error finding recovery code set'))
  if (!set) throw WRONG_CODE()
  if (isLocked(set, new Date())) throw LOCKED()
  const f = await factorById(k.pool, set.mfa_factor_id).catch(orFail('Database error finding recovery code factor'))
  if (!f) throw WRONG_CODE()
  const unused = await select<{ id: string; code_hash: string }>(k.pool, 'mfa_recovery_codes', 'where mfa_recovery_code_set_id = $1 and consumed_at is null order by created_at, id', [set.id])
    .catch(orFail('Database error finding recovery codes'))
  let matched: string | undefined
  // (every one is tried, so that the time taken doesn't tell which)
  for (const c of unused) if ((await codeMatches(c.code_hash, code)) && !matched) matched = c.id
  await askHook(k, f, !!matched)
  const t = await k.transaction(async (tx): Promise<TokenAnswer> => {
    const held = await codeSet(tx, u.id, true).catch(orFail('Database error locking recovery code set'))
    if (!held) throw WRONG_CODE()
    const now = new Date()
    if (isLocked(held, now)) throw LOCKED()
    if (held.verification_locked_until) Object.assign(held, { failed_verification_count: 0, verification_locked_until: null })
    const consumed = !!matched && (await tx.query('update auth.mfa_recovery_codes set consumed_at = $2 where id = $1 and consumed_at is null returning id', [matched, now])
      .catch(orFail('Database error consuming recovery code'))).rows.length > 0
    if (consumed) Object.assign(held, { failed_verification_count: 0, verification_locked_until: null })
    else if (++held.failed_verification_count >= rules.maxAttempts) held.verification_locked_until = new Date(now.getTime() + rules.lockout * 1000)
    await updateOnly(tx, 'mfa_recovery_code_sets', held, 'failed_verification_count', 'verification_locked_until').catch(orFail('Database error recording failed verification'))
    if (!consumed) throw new CommitWith(WRONG_CODE())
    const { remaining } = await countCodes(tx, held.id)
    await k.audit(tx, u, 'recovery_codes_verified', { factor_id: f.id, remaining }, k.ip)
    u = await userById(tx, u.id)
    const t = await raiseSession(k, tx, u, AMR.recovery_code, f.id)
    await logoutBelow(tx, u.id, 'aal2').catch(orFail('Failed to update sessions.'))
    return t
  })
  return json(200, tokenJson(t), k.headers)
}
async function codeMatches(hash: string, code: string): Promise<boolean> {
  const m = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/.exec(hash)
  const [memory, time, threads] = (m ?? []).slice(1).map(Number)
  // (a hash from elsewhere must not cost more than ours could)
  if (m && memory <= 1024 * 1024 && memory >= 8 * threads && time > 0 && time <= 20 && threads > 0 && threads <= 16) {
    try {
      return await Bun.password.verify(code, hash, 'argon2id')
    } catch {
      /* falls through */
    }
  }
  console.warn('[bunbase] auth: a recovery code hash in the database is invalid')
  return false
}
export async function codesDelete(k: Call): Promise<Response> {
  needSession(k, 'delete')
  const u = k.user!
  if (k.session!.aal !== 'aal2') throw forbidden('insufficient_aal', 'AAL2 required to delete recovery codes')
  const [f] = await select<Factor>(k.pool, 'mfa_factors', `where user_id = $1 and factor_type = 'recovery_code'`, [u.id]).catch(orFail('Database error finding recovery code factor'))
  if (!f) throw NOT_ENROLLED()
  if (k.session!.factor_id === f.id)
    throw unprocessable('mfa_recovery_codes_in_use', 'Recovery codes cannot be deleted from a session that was verified with a recovery code. Verify with another factor first, or unenroll the factor you have lost access to.')
  await k.transaction(async (tx) => {
    await deleteFactor(tx, f.id).catch(orFail('Database error deleting recovery code factor'))
    await k.audit(tx, u, 'recovery_codes_deleted', { factor_id: f.id }, k.ip)
    await downgradeSessions(tx, f).catch(orFail('Database error downgrading sessions'))
  })
  await notify(k, k.pool, u, 'mfa_factor_unenrolled_notification', { factorType: f.factor_type })
  return json(200, { id: f.id }, k.headers)
}
