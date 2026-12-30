/** The auth server: which endpoint answers what, and what has to be true before it does. */
import type { Database } from '../../db/database.js'
import * as admin from './admin.js'
import { Call, Shared } from './api.js'
import type { Config, LimitName } from './config.js'
import * as custom from './custom-providers.js'
import { badRequest, errorResponse, HttpError, internal, json, notFound } from './errors.js'
import { authorize, callback, idTokenGrant, linkIdentity } from './external.js'
import { publicJwk } from '../signing.js'
import * as mfa from './mfa.js'
import * as oauth from './oauth-server.js'
import * as saml from './saml.js'
import * as passkeys from './security-keys.js'
import { invite, magicLinkRoute, otp, recover, resend, signupRoute } from './signup.js'
import { passwordGrant, pkceGrant, refreshGrant, type Grant } from './token.js'
import * as user from './user.js'
import { verifyGet, verifyPost } from './verify.js'
import { web3Grant } from './web3.js'

type Handler = (k: Call) => Promise<Response>
type Check = (k: Call) => void | Promise<void>
interface Route { method: string; path: string[]; checks: Check[]; run: Handler }

const VERSION = 'v2.200.0'

// ── what has to be true ──
const signedIn: Check = (k) => k.authenticate()
const isAdmin: Check = (k) => k.authenticateAdmin()
const notAnonymous: Check = (k) => k.requireNotAnonymous()
const limited = (name: LimitName): Check => (k) => k.limit(name)
const enabled = (on: (c: Config) => boolean, code: string, message: string): Check => (k) => {
  if (!on(k.c)) throw notFound(code, message)
}
const manualLinking = enabled((c) => c.security.manualLinking, 'manual_linking_disabled', 'Manual linking is disabled')
const passkeysOn = enabled((c) => c.passkeys.enabled, 'passkey_disabled', 'Passkeys are disabled')
const oauthOn = enabled((c) => c.oauthServer.enabled, 'feature_disabled', 'OAuth server is disabled')
const customOn = enabled((c) => c.customOAuth.enabled, 'feature_disabled', 'Custom OAuth providers are disabled')
const samlOn = enabled((c) => c.saml.enabled, 'saml_provider_disabled', 'SAML 2.0 is disabled')
const emailOn: Check = (k) => {
  if (!k.c.external.email.enabled) throw badRequest('email_provider_disabled', 'Email logins are disabled')
}
const theUser: Check = (k) => admin.loadUser(k, k.params[0])
const theFactor = (i: number): Check => (k) => mfa.loadFactor(k, k.params[i])

const VERIFIERS: Record<string, string> = { hcaptcha: 'https://hcaptcha.com/siteverify', turnstile: 'https://challenges.cloudflare.com/turnstile/v0/siteverify' }
const captcha: Check = async (k) => {
  const { captcha: rules } = k.c.security
  if (!rules.enabled) return
  if (await k.authenticateAdmin().then(() => true, () => false)) return
  // whatever that found out is not this endpoint's to know
  k.claims = k.user = k.session = k.admin = undefined
  if (k.url.pathname === '/token' && ['pkce', 'refresh_token', 'id_token'].includes(await k.form('grant_type'))) return
  const { gotrue_meta_security: security } = await k.body({ gotrue_meta_security: 'object' })
  const token = typeof security?.captcha_token === 'string' ? security.captcha_token.trim() : ''
  if (!token) throw badRequest('captcha_failed', 'captcha protection: request disallowed (no captcha_token found)')
  let answer: { success?: boolean; 'error-codes'?: string[] }
  try {
    const url = VERIFIERS[rules.provider]
    if (!url) throw new Error(`captcha Provider ${JSON.stringify(rules.provider)} could not be found`)
    const body = new URLSearchParams({ secret: rules.secret.trim(), response: token, remoteip: k.ip })
    answer = (await (await fetch(url, { method: 'POST', body, signal: AbortSignal.timeout(rules.timeout * 1000) })).json()) as typeof answer
  } catch (e) {
    throw internal('captcha verification process failed').because(e)
  }
  if (!answer.success) throw badRequest('captcha_failed', `captcha protection: request disallowed (${(answer['error-codes'] ?? []).join(', ')})`)
}

