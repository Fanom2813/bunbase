/** Signing in with another service: sending the browser there, taking it back, and deciding whose account it is. */
import { sha256Hex } from '../../crypto.js'
import { claimFlowState, createFlowState, flowState, UUID, validatePkce, type Call, type FlowState } from './api.js'
import { generateVerifier } from './crypto.js'
import { customProvider, customProviderRow, discoveryUrl } from './custom-providers.js'
import { badRequest, CommitWith, DUPLICATE_EMAIL, forbidden, HttpError, internal, json, notFound, OAuthError, unprocessable } from './errors.js'
import { afterUserCreated, beforeUserCreated } from './hooks.js'
import { goQuery, tokenJson, withParams, type TokenAnswer } from './json.js'
import { notify, sendCode } from './mail.js'
import {
  confirmUser, duplicateEmail, emailFromIdentities, identityOf, insert, isBanned, linkingDomain, maybe, newUser, removeUnconfirmedIdentities, select, updateAppMeta, updateOnly, updateProviders,
  updateUserMeta, userById, userByOneTimeToken, users, uuid, type Identity, type Json, type Tx, type User,
} from './models.js'
import { claimedIssuer, isAppleIssuer, isAzureIssuer, ISSUERS, verifyIdToken, type Email, type Profile } from './oidc.js'
import { checkSettings, isProvider, provider, RESERVED, Twitter, type Provider } from './providers.js'
import { accountData, orFail, saveNewUser } from './signup.js'
import { startSession } from './tokens.js'
import { redirect, signedInURL } from './verify.js'

// ── going there ──

async function find(k: Call, asked: string, scopes = ''): Promise<{ provider: Provider; emailOptional: boolean } | { twitter: Twitter; emailOptional: boolean }> {
  const name = asked.toLowerCase()
  if (name.startsWith('custom:')) return customProvider(k, name, scopes)
  if (!isProvider(name) && !k.c.external.providers[name]?.own) throw new Error(`Provider ${name} could not be found`)
  const config = k.c.external.providers[name]
  if (name === 'twitter') {
    checkSettings(config)
    return { twitter: new Twitter(config), emailOptional: config.emailOptional }
  }
  return { provider: await provider(name, config, scopes, k.shared.issuers), emailOptional: config?.emailOptional ?? false }
}

async function whereTo(k: Call, linkTo: User | null): Promise<string> {
  const q = k.url.searchParams
  const name = q.get('provider') ?? ''
  const found = await find(k, name, q.get('scopes') ?? '').catch((e: unknown) => {
    throw badRequest('validation_failed', `Unsupported provider: ${(e as Error).message}`).because(e)
  })
  const invite = q.get('invite_token') ?? ''
  if (invite && !(await maybe(userByOneTimeToken(k.pool, invite, 'confirmation_token')).catch(orFail('Database error finding user')))) throw notFound('user_not_found', 'User identified by token not found')
  const referrer = await k.referrer()
  const pkce = { code_challenge: q.get('code_challenge') ?? '', code_challenge_method: q.get('code_challenge_method') ?? '' }
  validatePkce(pkce.code_challenge_method, pkce.code_challenge)
  const params: Record<string, string> = {}
  for (const key of new Set(q.keys())) {
    if (key === 'scopes' || key === 'provider' || (key.toLowerCase() !== 'nonce' && RESERVED.includes(key.toLowerCase()))) continue
    params[key === 'workos_provider' ? 'provider' : key] = q.get(key)!
  }
  let stateId: string | null = null
  if ('provider' in found && found.provider.pkce) {
    const { verifier, challenge } = generateVerifier()
    stateId = uuid()
    await insert(k.pool, 'oauth_client_states', { id: stateId, provider_type: name, code_verifier: verifier, created_at: new Date() })
    Object.assign(params, { code_challenge_method: 'S256', code_challenge: challenge })
  }
  if (pkce.code_challenge && !['s256', 'plain'].includes(pkce.code_challenge_method.toLowerCase())) throw badRequest('validation_failed', 'Invalid code_challenge_method')
  const flow = await createFlowState(k.pool, name, 'oauth', pkce, null, {
    invite_token: invite || null, referrer: referrer || null, oauth_client_state_id: stateId, linking_target_id: linkTo?.id ?? null, email_optional: found.emailOptional,
  }).catch(orFail('Error creating flow state'))
  if ('twitter' in found) return found.twitter.authUrl(flow.id).catch(orFail('Unable to reach the external provider'))
  return found.provider.authUrl(flow.id, params)
}
export const authorize = async (k: Call): Promise<Response> => redirect(k, await whereTo(k, null), 302)
export async function linkIdentity(k: Call): Promise<Response> {
  const url = await whereTo(k, k.user!)
  return k.url.searchParams.get('skip_http_redirect') === 'true' ? json(200, { url }, k.headers) : redirect(k, url, 302)
}

