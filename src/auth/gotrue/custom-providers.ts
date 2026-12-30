/** Services a project adds itself: `custom:<name>`, by plain OAuth 2.0 or OpenID Connect. */
import { CompactSign, importJWK } from 'jose'
import type { Call } from './api.js'
import { decryptString, encryptString } from './crypto.js'
import { badRequest, HttpError, internal, json, notFound } from './errors.js'
import { goTime } from './json.js'
import { uuid, type Json, type Tx } from './models.js'
import { discover, profileOf, standardClaims, verifyIdToken, type Profile } from './oidc.js'
import { ask, authUrl, exchange, RESERVED, type Client, type Provider } from './providers.js'
import { orFail } from './signup.js'

interface Row {
  id: string
  provider_type: 'oauth2' | 'oidc'
  identifier: string
  name: string
  client_id: string
  client_secret: string
  acceptable_client_ids: string[]
  scopes: string[]
  pkce_enabled: boolean
  attribute_mapping: Json
  custom_claims_allowlist: string[]
  authorization_params: Json
  enabled: boolean
  email_optional: boolean
  client_auth_method: 'client_secret' | 'private_key_jwt'
  client_assertion_audience: string | null
  issuer: string | null
  discovery_url: string | null
  skip_nonce_check: boolean
  cached_discovery: Json | null
  discovery_cached_at: Date | null
  authorization_url: string | null
  token_url: string | null
  userinfo_url: string | null
  jwks_uri: string | null
  created_at: Date
  updated_at: Date
}

// ── the table ──
const LISTS = ['acceptable_client_ids', 'scopes', 'custom_claims_allowlist']
const OBJECTS = ['attribute_mapping', 'authorization_params', 'cached_discovery']
async function rows(tx: Tx, rest: string, params: unknown[] = []): Promise<Row[]> {
  // (as JSON: drivers differ in what they make of a text[])
  const { rows: found } = await tx.query<{ row: Row }>(`select to_jsonb(p) as row from auth.custom_oauth_providers p ${rest}`, params)
  return found.map(({ row }) => ({ ...row, created_at: new Date(row.created_at), updated_at: new Date(row.updated_at) }))
}
export const customProviderRow = async (tx: Tx, identifier: string): Promise<Row | undefined> => (await rows(tx, 'where identifier = $1 limit 1', [identifier]))[0]
async function save(tx: Tx, r: Row): Promise<void> {
  r.updated_at = new Date()
  const cols = Object.keys(r) as (keyof Row)[]
  const value = (c: string, i: number) => (LISTS.includes(c) ? `array(select jsonb_array_elements_text($${i + 1}::text::jsonb))` : OBJECTS.includes(c) ? `$${i + 1}::text::jsonb` : `$${i + 1}`)
  await tx.query(
    `insert into auth.custom_oauth_providers (${cols.join(', ')}) values (${cols.map(value).join(', ')})
     on conflict (id) do update set ${cols.filter((c) => c !== 'id').map((c) => `${c} = excluded.${c}`).join(', ')}`,
    cols.map((c) => (r[c] !== null && (LISTS.includes(c) || OBJECTS.includes(c)) ? JSON.stringify(r[c]) : r[c]))
  )
}
const present = (o: Json): Json => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined))
const providerJson = (r: Row): Json => ({
  id: r.id, provider_type: r.provider_type, identifier: r.identifier, name: r.name, client_id: r.client_id, acceptable_client_ids: r.acceptable_client_ids, scopes: r.scopes, pkce_enabled: r.pkce_enabled,
  attribute_mapping: r.attribute_mapping, custom_claims_allowlist: r.custom_claims_allowlist, authorization_params: r.authorization_params, enabled: r.enabled, email_optional: r.email_optional,
  client_auth_method: r.client_auth_method, ...present({ client_assertion_audience: r.client_assertion_audience, issuer: r.issuer, discovery_url: r.discovery_url }), skip_nonce_check: r.skip_nonce_check,
  ...present({ discovery_document: r.cached_discovery, authorization_url: r.authorization_url, token_url: r.token_url, userinfo_url: r.userinfo_url, jwks_uri: r.jwks_uri }),
  created_at: goTime(r.created_at), updated_at: goTime(r.updated_at),
})
export const discoveryUrl = (r: Row): string => r.discovery_url || `${r.issuer!.replace(/\/+$/, '')}/.well-known/openid-configuration`
const withOpenId = (scopes: string[]): string[] => (scopes.includes('openid') ? scopes : ['openid', ...scopes])