// ── what stands on its own ──
const health: Handler = async (k) => json(200, { version: VERSION, name: 'GoTrue', description: 'GoTrue is a user registration and authentication API' }, k.headers)
const PROVIDERS = [
  'apple', 'azure', 'bitbucket', 'discord', 'facebook', 'snapchat', 'figma', 'fly', 'github', 'gitlab', 'google', 'keycloak', 'kakao', 'linkedin', 'linkedin_oidc', 'notion', 'spotify',
  'slack', 'slack_oidc', 'workos', 'twitch', 'twitter',
]
const settings: Handler = async (k) => {
  const { external, mailer, sms, saml: sso } = k.c
  const on = (name: string) => [name, Object.hasOwn(external.providers, name)]
  return json(
    200,
    {
      external: { anonymous_users: external.anonymous, ...Object.fromEntries(PROVIDERS.map(on)), email: external.email.enabled, phone: external.phone, ...Object.fromEntries([on('zoom')]) },
      disable_signup: k.c.disableSignup, mailer_autoconfirm: mailer.autoconfirm, phone_autoconfirm: sms.autoconfirm, sms_provider: sms.provider,
      saml_enabled: sso.enabled, saml_private_key_next_configured: !!sso.privateKeyNext, passkeys_enabled: k.c.passkeys.enabled,
    },
    k.headers
  )
}
const jwks: Handler = async (k) => {
  k.headers.set('Cache-Control', 'public, max-age=600')
  return json(200, { keys: k.c.jwt.keys.filter((key) => key.kty !== 'oct').map(publicJwk) }, k.headers)
}

