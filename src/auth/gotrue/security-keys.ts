/** WebAuthn: security keys as a second factor, and passkeys to sign in with. */
import type { AuthenticatorTransport } from '@simplewebauthn/server'

/** simplewebauthn takes about 14 MB to load, so it waits for the first passkey or security-key check. */
const webauthn = () => import('@simplewebauthn/server')
import NAMES from './aaguids.json' with { type: 'json' }
import { UUID, type Actor, type Call } from './api.js'
import { badRequest, forbidden, HttpError, internal, json, notFound, unprocessable } from './errors.js'
import { goTime, tokenJson } from './json.js'
import { highestAal, insert, maybe, updateOnly, userById, uuid, type Factor, type Json, type Tx, type User } from './models.js'
import { orFail } from './signup.js'
import { startSession } from './tokens.js'

/** A credential as go-webauthn stores it: bytes in base64. */
export interface Credential {
  id: string
  publicKey: string
  attestationType: string
  transport: string[] | null
  flags: { userPresent: boolean; userVerified: boolean; backupEligible: boolean; backupState: boolean }
  authenticator: { AAGUID: string; signCount: number; cloneWarning: boolean; attachment: string }
}
interface Asked { options: Json; session: Json }

const TIMEOUT = 300_000
/** ES256 to ES512, RS256 to RS512, PS256 to PS512, EdDSA */
const ALGORITHMS = [-7, -35, -36, -257, -258, -259, -37, -38, -39, -8]
const toUrl = (b64: string): string => Buffer.from(b64, 'base64').toString('base64url')
const toStd = (b64url: string): string => Buffer.from(b64url, 'base64url').toString('base64')
const std = (s: string): string => Buffer.from(s).toString('base64')

function relyingParty(k: Call) {
  const { rpId, rpName, rpOrigins } = k.c.webauthn
  if (rpOrigins.length === 0) throw new Error("must provide at least one value to the 'RPOrigins' field")
  return { id: rpId, name: rpName, origins: rpOrigins }
}
const newChallenge = (): string => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
const sessionOf = (challenge: string, rpId: string, more: Json): Json => ({ challenge, rpId, expires: '0001-01-01T00:00:00Z', ...more })

function askToCreate(k: Call, u: User, name: string, displayName: string, exclude: Json[], how: { selection: Json; attestation?: string }): Asked {
  const rp = relyingParty(k)
  if (!rp.id || !rp.name) throw new Error(`error generating credential creation: the relying party ${rp.id ? 'display name' : 'id'} must be provided`)
  const challenge = newChallenge()
  const pubKeyCredParams = ALGORITHMS.map((alg) => ({ type: 'public-key', alg }))
  const uv = String(how.selection.userVerification ?? '')
  return {
    options: {
      rp: { name: rp.name, id: rp.id }, user: { name, displayName, id: Buffer.from(u.id).toString('base64url') }, challenge, pubKeyCredParams, timeout: TIMEOUT,
      ...(exclude.length > 0 ? { excludeCredentials: exclude } : {}), authenticatorSelection: how.selection, ...(how.attestation ? { attestation: how.attestation } : {}),
    },
    session: sessionOf(challenge, rp.id, { user_id: std(u.id), userVerification: uv, credParams: pubKeyCredParams }),
  }
}
function askToSign(k: Call, u: User | null, allow: Credential[], userVerification: string): Asked {
  const rp = relyingParty(k)
  if (!rp.id) throw new Error('error generating assertion: the relying party id must be provided')
  const challenge = newChallenge()
  return {
    options: {
      challenge, timeout: TIMEOUT, rpId: rp.id,
      ...(allow.length > 0 ? { allowCredentials: allow.map((c) => ({ type: 'public-key', id: toUrl(c.id), ...(c.transport?.length ? { transports: c.transport } : {}) })) } : {}),
      ...(userVerification ? { userVerification } : {}),
    },
    session: sessionOf(challenge, rp.id, { user_id: u ? std(u.id) : null, ...(allow.length > 0 ? { allowed_credentials: allow.map((c) => c.id) } : {}), userVerification }),
  }
}