// ── signing in with one ──
/** @param raw what the provider said, for sources that GoTrue doesn't know (it leaves those out) */
function mapped(profile: Json, mapping: Json, raw: Json = {}): Json {
  if (Object.keys(mapping).length === 0) return profile
  const out = { ...profile }
  for (const [to, from] of Object.entries(mapping)) {
    if (typeof from !== 'string') out[to] = from
    else if (from in profile) out[to] = profile[from]
    else if (from in raw) out[to] = typeof raw[from] === 'number' ? String(raw[from]) : raw[from]
  }
  try {
    return standardClaims(out)
  } catch {
    return profile
  }
}
function allowed(c: Json, raw: Json, names: string[]): Json {
  const more = Object.fromEntries(names.filter((n) => n in raw).map((n) => [n, raw[n]]))
  return Object.keys(more).length > 0 ? { ...c, custom_claims: { ...(c.custom_claims as Json | undefined), ...more } } : c
}
const ASSERTION_LIFETIME = 900
async function assertion(k: Call, r: Row): Promise<Record<string, string>> {
  const { key, issuer } = k.c.customOAuth.assertion!
  const now = Math.floor(Date.now() / 1000)
  const about = { iss: issuer || r.client_id, sub: r.client_id, aud: r.client_assertion_audience || r.issuer, iat: now, exp: now + ASSERTION_LIFETIME }
  const signed = await new CompactSign(Buffer.from(JSON.stringify(about))).setProtectedHeader({ alg: 'RS256', typ: 'client-authentication+jwt', kid: key.kid }).sign(await importJWK(key, 'RS256'))
  return { client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: signed }
}

/** @throws what is wrong with it */
export async function customProvider(k: Call, name: string, scopes: string): Promise<{ provider: Provider; emailOptional: boolean }> {
  const { customOAuth, security } = k.c
  if (!customOAuth.enabled) throw new Error('custom OAuth providers are disabled')
  const r = await customProviderRow(k.pool, name)
  if (!r) throw new Error(`custom provider ${name} not found`)
  if (!r.enabled) throw new Error(`custom provider ${name} is disabled`)
  const oidc = r.provider_type === 'oidc'
  const byKey = r.client_auth_method === 'private_key_jwt'
  if (byKey && !customOAuth.assertion) throw new Error(`custom provider ${name} uses private_key_jwt, but client assertions are not enabled`)
  if (byKey && !(oidc && r.issuer)) throw new Error(`custom provider ${name} uses private_key_jwt, which requires an OIDC provider with an issuer`)
  const asked = scopes.split(/\s+/).filter(Boolean)
  const wanted = asked.length > 0 ? asked : r.scopes
  if (!oidc && !(r.authorization_url && r.token_url && r.userinfo_url)) throw new Error(`OAuth2 provider ${name} missing required endpoints`)
  if (oidc && !r.issuer) throw new Error(`OIDC provider ${name} missing issuer`)
  const issuer = oidc ? await k.shared.issuers.get(r.issuer!, { from: discoveryUrl(r), fetch: customOAuth.fetch }) : null
  const userinfo = issuer ? issuer.userinfoUrl : r.userinfo_url!
  const client: Client = {
    id: r.client_id, secret: byKey ? '' : (customOAuth.vault?.open(r.id, r.client_secret) ?? decryptString(r.id, r.client_secret, security.encryption)?.value ?? r.client_secret), redirectUri: `${(customOAuth.externalUrl || k.c.externalUrl).replace(/\/+$/, '')}/callback`,
    scopes: oidc ? withOpenId(wanted) : wanted, authUrl: issuer?.authUrl ?? r.authorization_url!, tokenUrl: issuer?.tokenUrl ?? r.token_url!, inParams: byKey, fetch: customOAuth.fetch,
  }
  const own = Object.fromEntries(Object.entries(r.authorization_params).filter((e): e is [string, string] => typeof e[1] === 'string'))
  const finish = (raw: Json, c: Json): Json => mapped(allowed(c, raw, r.custom_claims_allowlist), r.attribute_mapping, k.c.strict ? raw : {})
  return {
    emailOptional: r.email_optional,
    provider: {
      pkce: r.pkce_enabled,
      authUrl: (state, params) => authUrl(client, state, { ...params, ...own }),
      exchange: async (code, params) => exchange(client, code, byKey ? { ...params, ...(await assertion(k, r)) } : params),
      async profile(t): Promise<Profile> {
        const id = t.extra.id_token
        if (issuer && typeof id === 'string' && id) {
          const { token, profile } = await verifyIdToken(issuer, id, { clientId: null })
          if (![r.client_id, ...r.acceptable_client_ids].some((a) => token.audience.includes(a))) throw new Error(`token audience [${token.audience.join(' ')}] does not match any acceptable client ID`)
          return { emails: profile.emails, claims: finish(token.raw, profile.claims) }
        }
        if (!userinfo) throw new Error('no ID token or userinfo endpoint available')
        const raw = await ask<Json>(userinfo, t, {}, customOAuth.fetch)
        return profileOf(finish(raw, standardClaims(raw)))
      },
    },
  }
}

