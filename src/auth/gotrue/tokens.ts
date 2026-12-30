/** Sessions and their tokens: starting one, and trading a refresh token for the next. */
import { isObject } from '../../object.js'
import { runHook } from './hooks.js'
import type { Call } from './api.js'
import { encodeRefreshToken } from './crypto.js'
import { badRequest, CommitWith, conflict, HttpError, internal, NotFound, OAuthError } from './errors.js'
import type { TokenAnswer } from './json.js'
import { signToken } from '../../jwt.js'
import {
  aalAndAmr, activeToken, addClaim, byRefreshToken, createRefreshToken, createSession, highestAal, isBanned, lastRefreshedAt, logoutSession, maybe, newSession, NIL, revokeFamily,
  select, sessionById, sessionFault, sessionKey, sessionTag, setupCounter, updateOnly, type Grant, type Json, type RefreshToken, type Session, type Tx, type User,
} from './models.js'

export const grantOf = (k: Call): Grant => ({ userAgent: k.userAgent, ip: k.ip })
const seconds = (d: Date): number => Math.floor(d.getTime() / 1000)

const REQUIRED = ['aud', 'exp', 'iat', 'sub', 'email', 'phone', 'role', 'aal', 'session_id', 'is_anonymous']
const TYPES: Record<string, (v: unknown) => boolean> = {
  ...Object.fromEntries(['jti', 'iss', 'sub', 'email', 'phone', 'role', 'aal', 'session_id', 'client_id'].map((n) => [n, (v: unknown) => typeof v === 'string'])),
  ...Object.fromEntries(['exp', 'iat', 'nbf'].map((n) => [n, Number.isInteger])),
  ...Object.fromEntries(['app_metadata', 'user_metadata'].map((n) => [n, isObject])),
  aud: (v) => typeof v === 'string' || Array.isArray(v),
  amr: (v) => Array.isArray(v) && v.every((e) => typeof e === 'string' || (typeof e === 'object' && e !== null)),
}
const WANTED: Record<string, string> = { exp: 'integer', iat: 'integer', nbf: 'integer', app_metadata: 'object', user_metadata: 'object', aud: 'string/array', amr: 'array' }
/** What a hook may not take out of a token, or change the kind of. */
function checkClaims(claims: Json): void {
  const kind = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v)
  const faults = [
    ...REQUIRED.filter((n) => !(n in claims)).map((n) => `(root): ${n} is required`),
    ...Object.entries(TYPES).filter(([n, ok]) => n in claims && !ok(claims[n])).map(([n]) => `${n}: Invalid type. Expected: ${WANTED[n] ?? 'string'}, given: ${kind(claims[n])}`),
  ]
  if (faults.length > 0) throw new HttpError(500, '', `output claims do not conform to the expected schema: \n${faults.map((f) => `- ${f}\n`).join('')}`)
}

export async function accessToken(k: Call, tx: Tx, u: User, sessionId: string, method: string, clientId?: string | null): Promise<{ token: string; expiresAt: number }> {
  const s = await sessionById(tx, sessionId)
  const { aal, amr } = aalAndAmr(s, u)
  const iat = seconds(k.now())
  let exp = iat + k.c.jwt.exp
  const { allowLowAal } = k.c.sessions
  if (allowLowAal && aal < highestAal(u)) exp = Math.min(exp, Math.floor(s.created_at.getTime() / 1000 + allowLowAal))
  let claims: Json = {
    ...(k.c.jwt.issuer ? { iss: k.c.jwt.issuer } : {}), sub: u.id, aud: u.aud ?? '', exp, iat, email: u.email ?? '', phone: u.phone ?? '', app_metadata: u.raw_app_meta_data ?? {},
    user_metadata: u.raw_user_meta_data ?? {}, role: u.role ?? '', aal, ...(amr.length > 0 ? { amr } : {}), session_id: s.id, is_anonymous: u.is_anonymous,
    ...(clientId ? { client_id: clientId } : {}), ...(s.scopes ? { scope: s.scopes } : {}),
  }
  if (k.c.hooks.custom_access_token) {
    const out = await runHook(k, tx, 'custom_access_token', { user_id: u.id, claims, authentication_method: method })
    if (!('claims' in out)) throw new HttpError(500, '', 'output claims field is missing')
    if (out.claims !== null && (typeof out.claims !== 'object' || Array.isArray(out.claims))) throw internal('Error unmarshaling JSON output.')
    claims = (out.claims ?? {}) as Json
    checkClaims(claims)
  }
  return { token: await signToken(k.c.jwt, claims), expiresAt: exp }
}
const answer = (k: Call, u: User, access: { token: string; expiresAt: number }, refresh: string): TokenAnswer => ({
  access_token: access.token, token_type: 'bearer', expires_in: access.expiresAt - seconds(k.now()), expires_at: access.expiresAt, refresh_token: refresh, user: u,
})
const tokenError = (e: unknown): never => {
  throw e instanceof HttpError ? e : internal('error generating jwt token').because(e)
}