interface Response_ { id: string; rawId?: string; type?: string; response?: { transports?: string[]; userHandle?: string }; authenticatorAttachment?: string }
const isResponse = (v: unknown): v is Response_ => {
  const r = v as Response_ | null
  return typeof r === 'object' && r !== null && typeof r.id === 'string' && r.id !== '' && r.type === 'public-key' && typeof r.response === 'object' && r.response !== null
}
async function created(k: Call, session: Json, response: Response_): Promise<Credential> {
  const rp = relyingParty(k)
  const v = await (await webauthn()).verifyRegistrationResponse({
    response: response as never, expectedChallenge: String(session.challenge), expectedOrigin: rp.origins, expectedRPID: String(session.rpId), requireUserVerification: false,
    supportedAlgorithmIDs: ALGORITHMS,
  })
  if (!v.verified) throw new Error('registration not verified')
  const { credential, aaguid, credentialBackedUp, credentialDeviceType, fmt, userVerified } = v.registrationInfo
  return {
    id: toStd(credential.id), publicKey: Buffer.from(credential.publicKey).toString('base64'), attestationType: fmt, transport: response.response!.transports ?? null,
    flags: { userPresent: true, userVerified, backupEligible: credentialDeviceType === 'multiDevice', backupState: credentialBackedUp },
    authenticator: { AAGUID: Buffer.from(aaguid.replaceAll('-', ''), 'hex').toString('base64'), signCount: credential.counter, cloneWarning: false, attachment: response.authenticatorAttachment ?? '' },
  }
}
/** @returns the credential used, with its new counter */
async function signed(k: Call, session: Json, response: Response_, known: Credential[]): Promise<Credential> {
  const rp = relyingParty(k)
  const c = known.find((o) => toUrl(o.id) === response.id)
  if (!c) throw new Error('Unable to find the credential for the returned credential ID')
  const v = await (await webauthn()).verifyAuthenticationResponse({
    response: response as never, expectedChallenge: String(session.challenge), expectedOrigin: rp.origins, expectedRPID: String(session.rpId), requireUserVerification: false,
    credential: { id: response.id, publicKey: new Uint8Array(Buffer.from(c.publicKey, 'base64')), counter: c.authenticator.signCount, transports: (c.transport ?? undefined) as AuthenticatorTransport[] | undefined },
  })
  if (!v.verified) throw new Error('assertion not verified')
  if ((v.authenticationInfo.credentialDeviceType === 'multiDevice') !== c.flags.backupEligible) throw new Error('Backup Eligible flag inconsistency detected during login validation')
  return { ...c, authenticator: { ...c.authenticator, signCount: v.authenticationInfo.newCounter } }
}

// ── as a second factor ──
const keysOf = (u: User): Credential[] => u.factors.filter((f) => f.status === 'verified' && f.factor_type === 'webauthn' && f.web_authn_credential).map((f) => f.web_authn_credential as unknown as Credential)
export async function challenge(k: Call, u: User, f: Factor): Promise<{ type: 'create' | 'request'; options: Json; session: Json }> {
  const known = keysOf(u)
  if (f.status === 'verified') {
    if (known.length === 0) throw new Error('Found no credentials for user')
    const asked = askToSign(k, u, known, '')
    return { type: 'request', session: asked.session, options: { publicKey: asked.options } }
  }
  relyingParty(k)
  try {
    const name = u.email ?? ''
    const asked = askToCreate(k, u, name, name, known.map((c) => ({ type: 'public-key', id: toUrl(c.id), transports: ['usb', 'nfc'] })), { selection: {} })
    return { type: 'create', session: asked.session, options: { publicKey: asked.options } }
  } catch (e) {
    throw internal('Failed to generate WebAuthn registration data').because(e)
  }
}
export async function verify(k: Call, u: User, session: Json, type: 'create' | 'request', response: unknown): Promise<{ credential: Json; aaguid: string | null; response: Json }> {
  if (!isResponse(response)) throw badRequest('validation_failed', 'Invalid credential_response')
  const c = type === 'create' ? await created(k, session, response) : await signed(k, session, response, keysOf(u)).catch(orFail('Failed to validate WebAuthn MFA response'))
  return { credential: c as unknown as Json, aaguid: aaguidOf(c), response: { id: response.id, type: response.type, rawId: response.rawId, authenticatorAttachment: response.authenticatorAttachment, Raw: response } }
}
function aaguidOf(c: Credential): string | null {
  const hex = Buffer.from(c.authenticator.AAGUID, 'base64').toString('hex')
  return hex.length === 32 ? hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5') : null
}