// ── coming back ──
const ERRORS: Record<number, string> = { 400: 'invalid_request', 401: 'unauthorized_client', 403: 'access_denied', 500: 'server_error', 503: 'temporarily_unavailable' }
const DENIED = ['signup_disabled', 'user_banned', 'provider_email_needs_verification']
export function errorParams(e: unknown): Record<string, string> {
  if (e instanceof OAuthError) return { error: e.error, error_description: e.description }
  if (e instanceof HttpError)
    return { error: DENIED.includes(e.code) || (e.code === 'email_exists' && e.status === 422) ? 'access_denied' : (ERRORS[e.status] ?? 'server_error'), error_description: e.message, error_code: e.code }
  return { error: 'server_error', error_description: (e as Error).message }
}
const logFault = (e: unknown): void => {
  if (e instanceof OAuthError || (e instanceof HttpError && e.status < 500)) return
  console.error('[bunbase] auth: external sign-in failed:', e instanceof HttpError ? `${e.message}:` : e, ...(e instanceof HttpError ? [e.internal] : []))
}

interface Flow { state: FlowState; target: User | null }
async function loadFlow(k: Call): Promise<Flow> {
  const id = k.req.method === 'POST' ? await k.form('state') : (k.url.searchParams.get('state') ?? '')
  if (!id) throw badRequest('bad_oauth_callback', 'OAuth state parameter missing')
  if (!UUID.test(id)) throw badRequest('bad_oauth_state', 'OAuth state parameter is invalid')
  const state = await flowState(k.pool, 'id = $1', [id]).catch(orFail('Error loading flow state'))
  if (!state) throw badRequest('bad_oauth_state', 'OAuth state not found or expired')
  if (Date.now() >= state.created_at.getTime() + k.c.external.flowStateExpiry * 1000) throw badRequest('bad_oauth_state', 'OAuth state has expired')
  if (state.code_challenge && state.user_id) throw badRequest('flow_state_already_used', 'State has already been used')
  if (!state.linking_target_id) return { state, target: null }
  const target = await maybe(userById(k.pool, state.linking_target_id)).catch(orFail('Database error loading user'))
  if (!target) throw unprocessable('user_not_found', 'Linking target user not found')
  return { state, target }
}

export async function callback(k: Call): Promise<Response> {
  let flow: Flow
  try {
    flow = await loadFlow(k)
  } catch (e) {
    logFault(e)
    return redirect(k, withParams(k.c.siteUrl, errorParams(e), null))
  }
  const back = k.c.external.redirectUrl || flow.state.referrer || k.c.siteUrl
  try {
    return redirect(k, await finish(k, flow, back), 302)
  } catch (e) {
    logFault(e)
    const about = errorParams(e)
    const fragment = goQuery([...Object.entries(about).filter(([, v]) => v), ['sb', '']])
    // (Go escapes the fragment once more, and clients see what Go sends)
    return redirect(k, `${withParams(back, about, null).split('#')[0]}#${fragment.replaceAll('%', '%25')}`, 302)
  }
}