/** Starts a session for someone who has just proved who they are. */
export async function startSession(k: Call, tx: Tx, u: User, method: string, grant: Grant = grantOf(k)): Promise<TokenAnswer> {
  u.last_sign_in_at = k.now()
  k.headers.set('sb-auth-user-id', u.id)
  let sessionId: string
  let refresh: string
  if (k.c.security.refreshTokenVersion === 2) {
    const s = newSession(u.id, grant)
    setupCounter(s, k.c.security.encryption)
    await createSession(tx, s)
    await updateOnly(tx, 'users', u, 'last_sign_in_at')
    sessionId = s.id
    refresh = encodeRefreshToken(s.id, 0, sessionKey(s, k.c.security.encryption).key)
    k.headers.set('sb-auth-refresh-token-counter', '0')
  } else {
    const t = await createRefreshToken(tx, u, null, grant)
    sessionId = t.session_id!
    refresh = t.token
    k.headers.set('sb-auth-refresh-token-prefix', refresh.slice(0, 5))
  }
  k.headers.set('sb-auth-session-id', sessionId)
  await addClaim(tx, sessionId, method)
  return answer(k, u, await accessToken(k, tx, u, sessionId, method, grant.oauthClientId).catch(tokenError), refresh)
}

/** The session has proved another factor: it gets the level that brings, and new tokens. */
export async function raiseSession(k: Call, tx: Tx, u: User, method: string, factorId: string | null): Promise<TokenAnswer> {
  const id = k.claims!.session_id ?? ''
  if (!id) throw internal('Cannot read SessionId claim as UUID')
  await addClaim(tx, id, method)
  const s = await sessionById(tx, id, true)
  let refresh: string
  if (s.refresh_token_hmac_key !== null && s.refresh_token_counter !== null) {
    // (two on: the token before last would otherwise pass for one the client failed to save)
    s.refresh_token_counter += 2
    refresh = encodeRefreshToken(s.id, s.refresh_token_counter, sessionKey(s, k.c.security.encryption).key)
    await updateOnly(tx, 'sessions', s, 'refresh_token_counter')
  } else {
    const current = await activeToken(tx, s.id)
    if (!current) throw new NotFound('Refresh Token not found')
    refresh = (await swap(k, tx, u, current)).token
    // (GoTrue hands the new token to whoever still has the old one, and with it the higher level)
    if (k.c.strict) await tx.query('delete from auth.refresh_tokens where session_id = $1 and token <> $2', [s.id, refresh])
  }
  s.aal = aalAndAmr(s, u).aal
  s.factor_id = factorId
  await updateOnly(tx, 'sessions', s, 'aal', 'factor_id')
  return answer(k, u, await accessToken(k, tx, u, s.id, method).catch(tokenError), refresh)
}

async function swap(k: Call, tx: Tx, u: User, old: RefreshToken): Promise<RefreshToken> {
  await k.audit(tx, u, 'token_revoked')
  old.revoked = true
  await tx.query('update auth.refresh_tokens set revoked = true, updated_at = $1 where id = $2', [new Date(), old.id])
  return createRefreshToken(tx, u, old, grantOf(k))
}