// ── administration ──
const invalid = (message: string) => badRequest('validation_failed', message)
/** What the auth server decides itself, whatever a provider says. */
const PROTECTED = [
  'id', 'aud', 'role', 'app_metadata', 'created_at', 'updated_at', 'confirmed_at', 'email_confirmed_at', 'phone_confirmed_at', 'email_verified', 'phone_verified', 'banned_until', 'is_super_admin',
]
const FIELDS = {
  provider_type: 'string', identifier: 'string', name: 'string', client_id: 'string', client_secret: 'string', acceptable_client_ids: 'strings', scopes: 'strings', pkce_enabled: 'boolean?',
  attribute_mapping: 'object', custom_claims_allowlist: 'strings', authorization_params: 'object', enabled: 'boolean?', email_optional: 'boolean?', client_auth_method: 'string',
  client_assertion_audience: 'string?', issuer: 'string', discovery_url: 'string?', skip_nonce_check: 'boolean?', authorization_url: 'string', token_url: 'string', userinfo_url: 'string', jwks_uri: 'string?',
} as const
const read = (k: Call) => k.body(FIELDS)
type Params = Awaited<ReturnType<typeof read>>

function checkMaps(p: Params): void {
  for (const [key, value] of Object.entries(p.authorization_params ?? {})) {
    if (RESERVED.includes(key)) throw invalid(`Cannot override reserved OAuth parameter: ${key}`)
    if (typeof value !== 'string') throw invalid(`Authorization parameter ${JSON.stringify(key)} must be a string`)
  }
  for (const to of Object.keys(p.attribute_mapping ?? {})) if (PROTECTED.includes(to)) throw invalid(`Cannot map to protected system field: ${to}`)
  if (p.custom_claims_allowlist?.some((n) => !n.trim())) throw invalid('custom_claims_allowlist entries must be non-empty strings')
}
/** @returns how this server proves to the provider who it is */
function checkClientAuth(k: Call, p: Params, type: Row['provider_type'], existing?: Row): Row['client_auth_method'] {
  const method = p.client_auth_method || existing?.client_auth_method || 'client_secret'
  const audience = p.client_assertion_audience
  if (method !== 'client_secret' && method !== 'private_key_jwt') throw invalid("client_auth_method must be either 'client_secret' or 'private_key_jwt'")
  if (!k.c.customOAuth.assertion && (p.client_auth_method === 'private_key_jwt' || audience !== null)) throw invalid('private_key_jwt client authentication is not enabled')
  if (method === 'client_secret') {
    if (audience) throw invalid("client_assertion_audience is only supported with client_auth_method 'private_key_jwt'")
    if (existing?.client_auth_method !== 'client_secret' && !p.client_secret) throw invalid('client_secret is required')
    return method
  }
  if (p.client_secret) throw invalid("client_secret must not be set when client_auth_method is 'private_key_jwt'")
  if (type !== 'oidc') throw invalid("client_auth_method 'private_key_jwt' is only supported for OIDC providers")
  if (audience && Buffer.byteLength(audience) > 2048) throw invalid('client_assertion_audience must be at most 2048 characters')
  return method
}
async function checkUrls(k: Call, ...urls: (string | null)[]): Promise<void> {
  for (const url of urls) {
    const why = url ? await k.c.customOAuth.refuse(url) : null
    if (why) throw invalid(why)
  }
}
const DOCUMENT = ['issuer', 'authorization_endpoint', 'token_endpoint', 'userinfo_endpoint', 'jwks_uri', 'scopes_supported', 'response_types_supported', 'grant_types_supported', 'subject_types_supported']
async function describe(k: Call, r: Row): Promise<void> {
  const from = discoveryUrl(r)
  const doc = await discover(r.issuer!, { from, fetch: k.c.customOAuth.fetch }).catch((e: unknown) => {
    throw invalid(`OIDC discovery from ${JSON.stringify(from)} failed: ${(e as Error).message}`)
  })
  const missing = ['issuer', 'authorization_endpoint', 'token_endpoint', 'jwks_uri'].filter((n) => !doc[n])
  if (missing.length > 0) throw invalid(`OIDC discovery document is missing required fields: ${missing.join(', ')}`)
  if (k.c.strict)
    for (const n of ['authorization_endpoint', 'token_endpoint', 'userinfo_endpoint', 'jwks_uri']) {
      const why = doc[n] ? await k.c.customOAuth.refuse(String(doc[n])) : null
      if (why) throw invalid(`OIDC discovery document: ${n}: ${why}`)
    }
  r.cached_discovery = Object.fromEntries(DOCUMENT.filter((n) => doc[n]).map((n) => [n, doc[n]]))
  r.discovery_cached_at = new Date()
}
function setClientAuth(k: Call, r: Row, p: Params, method: Row['client_auth_method']): void {
  const { encryption } = k.c.security
  const { vault } = k.c.customOAuth
  r.client_auth_method = method
  if (method === 'client_secret') r.client_assertion_audience = null
  else {
    r.client_secret = ''
    if (p.client_assertion_audience !== null) r.client_assertion_audience = p.client_assertion_audience || null
  }
  if (p.client_secret) r.client_secret = vault ? vault.seal(r.id, p.client_secret) : encryption.encrypt ? encryptString(r.id, p.client_secret, encryption) : p.client_secret
}
const named = (k: Call): string => {
  const [identifier] = k.params
  if (!identifier.startsWith('custom:')) throw invalid(`identifier must start with 'custom:' prefix, e.g. 'custom:${identifier}'`)
  return identifier
}
async function load(k: Call): Promise<Row> {
  const r = await customProviderRow(k.pool, named(k)).catch(orFail('Error retrieving custom OAuth provider'))
  if (!r) throw notFound('custom_provider_not_found', 'Custom OAuth provider not found')
  return r
}

