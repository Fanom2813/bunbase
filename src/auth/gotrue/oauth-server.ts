/** OAuth 2.1 for other apps: they are registered as clients, and people let them act in their name. */
import { randomBytes, safeEqualBytes, sha256, toBase64Url } from '../../crypto.js'
import { pkceFault, UUID, type Call } from './api.js'
import { secureAlphanumeric } from './crypto.js'
import { badRequest, CommitWith, forbidden, HttpError, internal, json, notFound, OAuthError } from './errors.js'
import { goTime, withParams, type TokenAnswer } from './json.js'
import { signingKey, signToken } from '../../jwt.js'
import { algOf } from '../signing.js'
import { insert, isBanned, maybe, select, updateOnly, userById, uuid, type Json, type Tx, type User } from './models.js'
import { orFail } from './signup.js'
import { grantOf, refreshSession, startSession } from './tokens.js'
import { redirect } from './verify.js'

const invalid = (message: string) => badRequest('validation_failed', message)
const SCOPES = ['openid', 'profile', 'email', 'phone', 'offline_access']
const scopesOf = (s: string | null | undefined): string[] => (s ?? '').split(' ').map((v) => v.trim()).filter(Boolean)

// ── what the server can do ──
export async function describeServer(k: Call): Promise<Response> {
  const { jwt, oauthServer } = k.c
  const issuer = jwt.issuer.replace(/\/+$/, '')
  k.headers.set('Cache-Control', 'public, max-age=600')
  return json(
    200,
    {
      issuer: jwt.issuer, authorization_endpoint: `${issuer}/oauth/authorize`, token_endpoint: `${issuer}/oauth/token`, jwks_uri: `${issuer}/.well-known/jwks.json`, userinfo_endpoint: `${issuer}/oauth/userinfo`,
      ...(oauthServer.enabled && oauthServer.dynamicRegistration ? { registration_endpoint: `${issuer}/oauth/clients/register` } : {}), scopes_supported: SCOPES, response_types_supported: ['code'],
      response_modes_supported: ['query'], grant_types_supported: ['authorization_code', 'refresh_token'], subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256', 'HS256', 'ES256', 'ES384', 'ES512'], token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
      claims_supported: ['sub', 'aud', 'iss', 'exp', 'iat', 'auth_time', 'nonce', 'email', 'email_verified', 'phone_number', 'phone_number_verified', 'name', 'picture', 'preferred_username', 'updated_at'],
      code_challenge_methods_supported: ['S256', 'plain'],
    },
    k.headers
  )
}

// ── clients ──
interface Client {
  id: string
  client_secret_hash: string | null
  registration_type: 'dynamic' | 'manual'
  client_type: 'public' | 'confidential'
  token_endpoint_auth_method: string
  redirect_uris: string
  grant_types: string
  client_name: string | null
  client_uri: string | null
  logo_uri: string | null
  created_at: Date
  updated_at: Date
  deleted_at: Date | null
}
const METHODS = { public: ['none'], confidential: ['client_secret_basic', 'client_secret_post'] }
const ALL_METHODS = [...METHODS.public, ...METHODS.confidential]
const list = (s: string): string[] => (s ? s.split(',') : [])
const given = (o: Json): Json => Object.fromEntries(Object.entries(o).filter(([, v]) => v && !(Array.isArray(v) && v.length === 0)))
const clientJson = (c: Client, secret = ''): Json => ({
  client_id: c.id, ...given({ client_secret: secret }), client_type: c.client_type,
  ...given({
    redirect_uris: list(c.redirect_uris), token_endpoint_auth_method: c.token_endpoint_auth_method, grant_types: list(c.grant_types), response_types: ['code'], client_name: c.client_name, client_uri: c.client_uri,
    logo_uri: c.logo_uri, registration_type: c.registration_type,
  }),
  created_at: goTime(c.created_at), updated_at: goTime(c.updated_at),
})
const clientById = async (tx: Tx, id: string): Promise<Client | undefined> => (await select<Client>(tx, 'oauth_clients', 'where id = $1 and deleted_at is null limit 1', [id]))[0]
const hashOf = (secret: string): Uint8Array => sha256(secret)
function newSecret(): { secret: string; hash: string } {
  const secret = toBase64Url(randomBytes(32))
  return { secret, hash: toBase64Url(hashOf(secret)) }
}