// ── passkeys ──
interface Passkey {
  id: string; user_id: string; credential_id: string; public_key: string; attestation_type: string; aaguid: string | null; sign_count: number | string; transports: string[]
  backup_eligible: boolean; backed_up: boolean; friendly_name: string; created_at: Date; updated_at: Date; last_used_at: Date | null
}
interface Stored { id: string; session_data: Json; expires_at: Date }
const REQUIRED = { selection: { residentKey: 'required', userVerification: 'preferred' }, attestation: 'none' }
/** (the bytes as base64, which every engine passes on alike) */
async function passkeys(tx: Tx, where: string, params: unknown[]): Promise<Passkey[]> {
  const { rows } = await tx.query<{ row: Passkey }>(
    `select to_jsonb(c) || jsonb_build_object('credential_id', translate(encode(c.credential_id, 'base64'), E'\\n', ''), 'public_key', translate(encode(c.public_key, 'base64'), E'\\n', '')) as row
     from auth.webauthn_credentials c where ${where} order by c.created_at`,
    params
  )
  return rows.map(({ row: r }) => ({ ...r, created_at: new Date(r.created_at), updated_at: new Date(r.updated_at), last_used_at: r.last_used_at && new Date(r.last_used_at) }))
}
const passkeysOf = (tx: Tx, userId: string) => passkeys(tx, 'c.user_id = $1', [userId]).catch(orFail('Database error loading passkeys'))
const credentialOf = (p: Passkey): Credential => ({
  id: p.credential_id, publicKey: p.public_key, attestationType: p.attestation_type, transport: p.transports, flags: { userPresent: false, userVerified: false, backupEligible: p.backup_eligible, backupState: p.backed_up },
  authenticator: { AAGUID: Buffer.from((p.aaguid ?? '').replaceAll('-', ''), 'hex').toString('base64'), signCount: Number(p.sign_count), cloneWarning: false, attachment: '' },
})
const passkeyJson = (p: Passkey): Json => ({
  id: p.id, ...(p.friendly_name ? { friendly_name: p.friendly_name } : {}), created_at: goTime(p.created_at), ...(p.last_used_at ? { last_used_at: goTime(p.last_used_at) } : {}),
})