interface Visit { profile: Profile; token: string; refreshToken: string }
async function visit(k: Call, name: string, state: FlowState): Promise<Visit> {
  const get = async (p: string): Promise<string> => (k.req.method === 'POST' ? k.form(p) : (k.url.searchParams.get(p) ?? ''))
  if (name.toLowerCase() !== 'twitter') {
    const error = await get('error')
    if (error) throw new OAuthError(error, await get('error_description'))
    if (!(await get('code'))) throw badRequest('bad_oauth_callback', 'OAuth callback with missing authorization code missing')
  }
  const found = await find(k, name).catch((e: unknown) => {
    throw badRequest('oauth_provider_not_supported', `Unsupported provider: ${(e as Error).message}`).because(e)
  })
  if ('twitter' in found) {
    const t = await found.twitter.accessToken(k.url.searchParams.get('oauth_token') ?? '', k.url.searchParams.get('oauth_verifier') ?? '').catch(orFail('Unable to retrieve access token'))
    return { profile: await found.twitter.profile(t).catch(orFail('Error getting user email from external provider')), token: t.token, refreshToken: '' }
  }
  const p = found.provider
  const code = await get('code')
  const params: Record<string, string> = {}
  if (state.oauth_client_state_id) {
    const { rows } = await k.pool
      .query<{ provider_type: string; code_verifier: string; created_at: Date | string }>('delete from auth.oauth_client_states where id = $1 returning provider_type, code_verifier, created_at', [state.oauth_client_state_id])
      .catch(orFail('Failed to find OAuth state'))
    const [s] = rows
    if (!s) throw unprocessable('oauth_client_state_not_found', 'OAuth state not found')
    if (s.provider_type !== name) throw badRequest('oauth_invalid_state', 'OAuth provider mismatch')
    if (Date.now() >= new Date(s.created_at).getTime() + k.c.external.flowStateExpiry * 1000) throw unprocessable('oauth_client_state_expired', 'OAuth state expired')
    params.code_verifier = s.code_verifier
  } else if (p.pkce) throw badRequest('oauth_invalid_state', 'OAuth PKCE code verifier missing')
  const token = await p.exchange(code, params).catch(orFail(`Unable to exchange external code: ${code.slice(0, 4)}`))
  const profile = await p.profile(token).catch(orFail('Error getting user profile from external provider'))
  // Apple tells the name only here, only once, and not signed
  const said = name.toLowerCase() === 'apple' ? await get('user') : ''
  if (said) {
    const { name: n } = JSON.parse(said) as { name?: { firstName?: string; lastName?: string } }
    const full = `${n?.firstName ?? ''} ${n?.lastName ?? ''}`.trim()
    if (full) Object.assign(profile.claims, { name: full, full_name: full })
  }
  return { profile, token: token.accessToken, refreshToken: token.refreshToken }
}

/** The address the identity is known by: the primary one, else the last. */
export function settleEmail({ emails, claims }: Profile): void {
  claims.email_verified = false
  const e = emails.find((x) => x.primary) ?? emails.at(-1)
  if (!e) return
  if (e.email) claims.email = e.email
  claims.email_verified = e.verified
}