const RETRY_FOR = 5000
const alreadyUsed = () => new CommitWith(badRequest('refresh_token_already_used', 'Invalid Refresh Token: Already Used'))
const FAULTS = {
  expired: 'Session Expired', inactive: 'Session Expired (Inactivity)', 'low-aal': 'Session Expired (Low AAL: User Needs MFA Verification)',
}
/** @param clientId the OAuth client asking, for a session one of them holds */
export async function refreshSession(k: Call, raw: string, clientId?: string | null): Promise<TokenAnswer> {
  if (!raw) throw new OAuthError('invalid_request', 'refresh_token required')
  const { encryption } = k.c.security
  const began = Date.now()
  const start = k.now()
  while (Date.now() - began < RETRY_FOR) {
    const found = await maybe(byRefreshToken(k.pool, encryption, raw, false))
    if (!found) throw badRequest('refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found')
    const { user, presented, session } = found
    k.headers.set('sb-auth-user-id', user.id)
    if (isBanned(user)) throw badRequest('user_banned', 'Invalid Refresh Token: User Banned')
    if (!session) {
      if (presented.kind === 'stored') await k.pool.query('delete from auth.refresh_tokens where id = $1', [presented.token.id])
      throw badRequest('session_not_found', 'Invalid Refresh Token: No Valid Session Found')
    }
    k.headers.set('sb-auth-session-id', session.id)
    const tokenTime = presented.kind === 'stored' ? presented.token.updated_at : undefined
    const fault = sessionFault(session, k.c.sessions, start, tokenTime, highestAal(user))
    if (fault) throw badRequest('session_expired', `Invalid Refresh Token: ${FAULTS[fault]}`)
    // someone else holds the session or the token: not found then, and tried again
    let busy = false
    const done = await k
      .transaction(async (tx) => {
        const held = await maybe(byRefreshToken(tx, encryption, raw, true))
        if (!held?.session) {
          busy = true
          throw new NotFound('Session not found')
        }
        return refreshHeld(k, tx, { ...held, session: held.session }, start, tokenTime, clientId ?? null)
      })
      .catch((e: unknown) => {
        if (busy && e instanceof NotFound) return null
        throw e
      })
    if (done) return done
    await Bun.sleep(10 + Math.random() * 20)
  }
  throw conflict('Too many concurrent token refresh requests on the same session or refresh token')
}