function mayManage(k: Call): void {
  if (highestAal(k.user!) === 'aal2' && k.session?.aal !== 'aal2') throw forbidden('insufficient_aal', 'AAL2 session is required to manage passkeys when MFA is enabled')
}
function mayRegister(k: Call): void {
  if (k.user!.is_sso_user) throw unprocessable('validation_failed', 'SSO users cannot register passkeys')
  mayManage(k)
}
const TOO_MANY = () => unprocessable('too_many_passkeys', 'Maximum number of passkeys reached')
async function saveChallenge(k: Call, userId: string | null, type: string, asked: Asked): Promise<Response> {
  const id = uuid()
  const now = new Date()
  const expires_at = new Date(now.getTime() + k.c.webauthn.challengeExpiry * 1000)
  await insert(k.pool, 'webauthn_challenges', { id, user_id: userId, challenge_type: type, session_data: asked.session, created_at: now, expires_at }).catch(orFail('Database error storing challenge'))
  return json(200, { challenge_id: id, options: asked.options, expires_at: Math.floor(expires_at.getTime() / 1000) }, k.headers)
}
/** The challenge an answer is for, which is gone with this. */
async function answered(k: Call, type: string, userId: string | null): Promise<{ session: Json; response: Response_ }> {
  const p = await k.body({ challenge_id: 'string', credential: 'any' })
  if (!p.challenge_id) throw badRequest('validation_failed', 'challenge_id is required')
  if (p.credential === undefined) throw badRequest('validation_failed', 'credential is required')
  if (!UUID.test(p.challenge_id)) throw badRequest('validation_failed', 'challenge_id must be a valid UUID')
  const { rows } = await k.pool
    .query<Stored>('delete from auth.webauthn_challenges where id = $1 and challenge_type = $2 and user_id is not distinct from $3::uuid returning *', [p.challenge_id, type, userId])
    .catch(orFail('Database error consuming challenge'))
  if (rows.length === 0) throw badRequest('webauthn_challenge_not_found', 'Challenge not found or already used')
  if (Date.now() >= new Date(rows[0].expires_at).getTime()) throw badRequest('webauthn_challenge_expired', 'Challenge has expired')
  if (!isResponse(p.credential)) throw badRequest('webauthn_verification_failed', 'Invalid credential response')
  return { session: rows[0].session_data, response: p.credential }
}
function ready(k: Call): void {
  try {
    relyingParty(k)
  } catch (e) {
    throw internal('Failed to initialize WebAuthn').because(e)
  }
}
const refused = (e: unknown): never => {
  throw badRequest('webauthn_verification_failed', 'Credential verification failed').because(e)
}

export async function registrationOptions(k: Call): Promise<Response> {
  mayRegister(k)
  const u = k.user!
  const known = await passkeysOf(k.pool, u.id)
  if (known.length >= k.c.passkeys.maxPerUser) throw TOO_MANY()
  const name = u.email || u.phone || ''
  const given = u.raw_user_meta_data?.name
  const display = typeof given === 'string' && given ? given : name
  let asked: Asked
  try {
    asked = askToCreate(k, u, name, display, known.map((c) => ({ type: 'public-key', id: toUrl(c.credential_id) })), REQUIRED)
  } catch (e) {
    throw internal('Failed to generate WebAuthn registration options').because(e)
  }
  return saveChallenge(k, u.id, 'registration', asked)
}
export async function registrationVerify(k: Call): Promise<Response> {
  mayRegister(k)
  const u = k.user!
  const { session, response } = await answered(k, 'registration', u.id)
  ready(k)
  const c = await created(k, session, response).catch(refused)
  const aaguid = aaguidOf(c)
  const id = uuid()
  const now = new Date()
  const friendly_name = (NAMES as Record<string, string>)[aaguid ?? ''] ?? 'Passkey'
  await k
    .transaction(async (tx) => {
      // (one at a time for each user, or two at once could both be the last allowed)
      await tx.query('select id from auth.users where id = $1 for update', [u.id])
      const { rows } = await tx.query<{ n: number }>('select count(*)::int as n from auth.webauthn_credentials where user_id = $1', [u.id])
      if (rows[0].n >= k.c.passkeys.maxPerUser) throw TOO_MANY()
      const saved = await tx.query(
        `insert into auth.webauthn_credentials (id, user_id, credential_id, public_key, attestation_type, aaguid, sign_count, transports, backup_eligible, backed_up, friendly_name, created_at, updated_at)
         values ($1, $2, decode($3, 'base64'), decode($4, 'base64'), $5, $6, $7, $8::text::jsonb, $9, $10, $11, $12, $12) on conflict (credential_id) do nothing returning id`,
        [id, u.id, c.id, c.publicKey, c.attestationType, aaguid, c.authenticator.signCount, JSON.stringify(c.transport ?? []), c.flags.backupEligible, c.flags.backupState, friendly_name, now]
      )
      if (saved.rows.length === 0) throw unprocessable('webauthn_credential_exists', 'This credential is already registered')
      await k.audit(tx, u, 'passkey_created', { passkey_id: id }, k.ip)
    })
    .catch((e: unknown) => (e instanceof HttpError ? Promise.reject(e) : orFail('Database error creating passkey')(e)))
  return json(200, { id, friendly_name, created_at: goTime(now) }, k.headers)
}