async function finish(k: Call, { state, target }: Flow, back: string): Promise<string> {
  const name = state.provider_type
  const { profile, token, refreshToken } = await visit(k, name, state)
  if (profile.emails.length === 0 && !state.email_optional) throw internal('Error getting user email from external provider')
  settleEmail(profile)
  if (!target && !state.invite_token) await askBeforeCreating(k, profile, name, state.email_optional)
  let created = false
  let u!: User
  let t: TokenAnswer | undefined
  let code: string | null = null
  await k.transaction(async (tx) => {
    if (target) u = await linkTo(k, tx, target, profile, name)
    else if (state.invite_token) u = await acceptInvite(k, tx, profile, state.invite_token, name)
    else ({ u, created } = await accountFor(k, tx, profile, name, state.email_optional))
    try {
      if (state.code_challenge) {
        code = await claimFlowState(tx, state, u, { provider_access_token: token, provider_refresh_token: refreshToken, auth_code_issued_at: new Date() })
      } else {
        t = await startSession(k, tx, u, 'oauth')
        await tx.query('delete from auth.flow_state where id = $1', [state.id])
      }
    } catch (e) {
      throw new OAuthError('server_error', e instanceof HttpError ? `${e.status}: ${e.message}` : (e as Error).message)
    }
  })
  return signedInURL(k, u, created, code, t, back, [['provider_token', token], ...(refreshToken ? [['provider_refresh_token', refreshToken] as [string, string]] : [])])
}

// ── whose account it is ──
interface Decision { what: 'link' | 'create' | 'exists' | 'several'; user?: User; identity?: Identity; domain: string; email: Email; taken?: boolean }
async function decide(k: Call, tx: Tx, { emails, claims }: Profile, name: string): Promise<Decision> {
  const { linkingDomains } = k.c.experimental
  const verified = emails.filter((e) => e.verified || k.c.mailer.autoconfirm).map((e) => e.email.toLowerCase())
  const main = emails.findLast((e) => e.primary)
  const email = main ? { ...main, email: main.email.toLowerCase() } : { email: '', verified: false, primary: false }
  const domain = linkingDomain(name, linkingDomains)
  const identity = await maybe(identityOf(tx, String(claims.sub ?? ''), name))
  if (identity) {
    const user = await userById(tx, identity.user_id)
    return { what: 'exists', user, identity, domain, email: { ...email, email: user.email ?? '' } }
  }
  if (verified.length === 0) {
    const taken = !!(await duplicateEmail(tx, email.email, k.aud, null, linkingDomains))
    return { what: 'create', domain, email: taken ? { ...email, email: '' } : email, taken }
  }
  const list = verified.map((_, i) => `$${i + 1}`).join(', ')
  const linked = (await select<Identity>(tx, 'identities', `where email in (${list})`, verified)).filter((i) => linkingDomain(i.provider, linkingDomains) === domain)
  if (linked.length > 0) {
    if (linked.some((i) => i.user_id !== linked[0].user_id)) return { what: 'several', domain, email }
    return { what: 'link', user: await userById(tx, linked[0].user_id), domain, email }
  }
  const similar = domain === 'default' ? await users(tx, `u.email in (${list}) and u.is_sso_user = false`, verified) : []
  return similar.length > 1 ? { what: 'several', domain, email } : similar.length === 1 ? { what: 'link', user: similar[0], domain, email } : { what: 'create', domain, email }
}
const addressInUse = (k: Call, d: Decision, emailOptional: boolean): boolean =>
  k.c.experimental.rejectUnverifiedEmailInUse && d.what === 'create' && !!d.taken && d.domain === 'default' && !emailOptional && !k.c.mailer.allowUnverifiedEmailSignIns
function accountOf(k: Call, d: Decision, name: string, claims: Json): User {
  const u = newUser({ email: d.email.email, aud: k.aud, data: { ...claims } })
  u.is_sso_user = d.domain !== 'default'
  u.raw_app_meta_data = accountData(name)
  return u
}
/** The hook that may refuse new accounts hears of this one, if it is going to be one. */
export async function askBeforeCreating(k: Call, profile: Profile, name: string, emailOptional: boolean): Promise<void> {
  if (!k.c.hooks.before_user_created) return
  const d = await k.transaction((tx) => decide(k, tx, profile, name))
  if (d.what === 'create' && !addressInUse(k, d, emailOptional)) await beforeUserCreated(k, accountOf(k, d, name, profile.claims))
}