type Held = Awaited<ReturnType<typeof byRefreshToken>> & { session: Session }
async function refreshHeld(k: Call, tx: Tx, held: Held, start: Date, tokenTime: Date | undefined, clientId: string | null): Promise<TokenAnswer> {
  const { user, session, presented } = held
  const owner = session.oauth_client_id && session.oauth_client_id !== NIL ? session.oauth_client_id : null
  if (owner && !clientId) throw new OAuthError('invalid_client', 'Client authentication required for OAuth session')
  if (owner && owner !== clientId) throw new OAuthError('invalid_client', "Client does not match the session's OAuth client")
  if (!owner && clientId) throw new OAuthError('invalid_client', 'Client authentication not allowed for non-OAuth session')
  if (k.c.sessions.singlePerUser) await refuseOlder(k, tx, user, session, start, tokenTime)
  const refresh = presented.kind === 'stored' ? await nextStored(k, tx, user, session, presented.token) : await nextCounted(k, tx, user, session, presented.token.counter, start)
  const access = await accessToken(k, tx, user, session.id, 'token_refresh', owner).catch(tokenError)
  Object.assign(session, { refreshed_at: k.now(), user_agent: k.userAgent || null, ip: k.ip || null })
  await updateOnly(tx, 'sessions', session, 'refreshed_at', 'user_agent', 'ip')
  return answer(k, user, access, refresh)
}
async function refuseOlder(k: Call, tx: Tx, u: User, session: Session, start: Date, tokenTime: Date | undefined): Promise<void> {
  const { tags } = k.c.sessions
  await tx.query('select id from auth.sessions where user_id = $1 for update skip locked', [u.id])
  for (const s of await select<Session>(tx, 'sessions', 'where user_id = $1', [u.id])) {
    if (s.id === session.id || sessionFault(s, k.c.sessions, start, undefined, highestAal(u)) || sessionTag(s, tags) !== sessionTag(session, tags)) continue
    if (lastRefreshedAt(s) > lastRefreshedAt(session, tokenTime)) throw badRequest('session_expired', 'Invalid Refresh Token: Session Expired (Revoked by Newer Login)')
  }
}
async function nextStored(k: Call, tx: Tx, u: User, session: Session, token: RefreshToken): Promise<string> {
  const { security } = k.c
  let issued = ''
  if (token.revoked) {
    const active = await activeToken(tx, session.id)
    // the client may never have seen the answer: it gets the same one again
    if (active && active.parent === token.token) issued = active.token
    // (revoking a family restarts the interval of all its tokens, so GoTrue takes them again for a while after a theft)
    else if ((k.c.strict && !active && session.refresh_token_counter === null) || k.now().getTime() >= token.updated_at.getTime() + security.refreshTokenReuse * 1000) {
      if (security.refreshTokenRotation) await revokeFamily(tx, token)
      throw alreadyUsed()
    }
  }
  await k.audit(tx, u, 'token_refreshed')
  if (!issued) {
    const next = await swap(k, tx, u, token)
    issued = next.token
    if (security.refreshTokenVersion === 2 && inUpgrade(session.id, security.refreshTokenUpgradePercentage)) {
      if (session.refresh_token_hmac_key === null || session.refresh_token_counter === null) setupCounter(session, security.encryption)
      else session.refresh_token_counter++
      issued = encodeRefreshToken(session.id, session.refresh_token_counter!, sessionKey(session, security.encryption).key)
      await updateOnly(tx, 'sessions', session, 'refresh_token_hmac_key', 'refresh_token_counter')
      await tx.query('update auth.refresh_tokens set revoked = true, updated_at = now() where id = $1', [next.id])
      k.headers.set('sb-auth-refresh-token-counter', String(session.refresh_token_counter))
    }
    k.headers.set('sb-auth-refresh-token-reuse', 'false')
  }
  k.headers.set('sb-auth-refresh-token-prefix', issued.slice(0, 5))
  return issued
}
/** A session is always on the same side of the percentage. */
const inUpgrade = (sessionId: string, percentage: number): boolean => percentage > 0 && Number(Bun.hash.crc32(Buffer.from(sessionId.replaceAll('-', ''), 'hex'))) % 100 < percentage

async function nextCounted(k: Call, tx: Tx, u: User, session: Session, counter: number, start: Date): Promise<string> {
  const { security } = k.c
  const { key } = sessionKey(session, security.encryption)
  const behind = session.refresh_token_counter! - counter
  if (behind < 0) throw badRequest('validation_failed', 'Invalid Refresh Token: Not Issued By This Server')
  if (behind === 0) {
    session.refresh_token_counter!++
    k.headers.set('sb-auth-refresh-token-reuse', 'false')
  } else {
    const causes = [
      Math.abs(start.getTime() - lastRefreshedAt(session).getTime()) < security.refreshTokenReuse * 1000 && 'concurrent-refresh',
      behind === 1 && 'fail-to-save',
      security.refreshTokenAllowReuse && 'always-allow',
    ].filter(Boolean)
    if (causes.length === 0) {
      if (security.refreshTokenRotation) {
        await logoutSession(tx, session.id)
        k.headers.set('sb-auth-refresh-token-rotated', 'true')
      }
      throw alreadyUsed()
    }
    k.headers.set('sb-auth-refresh-token-reuse-cause', causes.join(','))
  }
  await updateOnly(tx, 'sessions', session, 'refresh_token_counter')
  k.headers.set('sb-auth-refresh-token-counter', String(session.refresh_token_counter))
  await k.audit(tx, u, 'token_refreshed')
  return encodeRefreshToken(session.id, session.refresh_token_counter!, key)
}