export async function listCustom(k: Call): Promise<Response> {
  const type = k.url.searchParams.get('type')
  if (type && type !== 'oauth2' && type !== 'oidc') throw invalid("type must be either 'oauth2' or 'oidc'")
  const found = await (type ? rows(k.pool, 'where provider_type = $1 order by created_at desc', [type]) : rows(k.pool, 'order by created_at desc')).catch(orFail('Error retrieving custom OAuth providers'))
  return json(200, { providers: found.map(providerJson) }, k.headers)
}
export const getCustom = async (k: Call): Promise<Response> => json(200, providerJson(await load(k)), k.headers)

export async function createCustom(k: Call): Promise<Response> {
  const p = await read(k)
  const type = p.provider_type
  if (type !== 'oauth2' && type !== 'oidc') throw invalid("provider_type must be either 'oauth2' or 'oidc'")
  const oidc = type === 'oidc'
  if (!p.identifier) throw invalid('identifier is required')
  if (!p.identifier.startsWith('custom:')) throw invalid(`identifier must start with 'custom:' prefix, e.g. 'custom:${p.identifier}'`)
  for (const field of ['name', 'client_id'] as const) if (!p[field]) throw invalid(`${field} is required`)
  if (oidc && !p.issuer) throw invalid('issuer is required for OIDC providers')
  if (!oidc) for (const field of ['authorization_url', 'token_url', 'userinfo_url'] as const) if (!p[field]) throw invalid(`${field} is required for OAuth2 providers`)
  const method = checkClientAuth(k, p, type)
  checkMaps(p)
  const { maxProviders } = k.c.customOAuth
  if (maxProviders > 0) {
    const { rows: [{ n }] } = await k.pool.query<{ n: number }>('select count(*)::int as n from auth.custom_oauth_providers').catch(orFail('Error checking provider quota'))
    if (n >= maxProviders) throw badRequest('over_custom_provider_quota', 'Maximum number of custom OAuth/OIDC providers reached')
  }
  await checkUrls(k, ...(oidc ? [p.issuer, p.discovery_url] : [p.authorization_url, p.token_url, p.userinfo_url, p.jwks_uri]))
  if (await customProviderRow(k.pool, p.identifier).catch(orFail('Error checking for existing provider'))) throw badRequest('conflict', 'A custom OAuth provider with this identifier already exists')
  const now = new Date()
  const r: Row = {
    id: uuid(), provider_type: type, identifier: p.identifier, name: p.name, client_id: p.client_id, client_secret: '', acceptable_client_ids: p.acceptable_client_ids ?? [],
    scopes: oidc ? withOpenId(p.scopes ?? []) : (p.scopes ?? []), pkce_enabled: p.pkce_enabled ?? true, attribute_mapping: p.attribute_mapping ?? {}, custom_claims_allowlist: p.custom_claims_allowlist ?? [],
    authorization_params: p.authorization_params ?? {}, enabled: p.enabled ?? true, email_optional: p.email_optional ?? false, client_auth_method: method, client_assertion_audience: null,
    issuer: oidc ? p.issuer : null, discovery_url: oidc ? p.discovery_url : null, skip_nonce_check: oidc && (p.skip_nonce_check ?? false), cached_discovery: null, discovery_cached_at: null,
    authorization_url: oidc ? null : p.authorization_url, token_url: oidc ? null : p.token_url, userinfo_url: oidc ? null : p.userinfo_url, jwks_uri: oidc ? null : p.jwks_uri, created_at: now, updated_at: now,
  }
  setClientAuth(k, r, p, method)
  if (oidc) await describe(k, r)
  await save(k.pool, r).catch(orFail('Error creating custom OAuth provider'))
  return json(201, providerJson(r), k.headers)
}