/** @param emailOptional an account without an address, or with one nobody confirmed, will do */
export async function accountFor(k: Call, tx: Tx, profile: Profile, name: string, emailOptional: boolean): Promise<{ u: User; created: boolean }> {
  const { c } = k
  const data = profile.claims
  const d = await decide(k, tx, profile, name)
  let u: User
  let identity: Identity
  if (d.what === 'several') throw internal(`Multiple accounts with the same email address in the same linking domain detected: ${d.domain}`)
  else if (d.what === 'create') {
    if (addressInUse(k, d, emailOptional)) throw unprocessable('email_exists', `Unverified email with ${name} already belongs to an existing account. Sign in to that account to link ${name}`)
    if (c.disableSignup) throw unprocessable('signup_disabled', 'Signups not allowed for this instance')
    u = accountOf(k, d, name, data)
    await saveNewUser(k, tx, u)
    identity = await k.createIdentity(tx, u, name, { ...data })
    u.identities.push(identity)
  } else {
    u = d.user!
    if (d.what === 'link') identity = await k.createIdentity(tx, u, name, { ...data })
    else {
      identity = d.identity!
      identity.identity_data = { ...data, ...(typeof data.email === 'string' ? { email: data.email.toLowerCase() } : {}) }
      await updateOnly(tx, 'identities', identity, 'identity_data', 'last_sign_in_at')
    }
    await updateUserMeta(tx, u, { ...data })
    await updateProviders(tx, u)
    if (d.what === 'link') await k.audit(tx, u, 'identity_linked', { identity_id: identity.id, provider: identity.provider, provider_id: identity.provider_id }, k.ip)
  }
  if (isBanned(u)) throw forbidden('user_banned', 'User is banned')
  if (name === 'web3' || (emailOptional && !d.email.email) || u.email_confirmed_at) {
    await k.audit(tx, u, 'login', { provider: name })
    return { u, created: d.what === 'create' }
  }
  // whoever signed up with this address before didn't prove it is theirs
  await removeUnconfirmedIdentities(tx, u, identity).catch(orFail('Error updating user'))
  if (d.email.verified || c.mailer.autoconfirm) {
    await k.audit(tx, u, 'user_signedup', { provider: name })
    await confirmUser(tx, u).catch(orFail('Error updating user'))
  } else {
    if (d.email.email) await sendCode(k, tx, u, 'signup')
    if (!c.mailer.allowUnverifiedEmailSignIns)
      throw new CommitWith(
        unprocessable('provider_email_needs_verification', d.email.email ? `Unverified email with ${name}. A confirmation email has been sent to your ${name} email` : `Unverified email with ${name}. Verify the email with ${name} in order to sign in`)
      )
  }
  return { u, created: d.what === 'create' }
}

async function acceptInvite(k: Call, tx: Tx, profile: Profile, token: string, name: string): Promise<User> {
  const u = await maybe(userByOneTimeToken(tx, token, 'confirmation_token')).catch(orFail('Database error finding user'))
  if (!u) throw notFound('invite_not_found', 'Invite not found')
  if (!profile.emails.some((e) => e.email === (u.email ?? ''))) throw badRequest('validation_failed', 'Invited email does not match emails from external provider')
  const identity = await k.createIdentity(tx, u, name, { ...profile.claims })
  await updateAppMeta(tx, u, { provider: name })
  await updateProviders(tx, u)
  await updateUserMeta(tx, u, { ...profile.claims }).catch(orFail('Database error updating user'))
  await k.audit(tx, u, 'invite_accepted', { provider: name })
  await removeUnconfirmedIdentities(tx, u, identity).catch(orFail('Error updating user'))
  await confirmUser(tx, u)
  return u
}