// ── SCIM: what there is of it says that there is nothing yet ──
const scimOn = enabled((c) => c.experimental.scim, 'feature_disabled', 'SCIM server is disabled')
const scim = (k: Call, status: number, body: unknown): Response => {
  k.headers.set('Content-Type', 'application/scim+json')
  return new Response(JSON.stringify(body), { status, headers: k.headers })
}
const scimError = (k: Call, status: number, detail: string): Response => scim(k, status, { schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], detail, status: String(status) })
const scimList: Handler = async (k) =>
  k.url.searchParams.has('filter')
    ? scimError(k, 403, 'Filtering is not supported on this endpoint')
    : scim(k, 200, { schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'], totalResults: 0, startIndex: 1, itemsPerPage: 0, Resources: [] })
const scimConfig: Handler = async (k) => {
  const no = { supported: false }
  return scim(k, 200, {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'], patch: no, bulk: { ...no, maxOperations: 0, maxPayloadSize: 0 }, filter: { ...no, maxResults: 0 }, changePassword: no, sort: no, etag: no,
    authenticationSchemes: [
      { type: 'oauthbearertoken', name: 'OAuth Bearer Token', description: 'Authentication scheme using the OAuth Bearer Token Standard', specUri: 'http://www.rfc-editor.org/info/rfc6750', primary: true },
    ],
    meta: { resourceType: 'ServiceProviderConfig', location: `${k.c.externalUrl.replace(/\/+$/, '')}/scim/v2/ServiceProviderConfig` },
  })
}

const GRANTS: Record<string, Grant> = { password: passwordGrant, refresh_token: refreshGrant, pkce: pkceGrant, id_token: idTokenGrant, web3: web3Grant }
const token: Handler = async (k) => {
  const type = await k.form('grant_type')
  const run = Object.hasOwn(GRANTS, type) ? GRANTS[type] : null
  if (!run) throw badRequest('invalid_credentials', 'unsupported_grant_type')
  k.limit(type === 'web3' ? 'web3' : 'token')
  return run(k)
}

// ── the endpoints ──
const route = (method: string, path: string, ...rest: [...Check[], Handler]): Route => ({ method, path: path.split('/').slice(1), checks: rest.slice(0, -1) as Check[], run: rest.at(-1) as Handler })
const ROUTES: Route[] = [
  route('GET', '/health', health),
  route('GET', '/.well-known/jwks.json', jwks),
  route('GET', '/.well-known/openid-configuration', oauth.describeServer),
  route('GET', '/.well-known/oauth-authorization-server', oauthOn, oauth.describeServer),
  route('GET', '/callback', callback),
  route('POST', '/callback', callback),
  route('GET', '/settings', settings),
  route('GET', '/authorize', authorize),
  route('POST', '/invite', isAdmin, invite),
  route('POST', '/signup', captcha, signupRoute),
  route('POST', '/recover', limited('recover'), captcha, emailOn, recover),
  route('POST', '/resend', limited('resend'), captcha, resend),
  route('POST', '/magiclink', limited('magiclink'), captcha, magicLinkRoute),
  route('POST', '/otp', limited('otp'), captcha, otp),
  route('POST', '/token', captcha, token),
  route('GET', '/verify', limited('verify'), verifyGet),
  route('POST', '/verify', limited('verify'), verifyPost),
  route('POST', '/logout', signedIn, user.logout),
  route('GET', '/reauthenticate', signedIn, user.reauthenticate),
  route('GET', '/user', (k) => k.authenticate(true), user.getUser),
  route('PUT', '/user', signedIn, limited('user'), user.updateUser),
  route('GET', '/user/identities/authorize', signedIn, manualLinking, linkIdentity),
  route('GET', '/user/oauth/grants', signedIn, oauthOn, oauth.listGrants),
  route('DELETE', '/user/oauth/grants', signedIn, oauthOn, oauth.revokeGrant),
  route('DELETE', '/user/identities/:id', signedIn, manualLinking, user.deleteIdentity),
  route('POST', '/factors', signedIn, notAnonymous, mfa.enroll),
  route('GET', '/factors/recovery-codes', signedIn, notAnonymous, mfa.codesStatus),
  route('POST', '/factors/recovery-codes', signedIn, notAnonymous, mfa.codesGenerate),
  route('DELETE', '/factors/recovery-codes', signedIn, notAnonymous, mfa.codesDelete),
  route('POST', '/factors/recovery-codes/verify', signedIn, notAnonymous, limited('factorVerify'), mfa.codesVerify),
  route('POST', '/factors/recovery-codes/regenerate', signedIn, notAnonymous, mfa.codesRegenerate),
  route('POST', '/factors/:id/verify', signedIn, notAnonymous, theFactor(0), limited('factorVerify'), mfa.verify),
  route('POST', '/factors/:id/challenge', signedIn, notAnonymous, theFactor(0), limited('factorChallenge'), mfa.challenge),
  route('DELETE', '/factors/:id', signedIn, notAnonymous, theFactor(0), mfa.unenroll),
  route('POST', '/passkeys/authentication/options', passkeysOn, limited('passkey'), captcha, passkeys.authenticationOptions),
  route('POST', '/passkeys/authentication/verify', passkeysOn, passkeys.authenticationVerify),
  route('POST', '/passkeys/registration/options', passkeysOn, signedIn, notAnonymous, passkeys.registrationOptions),
  route('POST', '/passkeys/registration/verify', passkeysOn, signedIn, notAnonymous, passkeys.registrationVerify),
  route('GET', '/passkeys', passkeysOn, signedIn, passkeys.list),
  route('PATCH', '/passkeys/:id', passkeysOn, signedIn, passkeys.rename),
  route('DELETE', '/passkeys/:id', passkeysOn, signedIn, passkeys.remove),
  route('GET', '/admin/audit', isAdmin, admin.auditLog),
  route('GET', '/admin/users', isAdmin, admin.listUsers),
  route('POST', '/admin/users', isAdmin, admin.createNewUser),
  route('GET', '/admin/users/:id', isAdmin, theUser, admin.getUser),
  route('PUT', '/admin/users/:id', isAdmin, theUser, admin.updateUser),
  route('DELETE', '/admin/users/:id', isAdmin, theUser, admin.deleteUser),
  route('GET', '/admin/users/:id/factors', isAdmin, theUser, admin.listFactors),
  route('PUT', '/admin/users/:id/factors/:factor', isAdmin, theUser, theFactor(1), admin.updateFactor),
  route('DELETE', '/admin/users/:id/factors/:factor', isAdmin, theUser, theFactor(1), admin.removeFactor),
  route('GET', '/admin/users/:id/passkeys', isAdmin, theUser, passkeys.list),
  route('DELETE', '/admin/users/:id/passkeys/:passkey', isAdmin, theUser, passkeys.adminRemove),
  // (Bunbase's own: all that is held about someone, and the older name of /invite)
  route('GET', '/admin/users/:id/export', isAdmin, theUser, admin.exportUser),
  route('POST', '/admin/invite', isAdmin, invite),
  route('POST', '/admin/generate_link', isAdmin, admin.generateLink),
  route('POST', '/admin/oauth/clients', isAdmin, oauthOn, oauth.registerClient),
  route('GET', '/admin/oauth/clients', isAdmin, oauthOn, oauth.listClients),
  route('GET', '/admin/oauth/clients/:id', isAdmin, oauthOn, oauth.getClient),
  route('PUT', '/admin/oauth/clients/:id', isAdmin, oauthOn, oauth.updateClient),
  route('DELETE', '/admin/oauth/clients/:id', isAdmin, oauthOn, oauth.deleteClient),
  route('POST', '/admin/oauth/clients/:id/regenerate_secret', isAdmin, oauthOn, oauth.regenerateSecret),
  route('GET', '/admin/custom-providers', isAdmin, customOn, custom.listCustom),
  route('POST', '/admin/custom-providers', isAdmin, customOn, custom.createCustom),
  route('GET', '/admin/custom-providers/:id', isAdmin, customOn, custom.getCustom),
  route('PUT', '/admin/custom-providers/:id', isAdmin, customOn, custom.updateCustom),
  route('DELETE', '/admin/custom-providers/:id', isAdmin, customOn, custom.removeCustom),
  route('GET', '/admin/sso/providers', isAdmin, saml.listProviders),
  route('POST', '/admin/sso/providers', isAdmin, saml.createProvider),
  route('GET', '/admin/sso/providers/:id', isAdmin, saml.getProvider),
  route('PUT', '/admin/sso/providers/:id', isAdmin, saml.updateProvider),
  route('DELETE', '/admin/sso/providers/:id', isAdmin, saml.deleteProvider),
  route('POST', '/sso', samlOn, limited('sso'), captcha, saml.signOn),
  route('GET', '/sso/saml/metadata', samlOn, saml.metadata),
  route('POST', '/sso/saml/acs', samlOn, limited('samlAssertion'), saml.acs),
  route('GET', '/sso/:id/saml/metadata', samlOn, saml.metadata),
  route('POST', '/sso/:id/saml/acs', samlOn, limited('samlAssertion'), saml.acs),
  route('GET', '/scim/v2/ServiceProviderConfig', scimOn, scimConfig),
  route('GET', '/scim/v2/ResourceTypes', scimOn, scimList),
  route('GET', '/scim/v2/Schemas', scimOn, scimList),
  route('POST', '/oauth/clients/register', oauthOn, limited('oauthRegister'), oauth.registerDynamic),
  route('POST', '/oauth/token', oauthOn, oauth.clientToken),
  route('GET', '/oauth/userinfo', oauthOn, (k) => k.authenticate(true), oauth.userInfo),
  route('GET', '/oauth/authorize', oauthOn, oauth.authorizeClient),
  route('GET', '/oauth/authorizations/:id', oauthOn, signedIn, oauth.getAuthorization),
  route('POST', '/oauth/authorizations/:id/consent', oauthOn, signedIn, oauth.decideConsent),
]

/** @returns what a path holds in its variable places, or null when it is another path */
function match(pattern: string[], path: string[]): string[] | null {
  if (pattern.length !== path.length) return null
  const params: string[] = []
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i].startsWith(':') && path[i]) params.push(path[i])
    else if (pattern[i] !== path[i]) return null
  }
  return params
}