export async function updateCustom(k: Call): Promise<Response> {
  named(k)
  const p = await read(k)
  checkMaps(p)
  const r = await load(k)
  const oidc = r.provider_type === 'oidc'
  const before = r.issuer
  const method = checkClientAuth(k, p, r.provider_type, r)
  for (const field of ['name', 'client_id'] as const) if (p[field]) r[field] = p[field]
  for (const field of ['acceptable_client_ids', 'custom_claims_allowlist'] as const) if (p[field]) r[field] = p[field]
  for (const field of ['attribute_mapping', 'authorization_params'] as const) r[field] = p[field] ?? r[field] ?? {}
  for (const field of ['pkce_enabled', 'enabled', 'email_optional'] as const) if (p[field] !== null) r[field] = p[field]
  if (p.scopes) r.scopes = oidc ? withOpenId(p.scopes) : p.scopes
  const places = oidc ? (['issuer', 'discovery_url'] as const) : (['authorization_url', 'token_url', 'userinfo_url', 'jwks_uri'] as const)
  for (const field of places) {
    const url = p[field]
    if (!url) continue
    await checkUrls(k, url)
    r[field] = url
  }
  if (oidc && p.skip_nonce_check !== null) r.skip_nonce_check = p.skip_nonce_check
  setClientAuth(k, r, p, method)
  const moved = oidc && (!!p.issuer || p.discovery_url !== null)
  if (moved) await describe(k, r)
  await save(k.pool, r).catch(orFail('Error updating custom OAuth provider'))
  if (before && before !== r.issuer) k.shared.issuers.forget(before)
  if (moved) k.shared.issuers.forget(r.issuer!)
  return json(200, providerJson(r), k.headers)
}

export async function removeCustom(k: Call): Promise<Response> {
  const { rows: gone } = await k.pool.query<{ issuer: string | null }>('delete from auth.custom_oauth_providers where identifier = $1 returning issuer', [named(k)]).catch((e: unknown): never => {
    throw e instanceof HttpError ? e : internal('Error deleting custom OAuth provider').because(e)
  })
  if (gone.length === 0) throw notFound('custom_provider_not_found', 'Custom OAuth provider not found')
  if (gone[0].issuer) k.shared.issuers.forget(gone[0].issuer)
  return new Response(null, { status: 204, headers: k.headers })
}
