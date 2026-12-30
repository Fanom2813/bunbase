/** What a project says about its auth server: the shapes `createBackend` and config.toml fill in. */
import type { JWK } from 'jose'
import type { JwtClaims } from '../jwt.js'
import type { Mailer, SmsSender } from '../types.js'
import type { Notification } from './gotrue/config.js'
import type { AuthSettings } from './settings.js'
import type { EmailTemplates } from './templates.js'

/** At most `limit` requests per client in each `windowMs` (as GoTrue counts: spread over the window, 30 at once at most). */
export interface RateLimitRule {
  limit: number
  windowMs: number
}

/** An endpoint (`http(s)://…`) or a Postgres function (`pg-functions://postgres/<schema>/<function>`) to ask. `secret`: `v1,whsec_<base64>`, several with `|` between. */
export interface HookConfig {
  uri: string
  secret?: string
  enabled?: boolean
}
export interface AccessTokenHookInput {
  metadata: { uuid: string; time: string; name: string; ip_address?: string }
  user_id: string
  claims: JwtClaims
  authentication_method: string
}
export type AccessTokenHookFn = (input: AccessTokenHookInput) => { claims: JwtClaims } | Promise<{ claims: JwtClaims }>
export type CustomAccessTokenHook = AccessTokenHookFn | HookConfig

/** Operator-supplied config for one OAuth provider. Endpoint URLs are optional for presets (google, github). */
export interface OAuthProviderConfig {
  /** OAuth client id issued by the provider */
  clientId: string
  /** OAuth client secret issued by the provider */
  clientSecret: string
  /** where a service that can be self-hosted is (GitLab, Keycloak, an Azure tenant, …), as `[auth.external.<p>] url` */
  url?: string
  /** Addresses of a service GoTrue doesn't know; for one it does, only to replace its own. */
  authorizeUrl?: string
  tokenUrl?: string
  userInfoUrl?: string
  /** space-separated scopes to request instead of the service's usual ones */
  scopes?: string
  /** Reads the answer of `userInfoUrl`. */
  profileMap?: (raw: any) => OAuthProfile
  /** Extra query parameters on the authorize URL. */
  authorizeParams?: Record<string, string>
}

/** One address a provider reported, as GoTrue's provider.Email. */
export interface ProviderEmail {
  email: string
  verified: boolean
  primary: boolean
}

/** Normalized profile extracted from a provider's userinfo response. */
export interface OAuthProfile {
  /** Provider-local user id (becomes auth.identities.provider_id). */
  id: string
  /** email address the provider returned, if any */
  email?: string
  /** Whether the provider asserts the email is verified; gated for account linking. */
  emailVerified?: boolean
  /** display name the provider returned, if any */
  name?: string
  /** extra provider fields (avatar, username, …) merged into identity_data */
  metadata?: Record<string, unknown>
  /**
   * Every address the provider reported (GoTrue's UserProvidedData.Emails). Defaults to `email` as the one
   * primary address. Linking and confirmation follow these, not `email`.
   */
  emails?: ProviderEmail[]
  /**
   * GoTrue's identity data (structs.Map of the provider's claims): stored as identity_data and merged into
   * user_metadata as is. Set by ID-token profiles (Apple, Google); others build it from id/email/metadata.
   */
  identityData?: Record<string, unknown>
}

export interface SamlConfig {
  enabled?: boolean
  /** PEM key and certificate the service provider signs requests with and advertises (GoTrue generates its own). Optional: without them requests go out unsigned. */
  privateKey?: string
  certificate?: string
  /** how long a login may take between `/sso` and the assertion, seconds (GoTrue: 120) */
  relayStateValiditySeconds?: number
  /** accept (and advertise a key for) encrypted assertions: needs `privateKey` + `certificate` (GoTrue: GOTRUE_SAML_ALLOW_ENCRYPTED_ASSERTIONS) */
  allowEncryptedAssertions?: boolean
  /** the next key pair during a rotation: advertised in the metadata, and tried when decrypting with the primary one fails */
  privateKeyNext?: string
  certificateNext?: string
}

export interface OAuthServerConfig {
  enabled?: boolean
  /** POST /oauth/clients/register without the service key */
  allowDynamicRegistration?: boolean
  /** where /oauth/authorize sends the user to approve, on the site URL (`authorization_url_path`), e.g. `/oauth/consent` */
  authorizationPath?: string
  /** seconds a pending authorization lives; default 600 */
  authorizationTtlSeconds?: number
  /** scope when a request names none; default `email` */
  defaultScope?: string
}

