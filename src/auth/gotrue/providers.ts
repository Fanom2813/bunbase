/** The services people can sign in with: where each one asks, answers, and how it describes someone. */
import { randomBytes } from '../../crypto.js'
import type { ProviderConfig } from './config.js'
import { goEscape, goQuery } from './json.js'
import type { Json } from './models.js'
import { claims, get, isAzureCiamIssuer, isAzureIssuer, claimedIssuer, ISSUERS, TIMEOUT, verifyIdToken, type Email, type Issuers, type Profile } from './oidc.js'

/** What the flow itself decides; an app's own parameters are passed on. */
export const RESERVED = ['client_id', 'client_secret', 'redirect_uri', 'response_type', 'state', 'code_challenge', 'code_challenge_method', 'code_verifier', 'nonce']

export interface Token { accessToken: string; refreshToken: string; type: string; extra: Json }
export interface Provider {
  /** proves with a code verifier that who asked is who trades the code in */
  pkce: boolean
  authUrl(state: string, params: Record<string, string>): string | Promise<string>
  exchange(code: string, params: Record<string, string>): Promise<Token>
  profile(t: Token): Promise<Profile>
}
/** What an OAuth 2.0 service needs to be told. */
export interface Client { id: string; secret: string; redirectUri: string; scopes: string[]; authUrl: string; tokenUrl: string; inParams?: boolean; fetch?: typeof fetch }

export class TokenRefused extends Error {
  constructor(message: string, readonly code: string) {
    super(message)
  }
}
export function authUrl(c: Client, state: string, params: Record<string, string>): string {
  const q: Record<string, string> = {
    response_type: 'code', client_id: c.id, ...(c.redirectUri ? { redirect_uri: c.redirectUri } : {}), ...(c.scopes.length > 0 ? { scope: c.scopes.join(' ') } : {}), ...(state ? { state } : {}), ...params,
  }
  return `${c.authUrl}${c.authUrl.includes('?') ? '&' : '?'}${goQuery(Object.entries(q))}`
}
/** Trades a code for a token. Services want the client's secret in one of two places, and don't say which. */
export async function exchange(c: Client, code: string, params: Record<string, string>): Promise<Token> {
  const form = { grant_type: 'authorization_code', code, ...(c.redirectUri ? { redirect_uri: c.redirectUri } : {}), ...params }
  const attempt = async (inHeader: boolean): Promise<Token> => {
    const res = await (c.fetch ?? fetch)(c.tokenUrl, {
      method: 'POST', signal: AbortSignal.timeout(TIMEOUT), body: goQuery(Object.entries(inHeader ? form : { ...form, client_id: c.id, ...(c.secret ? { client_secret: c.secret } : {}) })),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(inHeader ? { Authorization: `Basic ${Buffer.from(`${goEscape(c.id)}:${goEscape(c.secret)}`).toString('base64')}` } : {}) },
    })
    const body = await res.text()
    let extra: Json = {}
    if (/^(application\/x-www-form-urlencoded|text\/plain)\b/i.test(res.headers.get('content-type') ?? '')) extra = Object.fromEntries(new URLSearchParams(body))
    else
      try {
        extra = JSON.parse(body) as Json
      } catch (e) {
        if (res.ok) throw new Error(`oauth2: cannot parse json: ${(e as Error).message}`)
      }
    if (!res.ok || extra.error) throw new TokenRefused(`oauth2: ${extra.error ? JSON.stringify(extra.error) : `cannot fetch token: ${res.status}`} ${extra.error_description ?? body.slice(0, 500)}`, String(extra.error ?? ''))
    if (!extra.access_token) throw new Error('oauth2: server response missing access_token')
    return { accessToken: String(extra.access_token), refreshToken: String(extra.refresh_token ?? ''), type: String(extra.token_type ?? ''), extra }
  }
  if (c.inParams) return attempt(false)
  return attempt(true).catch(() => attempt(false))
}
const SCHEMES: Record<string, string> = { '': 'Bearer', bearer: 'Bearer', mac: 'MAC', basic: 'Basic' }
export async function ask<T>(url: string, t: Token, headers: Record<string, string> = {}, how?: typeof fetch): Promise<T> {
  const res = await get(url, { Authorization: `${SCHEMES[t.type.toLowerCase()] ?? t.type} ${t.accessToken}`, ...headers }, how)
  const body = await res.text()
  if (!res.ok) throw new Error(`${res.status}: ${body.slice(0, 500)}`)
  // (as Go reads a body: its first value, whatever comes after it)
  const { values, error } = Bun.JSONL.parseChunk(body)
  if (values.length === 0) throw error ?? new Error('unexpected end of JSON input')
  return values[0] as T
}