const DANGEROUS = ['javascript', 'data', 'file', 'vbscript', 'about', 'blob']
function redirectFault(uri: string): string | null {
  if (!uri) return 'redirect URI cannot be empty'
  if (/[\x00-\x1f\x7f]/.test(uri)) return 'invalid URL format'
  const [, scheme = '', host = '', fragment = ''] = /^(?:([a-zA-Z][a-zA-Z0-9+.-]*):)?(?:\/\/([^/?#]*))?[^#]*(?:#([^]*))?$/.exec(uri) ?? []
  if (!scheme || !host) return 'must have scheme and host'
  const s = scheme.toLowerCase()
  if (DANGEROUS.includes(s)) return `scheme '${s}' is not allowed for security reasons`
  if (s === 'http' && !['localhost', '127.0.0.1', '[::1]'].includes(host.replace(/^.*@/, '').replace(/:\d*$/, ''))) return 'HTTP scheme only allowed for localhost'
  if (fragment) return 'fragment not allowed in redirect URI'
  return null
}
const isAddress = (s: string): boolean => s.startsWith('/') || (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s) && URL.canParse(s))
interface ClientFields { redirect_uris?: string[] | null; grant_types?: string[] | null; client_name?: string | null; client_uri?: string | null; logo_uri?: string | null }
function checkClient(k: Call, p: ClientFields): void {
  const { redirect_uris: uris, grant_types: grants } = p
  if (uris) {
    if (uris.length === 0) throw invalid('redirect_uris cannot be empty')
    if (uris.length > 10) throw invalid('redirect_uris cannot exceed 10 items')
    for (const uri of uris) {
      const fault = redirectFault(uri)
      if (fault) throw invalid(`invalid redirect_uri '${uri}': ${fault}`)
      // (they are kept in one text, split at commas: what follows one would be an address nobody checked)
      if (k.c.strict && uri.includes(',')) throw invalid(`invalid redirect_uri '${uri}': must not contain a comma`)
    }
  }
  if (grants) {
    if (grants.length === 0) throw invalid('grant_types cannot be empty')
    if (grants.some((g) => g !== 'authorization_code' && g !== 'refresh_token')) throw invalid("grant_types must only contain 'authorization_code' and/or 'refresh_token'")
  }
  if (Buffer.byteLength(p.client_name ?? '') > 1024) throw invalid('client_name cannot exceed 1024 characters')
  for (const field of ['client_uri', 'logo_uri'] as const) {
    const uri = p[field]
    if (!uri) continue
    if (Buffer.byteLength(uri) > 2048) throw invalid(`${field} cannot exceed 2048 characters`)
    if (!isAddress(uri) || (k.c.strict && DANGEROUS.includes(uri.split(':')[0].trim().toLowerCase()))) throw invalid(`${field} must be a valid URL`)
  }
}
async function clientBody<T extends Parameters<Call['body']>[0]>(k: Call, kinds: T) {
  return k.body(kinds).catch((e: unknown) => {
    throw e instanceof HttpError && e.code === 'bad_json' ? badRequest('bad_json', 'Invalid JSON body') : e
  })
}

async function register(k: Call, how: Client['registration_type']): Promise<Response> {
  const p = await clientBody(k, { redirect_uris: 'strings', client_type: 'string', token_endpoint_auth_method: 'string', grant_types: 'strings', client_name: 'string', client_uri: 'string', logo_uri: 'string' })
  if (!p.redirect_uris?.length) throw invalid('redirect_uris is required')
  if (p.grant_types?.length === 0) p.grant_types = null
  checkClient(k, p)
  const { client_type: asked, token_endpoint_auth_method: method } = p
  if (asked && asked !== 'public' && asked !== 'confidential') throw invalid("client_type must be 'public' or 'confidential'")
  if (method && !ALL_METHODS.includes(method)) throw invalid(`token_endpoint_auth_method must be one of: [${ALL_METHODS.join(' ')}]`)
  const implied = method === 'none' ? 'public' : 'confidential'
  if (asked && method && asked !== implied) throw invalid(`client_type '${asked}' is inconsistent with token_endpoint_auth_method '${method}' (expected client_type '${implied}')`)
  const type = (asked || (method ? implied : 'confidential')) as Client['client_type']
  const made = type === 'confidential' ? newSecret() : null
  const now = new Date()
  const c: Client = {
    id: uuid(), client_secret_hash: made?.hash ?? '', registration_type: how, client_type: type, token_endpoint_auth_method: method || METHODS[type][0], redirect_uris: p.redirect_uris.join(','),
    grant_types: (p.grant_types ?? ['authorization_code', 'refresh_token']).join(','), client_name: p.client_name || null, client_uri: p.client_uri || null, logo_uri: p.logo_uri || null,
    created_at: now, updated_at: now, deleted_at: null,
  }
  await insert(k.pool, 'oauth_clients', { ...c }).catch((e: unknown) => {
    throw invalid('failed to create OAuth client').because(e)
  })
  return json(201, clientJson(c, made?.secret), k.headers)
}
export const registerClient = (k: Call): Promise<Response> => register(k, 'manual')
export const registerDynamic = async (k: Call): Promise<Response> => {
  if (!k.c.oauthServer.dynamicRegistration) throw forbidden('oauth_dynamic_client_registration_disabled', 'Dynamic client registration is not enabled')
  return register(k, 'dynamic')
}
async function loadClient(k: Call): Promise<Client> {
  const [id] = k.params
  if (!UUID.test(id)) throw invalid('invalid client_id format')
  const c = await clientById(k.pool, id).catch(orFail('Error loading OAuth client'))
  if (!c) throw notFound('oauth_client_not_found', 'OAuth client not found')
  return c
}
export const listClients = async (k: Call): Promise<Response> => {
  const found = await select<Client>(k.pool, 'oauth_clients', 'where deleted_at is null order by created_at desc', []).catch(orFail('Error listing OAuth clients'))
  return json(200, found.length > 0 ? { clients: found.map((c) => clientJson(c)) } : {}, k.headers)
}
export const getClient = async (k: Call): Promise<Response> => json(200, clientJson(await loadClient(k)), k.headers)
export async function updateClient(k: Call): Promise<Response> {
  const c = await loadClient(k)
  const p = await clientBody(k, { redirect_uris: 'strings', grant_types: 'strings', client_name: 'string?', client_uri: 'string?', logo_uri: 'string?', token_endpoint_auth_method: 'string?' })
  if (Object.values(p).every((v) => v === null)) throw invalid('No fields provided for update')
  checkClient(k, p)
  const method = p.token_endpoint_auth_method
  if (method !== null && !ALL_METHODS.includes(method)) throw invalid(`invalid token_endpoint_auth_method: must be one of [${ALL_METHODS.join(' ')}]`)
  if (p.redirect_uris) c.redirect_uris = p.redirect_uris.join(',')
  if (p.grant_types) c.grant_types = p.grant_types.join(',')
  for (const field of ['client_name', 'client_uri', 'logo_uri'] as const) if (p[field] !== null) c[field] = p[field] || null
  if (method !== null) {
    const valid = METHODS[c.client_type]
    if (!valid.includes(method)) throw invalid(`token_endpoint_auth_method '${method}' is not valid for client_type '${c.client_type}'; valid methods: [${valid.join(' ')}]`)
    c.token_endpoint_auth_method = method
  }
  await updateOnly(k.pool, 'oauth_clients', c, 'redirect_uris', 'grant_types', 'client_name', 'client_uri', 'logo_uri', 'token_endpoint_auth_method').catch(orFail('Error updating OAuth client'))
  return json(200, clientJson(c), k.headers)
}
export async function deleteClient(k: Call): Promise<Response> {
  const c = await loadClient(k)
  c.deleted_at = new Date()
  await updateOnly(k.pool, 'oauth_clients', c, 'deleted_at').catch(orFail('Error deleting OAuth client'))
  return new Response(null, { status: 204, headers: k.headers })
}
export async function regenerateSecret(k: Call): Promise<Response> {
  const c = await loadClient(k)
  if (c.client_type !== 'confidential') throw invalid('Cannot regenerate secret for public client')
  const { secret, hash } = newSecret()
  c.client_secret_hash = hash
  await updateOnly(k.pool, 'oauth_clients', c, 'client_secret_hash').catch(orFail('Error regenerating OAuth client secret'))
  return json(200, clientJson(c, secret), k.headers)
}

// ── asking for access ──
interface Authorization {
  id: string
  authorization_id: string
  client_id: string
  user_id: string | null
  redirect_uri: string
  scope: string
  state: string | null
  resource: string | null
  code_challenge: string | null
  code_challenge_method: string | null
  nonce: string | null
  response_type: 'code'
  status: 'pending' | 'approved' | 'denied' | 'expired'
  authorization_code: string | null
  created_at: Date
  expires_at: Date
  approved_at: Date | null
}
interface Consent { id: string; user_id: string; client_id: string; scopes: string; granted_at: Date; revoked_at: Date | null }

function requestFault(p: { responseType: string; scope: string; resource: string; challenge: string; method: string }): string | null {
  if (p.responseType !== 'code') return 'only response_type=code is supported'
  if (!p.scope) return 'scope parameter is required'
  const scopes = scopesOf(p.scope)
  if (scopes.length === 0) return 'scope parameter cannot be empty'
  const unknown = scopes.find((s) => !SCOPES.includes(s))
  if (unknown) return `unsupported scope: ${unknown}`
  if (p.resource) {
    const [, scheme, query, fragment] = /^([a-zA-Z][a-zA-Z0-9+.-]*:)?[^?#]*(?:\?([^#]*))?(?:#([^]*))?$/.exec(p.resource) ?? []
    if (/[\x00-\x1f\x7f]/.test(p.resource) || (!scheme && /^[^/?#]*:/.test(p.resource))) return 'resource must be a valid URI'
    if (!scheme) return 'resource must be an absolute URI'
    if (fragment) return 'resource must not include a fragment component'
    if (query) return 'resource must not include a query component'
  }
  if (!p.challenge || !p.method) return 'PKCE flow requires both code_challenge and code_challenge_method'
  if (!['s256', 'plain'].includes(p.method.toLowerCase())) return "code_challenge_method must be 'S256' or 'plain'"
  if (p.challenge.length < 43 || p.challenge.length > 128) return 'code_challenge must be between 43 and 128 characters'
  return null
}
const refusalUrl = (to: string, error: string, description: string, state: string | null): string => withParams(to, { error, error_description: description, ...(state ? { state } : {}) }, null)
const approvalUrl = (a: Authorization): string => withParams(a.redirect_uri, { ...(a.authorization_code !== null ? { code: a.authorization_code } : {}), ...(a.state ? { state: a.state } : {}) }, null)

export async function authorizeClient(k: Call): Promise<Response> {
  const q = (name: string) => k.url.searchParams.get(name) ?? ''
  const { oauthServer: c, siteUrl } = k.c
  const [clientId, to, state] = [q('client_id'), q('redirect_uri'), q('state')]
  if (!clientId) throw invalid('client_id is required')
  if (!to) throw invalid('redirect_uri is required')
  if (!UUID.test(clientId)) throw badRequest('oauth_client_not_found', 'invalid client_id format')
  const client = await clientById(k.pool, clientId).catch(orFail('error validating client'))
  if (!client) throw badRequest('oauth_client_not_found', 'invalid client_id')
  // (nobody is sent to an address the client didn't register, not even with an error)
  if (!list(client.redirect_uris).includes(to)) throw invalid('invalid redirect_uri')
  const refuse = (error: string, description: string) => redirect(k, refusalUrl(to, error, description, state), 302)
  const p = { responseType: q('response_type') || 'code', scope: q('scope') || c.defaultScope, resource: q('resource'), challenge: q('code_challenge'), method: q('code_challenge_method') }
  const fault = requestFault(p)
  if (fault) return refuse('invalid_request', fault)
  const now = new Date()
  const a: Authorization = {
    id: uuid(), authorization_id: secureAlphanumeric(32), client_id: client.id, user_id: null, redirect_uri: to, scope: p.scope, state: state || null, resource: p.resource || null, code_challenge: p.challenge,
    code_challenge_method: p.method.toLowerCase(), nonce: q('nonce') || null, response_type: 'code', status: 'pending', authorization_code: null, created_at: now,
    expires_at: new Date(now.getTime() + c.authorizationTtl * 1000), approved_at: null,
  }
  try {
    await insert(k.pool, 'oauth_authorizations', { ...a })
  } catch (e) {
    console.error('[bunbase] auth: an authorization could not be stored:', e)
    return refuse('server_error', 'error creating authorization')
  }
  if (!c.authorizationPath) return refuse('server_error', 'oauth authorization path not configured')
  return redirect(k, `${siteUrl.replace(/\/+$/, '')}${c.authorizationPath.startsWith('/') ? '' : '/'}${c.authorizationPath}?authorization_id=${a.authorization_id}`, 302)
}

const NO_AUTHORIZATION = () => notFound('oauth_authorization_not_found', 'authorization not found')
const store = async (tx: Tx, a: Authorization, ...cols: (keyof Authorization)[]): Promise<void> =>
  void (await tx.query(`update auth.oauth_authorizations set ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} where id = $1`, [a.id, ...cols.map((c) => a[c])]))
async function approve(tx: Tx, a: Authorization): Promise<void> {
  Object.assign(a, { status: 'approved', approved_at: new Date(), authorization_code: a.authorization_code || uuid() })
  await store(tx, a, 'status', 'approved_at', 'authorization_code')
}
/** The request, held until the transaction is over; one held by another isn't found. */
async function hold(tx: Tx, id: string, notPending: string): Promise<Authorization> {
  const [a] = await select<Authorization>(tx, 'oauth_authorizations', 'where authorization_id = $1 limit 1 for update skip locked', [id]).catch(orFail('error finding authorization'))
  if (!a) throw NO_AUTHORIZATION()
  if (Date.now() >= a.expires_at.getTime()) {
    if (a.status !== 'pending') throw NO_AUTHORIZATION()
    a.status = 'expired'
    await store(tx, a, 'status')
    throw new CommitWith(NO_AUTHORIZATION())
  }
  if (a.status !== 'pending') throw invalid(notPending)
  return a
}
function checkOrigin(k: Call): void {
  const origin = k.req.headers.get('origin')
  if (origin && !k.redirectAllowed(origin)) throw invalid('unauthorized request origin')
}
const activeConsent = async (tx: Tx, userId: string, clientId: string): Promise<Consent | undefined> =>
  (await select<Consent>(tx, 'oauth_consents', 'where user_id = $1 and client_id = $2 and revoked_at is null limit 1', [userId, clientId]))[0]
const about = (c: Client): Json => ({ id: c.id, ...given({ name: c.client_name, uri: c.client_uri, logo_uri: c.logo_uri }) })

export async function getAuthorization(k: Call): Promise<Response> {
  checkOrigin(k)
  const u = k.user!
  let agreed = false
  const a = await k.transaction(async (tx) => {
    const held = await hold(tx, k.params[0], 'authorization request cannot be processed')
    if (!held.user_id) {
      held.user_id = u.id
      await store(tx, held, 'user_id')
      const before = scopesOf((await activeConsent(tx, u.id, held.client_id))?.scopes)
      agreed = before.length > 0 && scopesOf(held.scope).every((s) => before.includes(s))
    } else if (held.user_id !== u.id) throw NO_AUTHORIZATION()
    if (agreed) await approve(tx, held)
    return held
  })
  if (agreed) return json(200, { redirect_url: approvalUrl(a) }, k.headers)
  const client = await clientById(k.pool, a.client_id).catch(orFail('error finding client'))
  if (!client) throw NO_AUTHORIZATION()
  return json(200, { authorization_id: a.authorization_id, redirect_uri: a.redirect_uri, client: about(client), user: { id: u.id, ...given({ email: u.email }) }, scope: a.scope }, k.headers)
}

export async function decideConsent(k: Call): Promise<Response> {
  checkOrigin(k)
  const u = k.user!
  const { action } = await clientBody(k, { action: 'string' }).catch((e: unknown) => {
    throw e instanceof HttpError && e.code === 'bad_json' ? badRequest('bad_json', 'invalid JSON body') : e
  })
  if (action !== 'approve' && action !== 'deny') throw invalid("action must be 'approve' or 'deny'")
  const url = await k.transaction(async (tx) => {
    const a = await hold(tx, k.params[0], 'authorization request is no longer pending')
    if (a.user_id !== u.id) throw NO_AUTHORIZATION()
    if (action === 'deny') {
      a.status = 'denied'
      await store(tx, a, 'status').catch(orFail('error denying authorization'))
      return refusalUrl(a.redirect_uri, 'access_denied', 'User denied the request', a.state)
    }
    await approve(tx, a).catch(orFail('error approving authorization'))
    await tx
      .query(
        `insert into auth.oauth_consents (id, user_id, client_id, scopes, granted_at) values ($1, $2, $3, $4, $5)
         on conflict (user_id, client_id) do update set scopes = excluded.scopes, granted_at = excluded.granted_at, revoked_at = null`,
        [uuid(), u.id, a.client_id, scopesOf(a.scope).join(' '), new Date()]
      )
      .catch(orFail('error storing consent'))
    return approvalUrl(a)
  })
  return json(200, { redirect_url: url }, k.headers)
}

// ── tokens ──
/** Which client is asking, and whether it is the one it says. */
async function authenticateClient(k: Call): Promise<Client> {
  const wrong = (message: string) => badRequest('invalid_credentials', message)
  const authorization = k.req.headers.get('authorization') ?? ''
  let id: string
  let secret: string
  let method: string
  if (authorization.startsWith('Basic ')) {
    const encoded = authorization.slice(6)
    if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) throw wrong('Invalid client credentials: invalid basic auth encoding')
    const m = /^([^:]*):([^]*)$/.exec(Buffer.from(encoded, 'base64').toString('utf8'))
    if (!m) throw wrong('Invalid client credentials: invalid basic auth format')
    ;[, id, secret] = m
    method = 'client_secret_basic'
  } else {
    if (isJson(k))
      ({ client_id: id, client_secret: secret } = await k.body({ client_id: 'string', client_secret: 'string' }).catch((e: unknown) => {
        throw e instanceof HttpError && e.code === 'bad_json' ? wrong('Invalid client credentials: failed to parse JSON body') : e
      }))
    else [id, secret] = [await k.form('client_id'), await k.form('client_secret')]
    if (!id) throw wrong('Invalid client credentials: client_id is required')
    method = secret ? 'client_secret_post' : 'none'
  }
  if (!id) throw new OAuthError('invalid_client', 'Client authentication required')
  if (!UUID.test(id)) throw wrong('Invalid client_id format')
  const c = await clientById(k.pool, id).catch(orFail('Error validating client credentials'))
  if (!c) throw wrong('Invalid client credentials')
  if (method !== c.token_endpoint_auth_method) throw wrong(`invalid authentication method: client is registered for '${c.token_endpoint_auth_method}' but '${method}' was used`)
  if (c.client_type === 'public') {
    if (secret) throw wrong('public clients must not provide client_secret')
    return c
  }
  if (!secret) throw wrong('confidential clients must provide client_secret')
  const kept = Buffer.from(c.client_secret_hash ?? '', 'base64url')
  const got = hashOf(secret)
  if (!safeEqualBytes(kept, got)) throw wrong('invalid client credentials')
  return c
}
const isJson = (k: Call): boolean => (k.req.headers.get('content-type') ?? '').includes('application/json')

const answer = (t: TokenAnswer, idToken = ''): Json => ({ access_token: t.access_token, token_type: t.token_type, expires_in: t.expires_in, refresh_token: t.refresh_token, ...given({ id_token: idToken }) })
export async function clientToken(k: Call): Promise<Response> {
  const client = await authenticateClient(k)
  const names = { grant_type: 'string', code: 'string', refresh_token: 'string', redirect_uri: 'string', code_verifier: 'string', resource: 'string' } as const
  // (a form's `resource` is not looked at, as in GoTrue)
  const p = isJson(k)
    ? await k.body(names).catch(() => {
        throw new OAuthError('invalid_request', 'Invalid JSON body')
      })
    : (Object.fromEntries(await Promise.all(Object.keys(names).map(async (n) => [n, n === 'resource' ? '' : await k.form(n)]))) as Record<keyof typeof names, string>)
  if (!p.grant_type) throw new OAuthError('invalid_request', 'grant_type is required')
  if (!list(client.grant_types).some((g) => g.trim() === p.grant_type)) throw new OAuthError('unsupported_grant_type', `Client is not allowed to use grant type: ${p.grant_type}`)
  if (p.grant_type === 'refresh_token') {
    if (!p.refresh_token) throw new OAuthError('invalid_request', 'refresh_token is required for refresh_token grant')
    return json(200, answer(await refreshSession(k, p.refresh_token, client.id)), k.headers)
  }
  if (p.grant_type !== 'authorization_code') throw new OAuthError('unsupported_grant_type', `Unsupported grant type: ${p.grant_type}`)
  if (!p.code) throw new OAuthError('invalid_request', 'code is required for authorization_code grant')
  const refuse = (message: string) => new OAuthError('invalid_grant', message)
  const [a] = await select<Authorization>(k.pool, 'oauth_authorizations', "where authorization_code = $1 and status = 'approved' limit 1", [p.code]).catch(orFail('Error finding authorization code'))
  if (!a) throw refuse('Invalid authorization code')
  if (Date.now() >= a.expires_at.getTime()) throw refuse('Authorization code has expired')
  if (a.client_id !== client.id) throw refuse('Authorization code was not issued for this client')
  if (p.resource && p.resource !== (a.resource ?? '')) throw refuse('Authorization code resource does not match the resource parameter')
  if (p.redirect_uri && p.redirect_uri !== a.redirect_uri) throw refuse('Invalid redirect_uri')
  if (a.code_challenge) {
    const fault = p.code_verifier ? pkceFault(a.code_challenge, a.code_challenge_method ?? '', p.code_verifier) : 'code_verifier is required when PKCE challenge is present'
    if (fault) throw refuse(`PKCE verification failed: ${fault}`)
  }
  if (!a.user_id) throw refuse('Authorization code has no associated user')
  const u = await maybe(userById(k.pool, a.user_id)).catch(orFail('Error finding user'))
  if (!u) throw refuse('User not found for authorization code')
  if (isBanned(u)) throw new OAuthError('access_denied', 'User is banned')
  const t = await k
    .transaction(async (tx) => {
      // a code is good once, also when it is sent twice at the same moment
      const { rows } = await tx.query('delete from auth.oauth_authorizations where id = $1 returning id', [a.id])
      if (rows.length === 0) throw refuse('Invalid authorization code')
      await k.audit(tx, u, 'login', { provider_type: 'oauth_provider_authorization_code', client_id: client.id })
      return startSession(k, tx, u, 'oauth_provider/authorization_code', { ...grantOf(k), oauthClientId: client.id, scopes: a.scope })
    })
    .catch((e: unknown) => {
      throw e instanceof HttpError || e instanceof OAuthError ? e : internal('Error exchanging authorization code').because(e)
    })
  const scopes = scopesOf(a.scope)
  return json(200, answer(t, scopes.includes('openid') ? await idToken(k, u, client.id, a.nonce, scopes).catch(orFail('Error generating ID token')) : ''), k.headers)
}

const word = (...values: unknown[]): string => (values.find((v) => typeof v === 'string' && v) as string | undefined) ?? ''
const seconds = (d: Date): number => Math.floor(d.getTime() / 1000)
const profile = (u: User): Json => {
  const m = u.raw_user_meta_data ?? {}
  return { ...given({ name: word(m.name, u.email), picture: word(m.picture, m.avatar_url), preferred_username: word(m.preferred_username, m.username) }), updated_at: seconds(u.updated_at) }
}
async function idToken(k: Call, u: User, clientId: string, nonce: string | null, scopes: string[]): Promise<string> {
  const { jwt } = k.c
  // (a client can't check a signature made with the project's own secret)
  if (algOf(signingKey(jwt)) === 'HS256') throw new Error('HS256 is not supported for ID token signing')
  const iat = seconds(k.now())
  const [email, phone] = [scopes.includes('email'), scopes.includes('phone')]
  return signToken(jwt, {
    ...given({ iss: jwt.issuer }), sub: u.id, aud: [clientId], exp: iat + 3600, iat, ...given({ nonce }), auth_time: seconds(u.last_sign_in_at ?? k.now()),
    ...given({ email: email && u.email }), email_verified: email && !!u.email_confirmed_at, ...given({ phone_number: phone && u.phone }), phone_number_verified: phone && !!u.phone_confirmed_at,
    ...(scopes.includes('profile') ? profile(u) : {}), client_id: clientId,
  })
}
export async function userInfo(k: Call): Promise<Response> {
  const u = k.user!
  const scopes = scopesOf(k.session?.scopes)
  return json(
    200,
    {
      sub: u.id, ...(scopes.includes('email') ? given({ email: u.email, email_verified: !!u.email_confirmed_at }) : {}),
      ...(scopes.includes('profile') ? { ...profile(u), ...(u.raw_user_meta_data ? { user_metadata: u.raw_user_meta_data } : {}) } : {}),
      ...(scopes.includes('phone') ? given({ phone: u.phone, phone_verified: !!u.phone_confirmed_at }) : {}),
    },
    k.headers
  )
}

// ── what someone has allowed ──
export async function listGrants(k: Call): Promise<Response> {
  const consents = await select<Consent>(k.pool, 'oauth_consents', 'where user_id = $1 and revoked_at is null order by granted_at desc', [k.user!.id]).catch(orFail('Error fetching OAuth grants'))
  const grants: Json[] = []
  for (const c of consents) {
    const client = await clientById(k.pool, c.client_id).catch(orFail('Error fetching client details'))
    if (client) grants.push({ client: about(client), scopes: scopesOf(c.scopes), granted_at: goTime(c.granted_at) })
  }
  return json(200, grants, k.headers)
}
export async function revokeGrant(k: Call): Promise<Response> {
  const u = k.user!
  const clientId = k.url.searchParams.get('client_id') ?? ''
  if (!clientId) throw invalid('client_id query parameter is required')
  if (!UUID.test(clientId)) throw invalid('invalid client_id format')
  const consent = await activeConsent(k.pool, u.id, clientId).catch(orFail('Error finding consent'))
  if (!consent) throw notFound('oauth_consent_not_found', 'No active grant found for this client')
  await k
    .transaction(async (tx) => {
      await tx.query('update auth.oauth_consents set revoked_at = $1 where id = $2', [new Date(), consent.id])
      await tx.query('delete from auth.sessions where user_id = $1 and oauth_client_id = $2', [u.id, clientId])
      await k.audit(tx, u, 'token_revoked', { oauth_client_id: clientId, action: 'revoke_oauth_grant' })
    })
    .catch(orFail('Error revoking grant'))
  return new Response(null, { status: 204, headers: k.headers })
}