export async function linkTo(k: Call, tx: Tx, u: User, profile: Profile, name: string): Promise<User> {
  const existing = await maybe(identityOf(tx, String(profile.claims.sub ?? ''), name)).catch(orFail('Database error finding identity for linking'))
  if (existing) throw unprocessable('identity_already_exists', existing.user_id === u.id ? 'Identity is already linked' : 'Identity is already linked to another user')
  const identity = await k.createIdentity(tx, u, name, { ...profile.claims })
  await k.audit(tx, u, 'identity_linked', { identity_id: identity.id, provider: identity.provider, provider_id: identity.provider_id }, k.ip).catch(orFail('Error recording audit log entry'))
  if (!u.email) {
    if (!(await emailFromIdentities(tx, u, k.c.mailer.autoconfirm))) throw badRequest('email_exists', DUPLICATE_EMAIL)
    if (!profile.claims.email_verified) {
      await sendCode(k, tx, u, 'signup')
      throw new CommitWith(unprocessable('email_not_confirmed', `Unverified email with ${name}. A confirmation email has been sent to your ${name} email`))
    }
    await confirmUser(tx, u)
    if (u.is_anonymous) {
      u.is_anonymous = false
      await updateOnly(tx, 'users', u, 'is_anonymous')
    }
  }
  await updateProviders(tx, u)
  await notify(k, tx, u, 'identity_linked_notification', { provider: name })
  return u
}