interface Asked { ask: <T>(url: string, t: Token, headers?: Record<string, string>) => Promise<T>; base: { auth: string; token: string; api: string }; token: Token; client: Client; config: ProviderConfig; issuers: Issuers }
interface Service {
  hosts: { auth: string; token?: string; api?: string }
  /** paths after the hosts */
  auth: string
  token: string
  scopes?: string[]
  pkce?: boolean
  inParams?: boolean
  /** (these ignore the scopes an app asks for) */
  fixedScopes?: boolean
  /** an OpenID Connect issuer that is asked where things are, instead of `auth` and `token` */
  discover?: string
  profile(a: Asked): Promise<Profile>
}
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const primary = (email: unknown, verified = true): Email[] => (str(email) ? [{ email: str(email), verified, primary: true }] : [])
const idToken = (t: Token): string | undefined => (typeof t.extra.id_token === 'string' ? t.extra.id_token : undefined)
const byIdToken = (issuer: string, missing?: string) => async ({ token, client, issuers }: Asked): Promise<Profile> => {
  const id = idToken(token)
  if (!token.accessToken || id === undefined) {
    if (missing) throw new Error(missing)
    return { emails: [], claims: claims({}) }
  }
  return (await verifyIdToken(await issuers.get(issuer), id, { clientId: client.id, accessToken: token.accessToken, anyIssuer: issuer === ISSUERS.apple })).profile
}
const GOOGLE_USERINFO = 'https://www.googleapis.com/userinfo/v2/me'