export interface CustomOAuthConfig {
  /** GOTRUE_CUSTOM_OAUTH_ENABLED (default true) */
  enabled?: boolean
  /** 0 = unlimited */
  maxProviders?: number
  /** skip the https / non-private-host check on provider URLs (local development and tests) */
  allowInsecureUrls?: boolean
}

export interface Web3Config {
  ethereum?: boolean
  solana?: boolean
  /** how far an `Issued At` may be from now, either way (GoTrue `maximum_validity_duration`, default 10 min) */
  maximumValiditySeconds?: number
}

export interface RecoveryCodesConfig {
  enroll?: boolean
  verify?: boolean
  /** codes per set, 4..16 (default 10) */
  count?: number
  /** characters per code, 13..32 (default 16) */
  codeLength?: number
  /** wrong codes before the lockout, 3..15 (default 5) */
  maxVerifyAttempts?: number
  /** lockout length in seconds (default 900) */
  lockoutSeconds?: number
}

export interface AuthConfig {
  /** HS256 secret used to sign and verify access tokens */
  jwtSecret: string
  /**
   * Where the *application* lives. The default redirect when a link carries no
   * `redirect_to` or one the allowlist refuses, and what `{{ .SiteURL }}`
   * interpolates to in an email template.
   *
   * This is GoTrue's `SITE_URL`, and it is not where this server answers - see
   * {@link apiExternalUrl}.
   */
  siteUrl: string
  /**
   * Where *this server* answers, as a mail client can reach it. Emailed links
   * are built on it and it is the token issuer.
   *
   * Separate from {@link siteUrl} because the two are different machines: a
   * link has to come back here to be verified, while a user who finishes the
   * flow belongs on the app. Collapsing them forces a choice between links
   * that resolve and a redirect that lands somewhere useful - set to the API,
   * every fallback dumps the user on this server's root; set to the app, no
   * emailed link works at all.
   *
   * Defaults to {@link siteUrl}, which is the pre-0.17 behaviour.
   */
  apiExternalUrl?: string
  /** Access-token lifetime in seconds. */
  jwtExpiry: number
  /** Force sign-out after this many seconds (config.toml auth.sessions.timebox). Caps session lifetime. */
  sessionTimeboxSeconds?: number
  /** WebAuthn relying party for WebAuthn MFA and passkeys (GoTrue GOTRUE_WEBAUTHN_*). Default: the site URL's host and origin. */
  webauthn?: { rpId?: string; rpName?: string; rpOrigins?: string[] }
  /** Passkey sign-in (`/passkeys/*`; GoTrue GOTRUE_PASSKEY_ENABLED). Off by default, as in GoTrue. */
  passkeys?: boolean | { maxPerUser?: number }
  /** Per-factor-type MFA switches (config.toml auth.mfa.phone / auth.mfa.web_authn). Both on by default, like totp. */
  mfa?: { phone?: { enroll?: boolean; verify?: boolean; maxFrequencySeconds?: number }; webauthn?: { enroll?: boolean; verify?: boolean }; recoveryCodes?: RecoveryCodesConfig }
  /** Refuse to refresh a session left alone for this many seconds (auth.sessions.inactivity_timeout). */
  sessionInactivitySeconds?: number
  /** How long a used refresh token still gets the session's current one (auth.refresh_token_reuse_interval). Default 10. */
  refreshTokenReuseSeconds?: number
  /** End the session when a used refresh token turns up later (auth.enable_refresh_token_rotation). Default true. */
  refreshTokenRotation?: boolean
  /** sends outgoing auth email (magic links, OTP codes, recovery) */
  mailer: Mailer
  /** sends phone OTP codes (sign-in, signup confirmation, phone change) */
  smsSender: SmsSender
  /** `[auth.sms] template`; `{{ .Code }}` is the OTP. Default "Your code is {{ .Code }}. Do not share this code.". */
  smsTemplate?: string
  /** What `/settings` reports as `sms_provider` (twilio, or the dev inbox / a custom sender). */
  smsProviderName?: string
  /**
   * Per-type HTML overrides from `[auth.email.template.*]`. A project that
   * supplies one decides for itself what the mail offers - link, code, both, or
   * a link straight to its own page - by which variables it interpolates.
   * Types without an override keep the built-in default.
   */
  emailTemplates?: EmailTemplates
  /**
   * `[auth.hook.send_email]`. When set, the email is handed to this endpoint
   * instead of being rendered and sent here - the endpoint owns the wording,
   * the format and the provider.
   */
  sendEmailHook?: HookConfig
  /** GOTRUE_EXTERNAL_ALLOWED_ID_TOKEN_ISSUERS: issuers accepted with the deprecated `issuer` + `client_id` request form */
  allowedIdTokenIssuers?: Record<string, string[]>
  /** key for secrets stored in the database (custom OAuth provider secrets); falls back to the JWT secret */
  vaultKey?: string
  /** `[auth.hook.send_sms]`: replaces the SMS provider */
  sendSmsHook?: HookConfig
  /** runs before an access token is signed and may change its claims (`[auth.hook.custom_access_token]`) */
  customAccessTokenHook?: CustomAccessTokenHook
  /** which wallet chains `signInWithWeb3` accepts (`[auth.web3.*]`); none by default, as in GoTrue */
  web3?: Web3Config
  /** Injectable fetch for the hook (tests capture the request). */
  hookFetch?: typeof fetch
  /** the other hooks of `[auth.hook.*]`, by GoTrue's names */
  hooks?: Partial<Record<'mfa_verification_attempt' | 'password_verification_attempt' | 'before_user_created' | 'after_user_created', HookConfig>>
  /** OAuth providers to enable, keyed by provider name (google, github, …) */
  oauthProviders?: Record<string, OAuthProviderConfig>
  /** SAML single sign-on, see {@link SamlConfig} */
  saml?: SamlConfig
  /**
   * Native sign-in (`signInWithIdToken`): per provider, the client ids an ID
   * token's `aud` may name - the app's bundle id, Android client id, service id.
   * `[auth.external.apple] client_id` (comma-separated), as on Supabase.
   */
  idTokenClients?: Record<string, string[]>
  /** Providers whose ID tokens skip the nonce check ([auth.external.<p>] skip_nonce_check). */
  skipNonceCheck?: string[]
  /** Providers that may sign in without an email ([auth.external.<p>] email_optional). */
  emailOptional?: string[]
  /** GOTRUE_MAILER_ALLOW_UNVERIFIED_EMAIL_SIGN_INS: sign in before confirming an unverified provider email. */
  allowUnverifiedEmailSignIns?: boolean
  /** GoTrue's OAuth 2.1 / OIDC server ([auth.oauth_server]); off unless `enabled`. */
  oauthServer?: OAuthServerConfig
  /** custom OAuth2/OIDC providers (`/admin/custom-providers`) */
  customOAuth?: CustomOAuthConfig
  /** GOTRUE_EXTERNAL_IOS_BUNDLE_ID: also accepted as an Apple ID token audience. */
  iosBundleId?: string
  /** injectable fetch for the OAuth provider calls (tests use a mock provider) */
  oauthFetch?: typeof fetch
  /**
   * Additional redirect targets allowed beyond the site URL's own origin
   * (GoTrue's URI_ALLOW_LIST). Entries may use `*`/`**` globs. A `redirect_to`
   * that matches neither the site origin nor an entry falls back to the site URL.
   */
  uriAllowList?: string[]
  /**
   * Enforce the redirect allowlist strictly. Off for local dev (any well-formed
   * URL is honored, like `supabase start`); the backend turns it on when
   * network-exposed so redirects can't leave the allowed origins.
   */
  enforceRedirectAllowList?: boolean
  /**
   * Runtime-mutable toggles (signups, anonymous users, autoconfirm…). The
   * admin API mutates this same object in place, so changes apply instantly.
   */
  settings?: AuthSettings
  /** Limits that replace GoTrue's, by its names for them (see `LIMITS` in handler.ts); null: no limits. */
  rateLimits?: Record<string, RateLimitRule> | null
  /** the keys access tokens are signed with; none: the JWT secret */
  signingKeys?: JWK[]
  /** `[auth.captcha]`: who checks the `captcha_token` that sign-ins then have to come with */
  captcha?: { provider: 'hcaptcha' | 'turnstile'; secret: string }
  /** `[auth] password_requirements`: a new password needs a character out of each of these */
  requiredPasswordCharacters?: string[]
  /** `[auth.email.notification.*]`: which changes to an account its owner is told of by mail */
  notifications?: Partial<Record<Notification, boolean>>
}