// ── with a token the app already has ──
interface Trusted { from: string; name: string; clientIds: string[]; skipNonce: boolean; emailOptional: boolean; discovery?: string; fetch?: typeof fetch }
async function whoIssued(k: Call, p: { id_token: string; provider: string; client_id: string; issuer: string }): Promise<Trusted> {
  const { external } = k.c
  const invalid = (message: string) => badRequest('validation_failed', message)
  const known = (name: string, from: string, more: string[] = [], skipNonce = false): Trusted => {
    const c = Object.hasOwn(external.providers, name) ? external.providers[name] : undefined
    if (!c) throw badRequest('provider_disabled', `Provider (issuer ${JSON.stringify(from)}) is not enabled`)
    return { from, name, clientIds: [...c.clientIds, ...more].filter(Boolean), skipNonce: skipNonce || c.skipNonceCheck, emailOptional: c.emailOptional }
  }
  const detect = (label: string, ok: (iss: string) => boolean): string => {
    let from: string
    try {
      from = claimedIssuer(p.id_token, label.toLowerCase())
    } catch (e) {
      throw invalid(`Unable to detect issuer in ID token for ${label} provider`).because(e)
    }
    if (!ok(from)) throw invalid(`Detected ID token issuer is not an ${label} ID token issuer`)
    if (p.issuer && p.issuer !== from) throw invalid('Provided issuer does not match ID token issuer')
    return from
  }
  if (p.provider === 'apple' || isAppleIssuer(p.issuer)) return known('apple', detect('Apple', isAppleIssuer), [external.iosBundleId])
  if (p.provider === 'google' || p.issuer === ISSUERS.google) return known('google', ISSUERS.google)
  if (p.provider === 'azure' || isAzureIssuer(p.issuer)) return known('azure', detect('Azure', (iss) => /^https:\/\/(login\.microsoftonline\.com|sts\.windows\.net)\//.test(iss)))
  // (Facebook's limited login hands the nonce over as it was given)
  if (p.provider === 'facebook' || p.issuer === ISSUERS.facebook) return known('facebook', ISSUERS.facebook, [], true)
  const keycloak = external.providers.keycloak?.url
  if (p.provider === 'keycloak' || (keycloak && p.issuer === keycloak)) return known('keycloak', keycloak ?? '')
  if (p.provider === 'kakao' || p.issuer === ISSUERS.kakao) return known('kakao', ISSUERS.kakao)
  if (p.provider === 'vercel_marketplace' || p.issuer === ISSUERS.vercel) return known('vercel_marketplace', ISSUERS.vercel)
  if (p.provider === 'snapchat' || p.issuer === ISSUERS.snapchat) return known('snapchat', ISSUERS.snapchat)
  if (p.provider.startsWith('custom:')) {
    if (!k.c.customOAuth.enabled) throw invalid('Custom OAuth providers are disabled')
    const quoted = JSON.stringify(p.provider)
    const c = await customProviderRow(k.pool, p.provider).catch(orFail('Error finding custom provider'))
    if (!c) throw invalid(`Custom provider ${quoted} not found`)
    if (!c.enabled) throw badRequest('provider_disabled', `Custom provider ${quoted} is disabled`)
    if (c.provider_type !== 'oidc') throw invalid(`Provider ${quoted} is not an OIDC provider`)
    if (!c.issuer) throw invalid(`OIDC provider ${quoted} missing issuer`)
    return { from: c.issuer, name: p.provider, clientIds: [c.client_id, ...c.acceptable_client_ids], skipNonce: c.skip_nonce_check, emailOptional: c.email_optional, discovery: discoveryUrl(c), fetch: k.c.customOAuth.fetch }
  }
  if (!p.issuer || !external.idTokenIssuers.includes(p.issuer)) throw invalid(`Custom OIDC provider ${JSON.stringify(p.provider)} not allowed`)
  const audiences = external.idTokenAudiences[p.issuer]
  // (GoTrue takes the caller's word for it when none are set)
  if ((audiences || k.c.strict) && !(p.client_id && audiences?.includes(p.client_id))) throw invalid(`Unacceptable client_id for issuer ${JSON.stringify(p.issuer)}`)
  return { from: p.issuer, name: p.issuer, clientIds: [p.client_id].filter(Boolean), skipNonce: false, emailOptional: false }
}

export async function idTokenGrant(k: Call): Promise<Response> {
  const p = await k.body({ id_token: 'string', access_token: 'string', nonce: 'string', provider: 'string', client_id: 'string', issuer: 'string', link_identity: 'boolean' })
  const invalid = (message: string) => new OAuthError('invalid request', message)
  if (!p.id_token) throw invalid('id_token required')
  if (!p.provider && (!p.client_id || !p.issuer)) throw invalid('provider or client_id and issuer required')
  if (p.link_identity) {
    if (!k.req.headers.get('authorization')) throw invalid('Linking requires a valid user access token in Authorization')
    await k.authenticate()
  }
  const trusted = await whoIssued(k, p)
  const issuer = await k.shared.issuers.get(trusted.from, { from: trusted.discovery, anyIssuer: trusted.name === 'apple', fetch: trusted.fetch })
  const { token, profile } = await verifyIdToken(issuer, p.id_token, { clientId: null, anyIssuer: trusted.name === 'apple', accessToken: p.access_token || undefined }).catch((e: unknown) => {
    console.warn('[bunbase] auth: ID token refused:', (e as Error).message)
    throw invalid('Bad ID token')
  })
  settleEmail(profile)
  if (!token.subject) throw invalid('Missing sub claim in id_token')
  if (!trusted.clientIds.some((id) => token.audience.includes(id))) throw invalid(`Unacceptable audience in id_token: [${token.audience.join(' ')}]`)
  if (!trusted.skipNonce) {
    if (!token.nonce !== !p.nonce) throw invalid('Passed nonce and nonce in id_token should either both exist or not.')
    if (p.nonce && sha256Hex(p.nonce) !== token.nonce) throw new OAuthError('invalid nonce', 'Nonces mismatch')
  }
  if (!p.link_identity) await askBeforeCreating(k, profile, trusted.name, trusted.emailOptional)
  let created = false
  const t = await k.transaction(async (tx) => {
    let u: User
    if (p.link_identity) u = await linkTo(k, tx, k.user!, profile, trusted.name)
    else ({ u, created } = await accountFor(k, tx, profile, trusted.name, trusted.emailOptional))
    return startSession(k, tx, u, 'oauth')
  }).catch((e: unknown) => {
    if (e instanceof HttpError) throw e
    console.error('[bunbase] auth: ID token sign-in failed:', e)
    throw new OAuthError('server_error', 'Internal Server Error')
  })
  if (created) await afterUserCreated(k, t.user)
  return json(200, tokenJson(t), k.headers)
}