const SERVICES: Record<string, Service> = {
  apple: { hosts: { auth: '' }, auth: '', token: '', discover: ISSUERS.apple, scopes: ['email', 'name'], fixedScopes: true, profile: byIdToken(ISSUERS.apple) },
  azure: {
    hosts: { auth: 'login.microsoftonline.com/common' }, auth: '/oauth2/v2.0/authorize', token: '/oauth2/v2.0/token', scopes: ['openid'],
    async profile({ ask, base, token, client, config, issuers }) {
      const id = idToken(token)
      if (id === undefined) throw new Error('azure: no OIDC ID token present in response')
      const issuer = claimedIssuer(id, 'azure')
      let expected = config.url ? `${base.auth}/v2.0` : ''
      if ((!isAzureIssuer(expected) && !isAzureCiamIssuer(expected)) || /^https:\/\/login\.microsoftonline\.com\/(common|organizations)\/v2\.0$/.test(expected)) expected = ''
      // (the token names the issuer whose keys it is checked with: no other than Microsoft's may do that)
      if (!isAzureIssuer(issuer) && !isAzureCiamIssuer(issuer)) throw new Error(`azure: ID token issuer not valid ${JSON.stringify(issuer)}`)
      if (expected && issuer !== expected) throw new Error(`azure: ID token issuer ${JSON.stringify(issuer)} does not match expected issuer ${JSON.stringify(expected)}`)
      return (await verifyIdToken(await issuers.get(issuer), id, { clientId: client.id, accessToken: token.accessToken })).profile
    },
  },
  bitbucket: {
    hosts: { auth: 'bitbucket.org', api: 'api.bitbucket.org' }, auth: '/site/oauth2/authorize', token: '/site/oauth2/access_token', scopes: ['account', 'email'], fixedScopes: true,
    async profile({ ask, base, token }) {
      const api = `${base.api}/2.0`
      const u = await ask<Json & { avatar?: { href?: string } }>(`${api}/user`, token)
      const { values } = await ask<{ values?: Json[] }>(`${api}/user/emails`, token)
      const picture = u.avatar?.href
      return {
        emails: (values ?? []).filter((e) => e.email).map((e) => ({ email: str(e.email), verified: e.is_confirmed === true, primary: e.is_primary === true })),
        claims: claims({ iss: api, sub: u.uuid, name: u.display_name, picture, avatar_url: picture, full_name: u.display_name, provider_id: u.uuid }),
      }
    },
  },
  discord: {
    hosts: { auth: 'discord.com' }, auth: '/api/oauth2/authorize', token: '/api/oauth2/token', scopes: ['email', 'identify'],
    async profile({ ask, base, token }) {
      const u = await ask<Json>(`${base.api}/api/users/@me`, token)
      const avatar = str(u.avatar)
      if (!avatar && !/^[+-]?\d+$/.test(str(u.discriminator))) throw new Error(`strconv.Atoi: parsing ${JSON.stringify(str(u.discriminator))}: invalid syntax`)
      const picture = avatar
        ? `https://cdn.discordapp.com/avatars/${str(u.id)}/${avatar}.${avatar.startsWith('a_') ? 'gif' : 'png'}`
        : `https://cdn.discordapp.com/embed/avatars/${Number(u.discriminator) % 5}.png`
      return {
        emails: primary(u.email, u.verified === true),
        claims: claims({ iss: `${base.api}/api`, sub: u.id, name: `${str(u.username)}#${str(u.discriminator)}`, picture, avatar_url: picture, full_name: u.username, provider_id: u.id }, { global_name: str(u.global_name) }),
      }
    },
  },
  facebook: {
    hosts: { auth: 'www.facebook.com', token: 'graph.facebook.com', api: 'graph.facebook.com' }, auth: '/dialog/oauth', token: '/oauth/access_token', scopes: ['email'],
    async profile({ ask, base, token, client }) {
      const url = `${base.api}/me?fields=email,first_name,last_name,name,picture`
      const u = await ask<Json & { picture?: { data?: { url?: string } } }>(`${url}&appsecret_proof=${new Bun.CryptoHasher('sha256', client.secret).update(token.accessToken).digest('hex')}`, token)
      const name = `${str(u.first_name)} ${str(u.last_name)}`.trim()
      const picture = u.picture?.data?.url
      return { emails: primary(u.email), claims: claims({ iss: url, sub: u.id, name, nickname: u.name, picture, slug: u.name, avatar_url: picture, full_name: name, provider_id: u.id }) }
    },
  },
  figma: {
    hosts: { auth: 'www.figma.com', token: 'api.figma.com', api: 'api.figma.com' }, auth: '/oauth', token: '/v1/oauth/token', scopes: ['current_user:read'],
    async profile({ ask, base, token }) {
      const u = await ask<Json>(`${base.api}/v1/me`, token)
      return { emails: primary(u.email), claims: claims({ iss: base.api, sub: u.id, name: u.handle, email: u.email, email_verified: true, avatar_url: u.img_url, full_name: u.handle, provider_id: u.id }) }
    },
  },
  fly: {
    hosts: { auth: 'api.fly.io' }, auth: '/oauth/authorize', token: '/oauth/token', scopes: ['read'],
    async profile({ ask, base, token }) {
      const u = await ask<Json>(`${base.api}/oauth/token/info`, token)
      return {
        emails: primary(u.email),
        claims: claims({ iss: base.api, sub: u.user_id, full_name: u.user_name, email: u.email, email_verified: true, provider_id: u.user_id }, {
          resource_owner_id: str(u.resource_owner_id), organizations: u.organizations ?? null, application: u.application ?? null, scope: u.scope ?? null, created_at: u.created_at ?? 0,
        }),
      }
    },
  },
  github: {
    hosts: { auth: 'github.com', api: 'api.github.com' }, auth: '/login/oauth/authorize', token: '/login/oauth/access_token', scopes: ['user:email'],
    async profile({ ask, base, token }) {
      const api = base.api.endsWith('api.github.com') ? base.api : `${base.api}/api/v3`
      const u = await ask<Json>(`${api}/user`, token)
      const emails = await ask<Json[] | null>(`${api}/user/emails`, token)
      const id = String(u.id ?? 0)
      return {
        emails: (emails ?? []).filter((e) => e.email).map((e) => ({ email: str(e.email), verified: e.verified === true, primary: e.primary === true })),
        claims: claims({ iss: api, sub: id, name: u.name, preferred_username: u.login, avatar_url: u.avatar_url, full_name: u.name, provider_id: id, user_name: u.login }),
      }
    },
  },
  gitlab: {
    hosts: { auth: 'gitlab.com' }, auth: '/oauth/authorize', token: '/oauth/token', scopes: ['read_user'],
    async profile({ ask, base, token }) {
      const u = await ask<Json>(`${base.api}/api/v4/user`, token)
      const others = await ask<Json[] | null>(`${base.api}/api/v4/user/emails`, token)
      const id = String(u.id ?? 0)
      return {
        emails: [...(others ?? []).filter((e) => e.email).map((e) => ({ email: str(e.email), verified: false, primary: false })), ...primary(u.email, !!u.confirmed_at)],
        claims: claims({ iss: base.api, sub: id, name: u.name, picture: u.avatar_url, avatar_url: u.avatar_url, full_name: u.name, provider_id: id }),
      }
    },
  },
  google: {
    hosts: { auth: '' }, auth: '', token: '', discover: ISSUERS.google, scopes: ['email', 'profile'],
    async profile(a) {
      if (idToken(a.token) !== undefined) return byIdToken(ISSUERS.google)(a)
      const u = await a.ask<Json>(GOOGLE_USERINFO, a.token)
      const verified = u.verified_email === true || u.email_verified === true
      return {
        emails: primary(u.email, verified),
        claims: claims({ iss: GOOGLE_USERINFO, sub: u.id, name: u.name, picture: u.picture, email: u.email, email_verified: verified, avatar_url: u.picture, full_name: u.name, provider_id: u.id }),
      }
    },
  },
  kakao: {
    hosts: { auth: 'kauth.kakao.com', api: 'kapi.kakao.com' }, auth: '/oauth/authorize', token: '/oauth/token', inParams: true, scopes: ['account_email', 'profile_image', 'profile_nickname'],
    async profile({ ask, base, token }) {
      const u = await ask<{ id?: number; kakao_account?: Json & { profile?: Json } }>(`${base.api}/v2/user/me`, token)
      const a = u.kakao_account ?? {}
      const name = a.profile?.nickname
      const id = String(u.id ?? 0)
      return {
        emails: primary(a.email, a.is_email_verified === true && a.is_email_valid === true),
        claims: claims({ iss: base.api, sub: id, name, preferred_username: name, avatar_url: a.profile?.profile_image_url, full_name: name, provider_id: id, user_name: name }),
      }
    },
  },
  keycloak: {
    hosts: { auth: '' }, auth: '/protocol/openid-connect/auth', token: '/protocol/openid-connect/token', scopes: ['profile', 'email'],
    async profile({ ask, base, token }) {
      const { name, sub, email, email_verified, ...custom } = await ask<Json>(`${base.api}/protocol/openid-connect/userinfo`, token)
      return { emails: primary(email, email_verified === true), claims: claims({ iss: base.api, sub: str(sub), name: str(name), email: str(email), email_verified, full_name: str(name), provider_id: str(sub) }, custom) }
    },
  },
  linkedin: {
    hosts: { auth: 'api.linkedin.com' }, auth: '/oauth/v2/authorization', token: '/oauth/v2/accessToken', scopes: ['r_emailaddress', 'r_liteprofile'],
    async profile({ ask, base, token }) {
      interface Name { localized?: Record<string, string>; preferredLocale?: { country?: string; language?: string } }
      interface Picture { 'displayImage~'?: { elements?: { identifiers?: { identifier?: string }[] }[] } }
      const u = await ask<{ id?: string; firstName?: Name; lastName?: Name; profilePicture?: Picture }>(`${base.api}/v2/me?projection=(id,firstName,lastName,profilePicture(displayImage~:playableStreams))`, token)
      const e = await ask<{ elements?: { 'handle~'?: { emailAddress?: string } }[] }>(`${base.api}/v2/emailAddress?q=members&projection=(elements*(handle~))`, token)
      const inTheirs = (n?: Name): string => n?.localized?.[`${n.preferredLocale?.language}_${n.preferredLocale?.country}`] ?? ''
      const name = `${inTheirs(u.firstName)} ${inTheirs(u.lastName)}`.trim()
      const email = e.elements?.[0]?.['handle~']?.emailAddress
      const picture = u.profilePicture?.['displayImage~']?.elements?.[0]?.identifiers?.[0]?.identifier
      return { emails: primary(email), claims: claims({ iss: base.api, sub: u.id, name, picture, email, email_verified: true, avatar_url: picture, full_name: name, provider_id: u.id }) }
    },
  },
  linkedin_oidc: { hosts: { auth: 'api.linkedin.com' }, auth: '/oauth/v2/authorization', token: '/oauth/v2/accessToken', scopes: ['openid', 'email', 'profile'], profile: byIdToken(ISSUERS.linkedin) },
  notion: {
    hosts: { auth: 'api.notion.com' }, auth: '/v1/oauth/authorize', token: '/v1/oauth/token', fixedScopes: true,
    async profile({ ask, base, token }) {
      const u = await ask<{ bot?: { owner?: { user?: Json & { person?: Json } } } }>(`${base.api}/v1/users/me`, { ...token, type: '' }, { 'Notion-Version': '2021-08-16' })
      const p = u.bot?.owner?.user ?? {}
      return { emails: primary(p.person?.email), claims: claims({ iss: base.api, sub: p.id, name: p.name, picture: p.avatar_url, avatar_url: p.avatar_url, full_name: p.name, provider_id: p.id }) }
    },
  },
  snapchat: {
    hosts: { auth: 'accounts.snapchat.com', api: 'kit.snapchat.com' }, auth: '/accounts/oauth2/auth', token: '/accounts/oauth2/token',
    scopes: ['external_id', 'display_name', 'bitmoji.avatar'].map((s) => `https://auth.snapchat.com/oauth2/api/user.${s}`),
    async profile({ ask, base, token }) {
      const { data } = await ask<{ data?: { me?: Json & { bitmoji?: Json } } }>(`${base.api}/v1/me?${goQuery([['query', '{me { externalId displayName bitmoji { avatar id } email } }']])}`, token)
      const u = data?.me ?? {}
      const [name, picture] = [u.displayName, u.bitmoji?.avatar]
      return { emails: primary(u.email), claims: claims({ iss: ISSUERS.snapchat, sub: u.externalId, name, picture, slug: name, avatar_url: picture, full_name: name, provider_id: u.externalId }) }
    },
  },
  spotify: {
    hosts: { auth: 'accounts.spotify.com', api: 'api.spotify.com/v1' }, auth: '/authorize', token: '/api/token', scopes: ['user-read-email'],
    async profile({ ask, base, token }) {
      const u = await ask<Json & { images?: { url?: string; height?: number; width?: number }[] }>(`${base.api}/me`, token)
      const size = (i: { height?: number; width?: number }) => (i.height ?? 0) * (i.width ?? 0)
      const picture = (u.images ?? []).reduce<{ url?: string; height?: number; width?: number } | null>((best, i) => (best && size(i) <= size(best) ? best : i), null)?.url
      // (Spotify says itself that it doesn't check addresses)
      return { emails: primary(u.email, false), claims: claims({ iss: base.api, sub: u.id, name: u.display_name, picture, avatar_url: picture, full_name: u.display_name, provider_id: u.id }) }
    },
  },
  slack: { hosts: { auth: 'slack.com' }, auth: '/oauth/authorize', token: '/api/oauth.access', scopes: ['profile', 'email', 'openid'], profile: (a) => slack(a, true) },
  slack_oidc: { hosts: { auth: 'slack.com' }, auth: '/openid/connect/authorize', token: '/api/openid.connect.token', scopes: ['profile', 'email', 'openid'], profile: (a) => slack(a, false) },
  twitch: {
    hosts: { auth: 'id.twitch.tv', api: 'api.twitch.tv' }, auth: '/oauth2/authorize', token: '/oauth2/token', scopes: ['user:read:email'],
    async profile({ ask, base, token, client }) {
      const { data } = await ask<{ data?: Json[] }>(`${base.api}/helix/users`, { ...token, type: '' }, { 'Client-Id': client.id })
      const u = data?.[0]
      if (!u) throw new Error('unable to find user with twitch provider')
      return {
        emails: primary(u.email),
        claims: claims(
          { iss: base.api, sub: u.id, picture: u.profile_image_url, name: u.login, nickname: u.display_name, slug: u.display_name, avatar_url: u.profile_image_url, full_name: u.login, provider_id: u.id },
          { broadcaster_type: str(u.broadcaster_type), description: str(u.description), type: str(u.type), offline_image_url: str(u.offline_image_url), view_count: u.view_count ?? 0 }
        ),
      }
    },
  },
  vercel_marketplace: {
    hosts: { auth: 'api.vercel.com' }, auth: '/oauth/v2/authorization', token: '/oauth/v2/accessToken',
    profile: byIdToken(ISSUERS.vercel, 'vercel_marketplace: no OIDC ID token present in response'),
  },
  workos: {
    hosts: { auth: 'api.workos.com' }, auth: '/sso/authorize', token: '/sso/token', fixedScopes: true,
    async profile({ ask, base, token }) {
      const u = (token.extra.profile ?? {}) as Json
      const name = `${str(u.first_name)} ${str(u.last_name)}`.trim()
      return { emails: primary(u.email), claims: claims({ iss: base.api, sub: u.id, name, full_name: name, provider_id: u.id }, { connection_id: str(u.connection_id), organization_id: str(u.organization_id) }) }
    },
  },
  x: {
    hosts: { auth: 'x.com', token: 'api.x.com', api: 'api.x.com' }, auth: '/i/oauth2/authorize', token: '/2/oauth2/token', pkce: true, scopes: ['users.email', 'tweet.read', 'users.read', 'offline.access'],
    async profile({ ask, base, token }) {
      const { data: u = {} } = await ask<{ data?: Json }>(`${base.api}/2/users/me?user.fields=id,name,username,confirmed_email,profile_image_url,url,created_at`, token)
      const picture = u.profile_image_url
      return {
        emails: primary(u.confirmed_email),
        claims: claims(
          { iss: base.api, sub: u.id, name: u.name, preferred_username: u.username, picture, profile: `https://x.com/${str(u.username)}`, website: u.url, avatar_url: picture, full_name: u.name, provider_id: u.id, user_name: u.username },
          { created_at: str(u.created_at) }
        ),
      }
    },
  },
  zoom: {
    hosts: { auth: 'zoom.us', api: 'api.zoom.us' }, auth: '/oauth/authorize', token: '/oauth/token', fixedScopes: true,
    async profile({ ask, base, token }) {
      const u = await ask<Json>(`${base.api}/v2/users/me`, token)
      const name = `${str(u.first_name)} ${str(u.last_name)}`.trim()
      return {
        emails: primary(u.email, String(u.login_type ?? '') !== '100' || !!u.verified),
        claims: claims({ iss: `${base.api}/v2`, sub: u.id, name, picture: u.pic_url, avatar_url: u.pic_url, full_name: name, provider_id: u.id }),
      }
    },
  },
}
async function slack({ ask, base, token }: Asked, trusted: boolean): Promise<Profile> {
  const u = await ask<Json>(`${base.api}/api/openid.connect.userInfo`, token)
  const id = u['https://slack.com/user_id']
  return {
    emails: primary(u.email, trusted || u.email_verified === true),
    claims: claims({ iss: `${base.api}/api`, sub: id, name: u.name, picture: u.picture, avatar_url: u.picture, full_name: u.name, provider_id: id }, { 'https://slack.com/team_id': str(u['https://slack.com/team_id']) }),
  }
}