export class AuthServer {
  constructor(private readonly db: Database, readonly config: Config, private readonly now: () => Date = () => new Date(), readonly shared = new Shared()) {}

  /** @param url the address as the auth server knows it (`/token`, not `/auth/v1/token`), where the request's own is another */
  async handle(req: Request, peer = '', url?: URL): Promise<Response> {
    const { promise: late, resolve } = Promise.withResolvers<Response>()
    const timer = setTimeout(() => resolve(errorResponse(new HttpError(504, 'request_timeout', 'Processing this request timed out, please retry after a moment.'), req)), this.config.maxRequestDuration * 1000)
    return Promise.race([this.answer(req, peer, url), late]).finally(() => clearTimeout(timer))
  }
  private async answer(req: Request, peer: string, url?: URL): Promise<Response> {
    const k = new Call(this.db, this.config, req, this.shared, this.now, peer, url)
    try {
      const path = k.url.pathname.replace(/(.)\/$/, '$1').split('/').slice(1)
      const allow = new Headers()
      // (fixed paths come before those with variables in the table)
      for (const r of ROUTES) {
        const params = match(r.path, path)
        if (!params) continue
        if (r.method !== req.method) {
          allow.append('Allow', r.method)
          continue
        }
        k.params = params
        for (const check of r.checks) await check(k)
        return await r.run(k)
      }
      if (allow.has('Allow')) return new Response(null, { status: 405, headers: allow })
      if (path[0] === 'scim' && path[1] === 'v2') {
        await scimOn(k)
        return scimError(k, 404, 'Endpoint or resource does not exist')
      }
      return new Response('404 page not found\n', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' } })
    } catch (e) {
      if (!(e instanceof HttpError) || e.status >= 500) {
        const cause = e instanceof HttpError ? e.internal : undefined
        console.error(`[bunbase] auth: ${req.method} ${k.url.pathname}:`, e instanceof HttpError ? e.message : e, ...(cause ? [cause] : []))
      }
      return errorResponse(e, req, k.headers)
    }
  }
}