export async function authenticationOptions(k: Call): Promise<Response> {
  ready(k)
  let asked: Asked
  try {
    asked = askToSign(k, null, [], 'preferred')
  } catch (e) {
    throw internal('Failed to generate WebAuthn authentication options').because(e)
  }
  return saveChallenge(k, null, 'authentication', asked)
}
export async function authenticationVerify(k: Call): Promise<Response> {
  const { session, response } = await answered(k, 'authentication', null)
  ready(k)
  // the key says whose it is; that it is theirs is what the signature proves
  const id = Buffer.from(String(response.response!.userHandle ?? ''), 'base64url').toString()
  const u = UUID.test(id) ? await maybe(userById(k.pool, id)) : null
  if (!u) throw refused(new Error('no user for the user handle'))
  const mine = await passkeysOf(k.pool, u.id)
  const c = await signed(k, session, response, mine.map(credentialOf)).catch(refused)
  if (u.email && !u.email_confirmed_at) throw forbidden('email_not_confirmed', 'Email not confirmed')
  if (u.phone && !u.phone_confirmed_at) throw forbidden('phone_not_confirmed', 'Phone not confirmed')
  if (u.banned_until && new Date() < u.banned_until) throw forbidden('user_banned', 'User is banned')
  const p = mine.find((o) => o.credential_id === c.id)!
  const t = await k.transaction(async (tx) => {
    await tx.query('update auth.webauthn_credentials set sign_count = $2, last_used_at = $3, updated_at = $3 where id = $1', [p.id, c.authenticator.signCount, new Date()])
    await k.audit(tx, u, 'login', { passkey_id: p.id }, k.ip)
    return startSession(k, tx, u, 'passkey')
  })
  return json(200, tokenJson(t), k.headers)
}

export async function list(k: Call): Promise<Response> {
  return json(200, (await passkeysOf(k.pool, k.user!.id)).map(passkeyJson), k.headers)
}
const NOT_FOUND = () => notFound('validation_failed', 'Passkey not found')
async function ownPasskey(k: Call, id: string): Promise<Passkey> {
  if (!UUID.test(id)) throw NOT_FOUND()
  const [p] = await passkeys(k.pool, 'c.id = $1 and c.user_id = $2', [id, k.user!.id]).catch(orFail('Database error loading passkey'))
  if (!p) throw NOT_FOUND()
  return p
}
export async function rename(k: Call): Promise<Response> {
  if (!UUID.test(k.params[0])) throw NOT_FOUND()
  const { friendly_name } = await k.body({ friendly_name: 'string' })
  if (!friendly_name) throw badRequest('validation_failed', 'friendly_name is required')
  if ([...friendly_name].length > 120) throw badRequest('validation_failed', 'friendly_name must be 120 characters or less')
  const p = await ownPasskey(k, k.params[0])
  p.friendly_name = friendly_name
  await k
    .transaction(async (tx) => {
      await updateOnly(tx, 'webauthn_credentials', p, 'friendly_name')
      await k.audit(tx, k.user!, 'passkey_updated', { passkey_id: p.id }, k.ip)
    })
    .catch(orFail('Database error updating passkey'))
  return json(200, passkeyJson(p), k.headers)
}
async function removePasskey(k: Call, id: string, actor: Actor, more: Json): Promise<Response> {
  const p = await ownPasskey(k, id)
  await k
    .transaction(async (tx) => {
      await tx.query('delete from auth.webauthn_credentials where id = $1', [p.id])
      await k.audit(tx, actor, 'passkey_deleted', { ...more, passkey_id: p.id }, k.ip)
    })
    .catch(orFail('Database error deleting passkey'))
  return new Response(null, { status: 204, headers: k.headers })
}
export async function remove(k: Call): Promise<Response> {
  mayManage(k)
  return removePasskey(k, k.params[0], k.user!, {})
}
export const adminRemove = (k: Call): Promise<Response> => removePasskey(k, k.params[1], k.admin!, { user_id: k.user!.id })