/** Twitter still speaks OAuth 1.0a: requests are signed, and it is asked for a token before anyone is sent there. */
export class Twitter {
  readonly host: string
  constructor(private readonly c: ProviderConfig) {
    this.host = hostOf(c.url, 'api.twitter.com')
  }
  private async signed(url: string, more: Record<string, string>, secret: string, query: Record<string, string> = {}): Promise<string> {
    const esc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
    const oauth: Record<string, string> = {
      oauth_consumer_key: this.c.clientIds[0], oauth_nonce: randomBytes(16).toHex(), oauth_signature_method: 'HMAC-SHA1', oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_version: '1.0', ...more,
    }
    const all = Object.entries({ ...oauth, ...query }).map(([k, v]) => [esc(k), esc(v)]).sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : 1))
    const base = ['GET', esc(url), esc(all.map(([k, v]) => `${k}=${v}`).join('&'))].join('&')
    oauth.oauth_signature = new Bun.CryptoHasher('sha1', `${esc(this.c.secret)}&${esc(secret)}`).update(base).digest('base64')
    const search = Object.entries(query).map(([k, v]) => `${esc(k)}=${esc(v)}`).join('&')
    const res = await get(search ? `${url}?${search}` : url, { Authorization: `OAuth ${Object.entries(oauth).map(([k, v]) => `${esc(k)}="${esc(v)}"`).join(',')}` }, this.c.fetch)
    if (!res.ok) throw new Error(`a ${res.status} error occurred with retrieving user from twitter`)
    return res.text()
  }
  async authUrl(state: string): Promise<string> {
    const answer = new URLSearchParams(await this.signed(`${this.host}/oauth/request_token`, { oauth_callback: `${this.c.redirectUri}?state=${state}` }, ''))
    return `${this.host}/oauth/authenticate?${goQuery([['oauth_token', answer.get('oauth_token') ?? '']])}`
  }
  async accessToken(token: string, verifier: string): Promise<{ token: string; secret: string }> {
    const answer = new URLSearchParams(await this.signed(`${this.host}/oauth/access_token`, { oauth_token: token, oauth_verifier: verifier }, ''))
    const got = { token: answer.get('oauth_token') ?? '', secret: answer.get('oauth_token_secret') ?? '' }
    if (!got.token || !got.secret) throw new Error('twitter: no access token in the answer')
    return got
  }
  async profile(t: { token: string; secret: string }): Promise<Profile> {
    const url = `${this.host}/1.1/account/verify_credentials.json`
    const u = JSON.parse(await this.signed(url, { oauth_token: t.token }, t.secret, { include_entities: 'false', skip_status: 'true', include_email: 'true' })) as Json
    const picture = u.profile_image_url_https
    return { emails: primary(u.email), claims: claims({ iss: url, sub: u.id_str, name: u.name, picture, preferred_username: u.screen_name, user_name: u.screen_name, full_name: u.name, avatar_url: picture, provider_id: u.id_str }) }
  }
}

export const hostOf = (url: string, standard: string): string => (url ? url.replace(/\/$/, '') : `https://${standard}`)
export const isProvider = (name: string): boolean => name === 'twitter' || Object.hasOwn(SERVICES, name)
export function checkSettings(c: ProviderConfig | undefined): asserts c is ProviderConfig {
  if (!c) throw new Error('provider is not enabled')
  if (c.clientIds.length === 0) throw new Error('missing OAuth client ID')
  if (!c.secret) throw new Error('missing OAuth secret')
  if (!c.redirectUri) throw new Error('missing redirect URI')
}

/** Someone as a service describes them that we know nothing about. */
function plainProfile(raw: unknown): Profile {
  const u = raw as Json
  const id = String(u.id ?? u.sub ?? '')
  const picture = u.picture ?? u.avatar_url
  return { emails: primary(u.email, u.email_verified === true), claims: claims({ sub: id, provider_id: id, name: u.name, full_name: u.name, user_name: u.login, picture, avatar_url: picture }) }
}

/** @param scopes what the app asks for beside what is needed, with commas between @throws what is wrong with the settings */
export async function provider(name: string, config: ProviderConfig | undefined, scopes: string, issuers: Issuers): Promise<Provider> {
  checkSettings(config)
  const { own } = config
  const s: Service = SERVICES[name] ?? { hosts: { auth: '' }, auth: '', token: '', profile: () => Promise.reject(new Error(`no userinfo address for the provider ${name}`)) }
  if (!SERVICES[name] && !(own?.authUrl && own.tokenUrl && own.userinfoUrl)) throw new Error(`missing addresses for the provider ${name}`)
  if (name === 'keycloak' && !config.url && !own?.authUrl) throw new Error('unable to find URL for the Keycloak provider')
  const base = { auth: hostOf(config.url, s.hosts.auth), token: hostOf(config.url, s.hosts.token ?? s.hosts.auth), api: hostOf(config.url, s.hosts.api ?? s.hosts.auth) }
  const found = s.discover && !(own?.authUrl && own.tokenUrl) ? await issuers.get(s.discover) : null
  const client: Client = {
    id: config.clientIds[0], secret: config.secret, redirectUri: config.redirectUri, scopes: [...(own?.scopes ?? s.scopes ?? []), ...(scopes && !s.fixedScopes ? scopes.split(',') : [])],
    authUrl: own?.authUrl ?? found?.authUrl ?? base.auth + s.auth, tokenUrl: own?.tokenUrl ?? found?.tokenUrl ?? base.token + s.token, inParams: s.inParams, fetch: config.fetch,
  }
  const apple = name === 'apple'
  const asking: Asked['ask'] = (url, token, headers) => ask(url, token, headers, config.fetch)
  return {
    pkce: s.pkce ?? false,
    authUrl: (state, params) => authUrl(client, state, { ...(apple ? { response_mode: 'form_post' } : params), ...own?.params }),
    exchange: (code, params) => exchange(client, code, apple ? { client_id: client.id, secret: client.secret, ...params } : params),
    profile: async (token) =>
      own?.userinfoUrl ? (own.profile ?? plainProfile)(await asking(own.userinfoUrl, token)) : s.profile({ ask: asking, base, token, client, config, issuers }),
  }
}
