/** What the auth server is configured with: GoTrue's settings, durations in seconds. */
import type { JWK } from 'jose'
import { NO_ENCRYPTION, type Encryption } from './crypto.js'
import type { Profile } from './oidc.js'
import { checkUrlSafe, publicFetch } from './safe-url.js'

export type Per<K extends string, V> = Record<K, V>
export type MailTemplate = 'invite' | 'confirmation' | 'recovery' | 'email_change' | 'magic_link' | 'reauthentication' | Notification
export type Notification =
  | 'password_changed_notification' | 'email_changed_notification' | 'phone_changed_notification' | 'identity_linked_notification'
  | 'identity_unlinked_notification' | 'mfa_factor_enrolled_notification' | 'mfa_factor_unenrolled_notification'
export type HookName = 'mfa_verification_attempt' | 'password_verification_attempt' | 'custom_access_token' | 'send_email' | 'send_sms' | 'before_user_created' | 'after_user_created'
export interface Hook {
  uri: string
  /** none: calls go out unsigned */
  secrets: string[]
  /** a function of this process to ask instead */
  run?: (input: Record<string, unknown>) => unknown
  fetch?: typeof fetch
}
export interface ProviderConfig {
  clientIds: string[]
  secret: string
  redirectUri: string
  url: string
  apiUrl: string
  emailOptional: boolean
  skipNonceCheck: boolean
  /** what this project says itself about the service; one that isn't known needs all three addresses */
  own?: { authUrl?: string; tokenUrl?: string; userinfoUrl?: string; scopes?: string[]; params?: Record<string, string>; profile?: (raw: unknown) => Profile }
  fetch?: typeof fetch
}
export type LimitName =
  | 'anonymous' | 'otp' | 'magiclink' | 'recover' | 'resend' | 'signup' | 'user' | 'token' | 'verify' | 'web3' | 'sso' | 'passkey' | 'factorVerify' | 'factorChallenge'
  | 'oauthRegister' | 'samlAssertion'
export interface Mail {
  to: string
  subject: string
  html: string
  type: MailTemplate
  headers?: Record<string, string[]>
  userId: string
  /** what the template was filled in with */
  data: Record<string, unknown>
}
export type SendMail = (m: Mail) => Promise<void>
export type SmsChannel = 'sms' | 'whatsapp'
export interface SmsSender {
  /** @returns the provider's id for the message */
  send(phone: string, message: string, channel: SmsChannel, code: string): Promise<string>
  /** a provider that makes and checks the codes itself (Twilio Verify) */
  verify?(phone: string, code: string): Promise<void>
}

export interface Config {
  siteUrl: string
  externalUrl: string
  uriAllowList: string[]
  /** people may be sent to any address they ask for: only for a server nobody else can reach */
  anyRedirect: boolean
  disableSignup: boolean
  /**
   * More than GoTrue does (all of it refuses something that GoTrue lets pass, or says better what is wrong): a failed sign-in is in the audit log,
   * and asking twice for the recovery of an account that doesn't exist is refused as it is for one that does. An OAuth client can't bring addresses that run scripts or that hide a second one, nor a sign-in
   * service ones inside the network. A second factor ends the refresh token from before it. A session that was ended for a stolen
   * token stays ended, and a wallet's message is for the site it names, on localhost too.
   */
  strict: boolean
  /** a code is void after five wrong guesses: not what GoTrue does (it leaves that to `token_verifications`), so only when asked for */
  guessLimit: boolean
  auditToPostgres: boolean
  jwt: { secret: string; exp: number; aud: string; adminGroup: string; adminRoles: string[]; defaultGroup: string; issuer: string; keys: JWK[] }
  external: {
    email: { enabled: boolean; authorizedAddresses: string[]; magicLink: boolean }
    phone: boolean
    anonymous: boolean
    providers: Record<string, ProviderConfig>
    flowStateExpiry: number
    iosBundleId: string
    redirectUrl: string
    idTokenIssuers: string[]
    /** whom tokens of such an issuer may be for; an issuer without an entry leaves that to the request, as GoTrue does */
    idTokenAudiences: Record<string, string[]>
    web3: { solana: boolean; ethereum: boolean; maximumValidity: number }
  }
  mailer: {
    send: SendMail
    autoconfirm: boolean
    allowUnverifiedEmailSignIns: boolean
    secureEmailChange: boolean
    otpExp: number
    otpLength: number
    maxFrequency: number
    urlPaths: Per<'invite' | 'confirmation' | 'recovery' | 'email_change', string>
    subjects: Partial<Record<MailTemplate, string>>
    templates: Partial<Record<MailTemplate, string>>
    notifications: Partial<Record<Notification, boolean>>
    externalHosts: string[]
    headers: Record<string, string[]>
  }
  sms: {
    sender: SmsSender | null
    provider: string
    autoconfirm: boolean
    maxFrequency: number
    otpExp: number
    otpLength: number
    template: string
    testOtp: Record<string, string>
    testOtpValidUntil: Date | null
  }
  password: { minLength: number; requiredCharacters: string[]; hibp: { enabled: boolean; failClosed: boolean; userAgent: string } }
  security: {
    captcha: { enabled: boolean; provider: string; secret: string; timeout: number }
    refreshTokenVersion: number
    refreshTokenUpgradePercentage: number
    refreshTokenRotation: boolean
    refreshTokenReuse: number
    refreshTokenAllowReuse: boolean
    reauthenticateForPassword: boolean
    currentPasswordForPassword: boolean
    manualLinking: boolean
    trustSbForwardedFor: boolean
    encryption: Encryption
  }
  sessions: { timebox?: number; inactivity?: number; allowLowAal?: number; singlePerUser: boolean; tags: string[] }
  hooks: Partial<Record<HookName, Hook>>
  mfa: {
    challengeExpiry: number
    factorExpiry: number
    maxEnrolled: number
    maxVerified: number
    totp: { enroll: boolean; verify: boolean }
    phone: { enroll: boolean; verify: boolean; otpLength: number; maxFrequency: number; template: string }
    webauthn: { enroll: boolean; verify: boolean }
    recoveryCodes: { enroll: boolean; verify: boolean; count: number; codeLength: number; maxAttempts: number; lockout: number }
  }
  webauthn: { rpId: string; rpName: string; rpOrigins: string[]; challengeExpiry: number }
  passkeys: { enabled: boolean; maxPerUser: number }
  /** (without a certificate of its own, a key gets one made for it) */
  saml: { enabled: boolean; allowEncryptedAssertions: boolean; relayStateExpiry: number; privateKey: string; privateKeyNext: string; certificate?: string; certificateNext?: string; externalUrl: string; /** gets a provider's metadata */ fetch: typeof fetch }
  /** how long a request may take, in seconds */
  maxRequestDuration: number
  oauthServer: { enabled: boolean; dynamicRegistration: boolean; authorizationPath: string; authorizationTtl: number; defaultScope: string }
  customOAuth: {
    enabled: boolean
    maxProviders: number
    externalUrl: string
    /** calls the addresses that providers were registered with */
    fetch: typeof fetch
    /** @returns why an address may not be registered */
    refuse(url: string): Promise<string | null>
    /** keeps a client secret in a form of its own, instead of the one `security.encryption` asks for */
    vault?: { seal(id: string, secret: string): string; open(id: string, stored: string): string }
    /** the key this server proves with who it is, where a provider wants that instead of a secret */
    assertion: { key: JWK; issuer: string } | null
  }
  /** whose value tells clients apart for the limits below; none: no limits */
  rateLimitHeader: string
  /** how many at once, and how many come back each second */
  limits: Partial<Record<LimitName, { burst: number; perSecond: number }>>
  /** messages in all, not per client */
  emailsSent: { events: number; over: number }
  smsSent: { events: number; over: number }
  experimental: {
    linkingDomains: Record<string, string>
    cursorPagination: boolean
    emailIdentityOnPassword: boolean
    ottIsTruth: boolean
    ottExpiry: boolean
    rejectUnverifiedEmailInUse: boolean
    scim: boolean
  }
}

/** GoTrue's own defaults, with what no server can do without. */
export function defaultConfig(o: { siteUrl: string; externalUrl: string; jwtSecret: string; sendMail: SendMail }): Config {
  return {
    siteUrl: o.siteUrl, externalUrl: o.externalUrl, uriAllowList: [], anyRedirect: false, disableSignup: false, strict: false, guessLimit: false, auditToPostgres: true,
    jwt: { secret: o.jwtSecret, exp: 3600, aud: 'authenticated', adminGroup: 'admin', adminRoles: ['service_role', 'supabase_admin'], defaultGroup: 'authenticated', issuer: o.externalUrl, keys: [] },
    external: {
      email: { enabled: true, authorizedAddresses: [], magicLink: true }, phone: false, anonymous: false, providers: {}, flowStateExpiry: 300, iosBundleId: '', redirectUrl: '',
      idTokenIssuers: ['https://appleid.apple.com', 'https://accounts.google.com'], idTokenAudiences: {}, web3: { solana: false, ethereum: false, maximumValidity: 600 },
    },
    mailer: {
      send: o.sendMail, autoconfirm: false, allowUnverifiedEmailSignIns: false, secureEmailChange: true, otpExp: 86400, otpLength: 6, maxFrequency: 60,
      urlPaths: { invite: '/verify', confirmation: '/verify', recovery: '/verify', email_change: '/verify' }, subjects: {}, templates: {}, notifications: {}, externalHosts: [], headers: {},
    },
    sms: { sender: null, provider: '', autoconfirm: false, maxFrequency: 60, otpExp: 60, otpLength: 6, template: '', testOtp: {}, testOtpValidUntil: null },
    password: { minLength: 6, requiredCharacters: [], hibp: { enabled: false, failClosed: false, userAgent: 'https://github.com/supabase/gotrue' } },
    security: {
      captcha: { enabled: false, provider: 'hcaptcha', secret: '', timeout: 10 }, refreshTokenVersion: 0, refreshTokenUpgradePercentage: 0, refreshTokenRotation: true, refreshTokenReuse: 0,
      refreshTokenAllowReuse: false, reauthenticateForPassword: false, currentPasswordForPassword: false, manualLinking: false, trustSbForwardedFor: false, encryption: NO_ENCRYPTION,
    },
    sessions: { singlePerUser: false, tags: [] }, hooks: {},
    mfa: {
      challengeExpiry: 300, factorExpiry: 300, maxEnrolled: 10, maxVerified: 10, totp: { enroll: true, verify: true }, phone: { enroll: false, verify: false, otpLength: 6, maxFrequency: 60, template: '' },
      webauthn: { enroll: false, verify: false }, recoveryCodes: { enroll: false, verify: false, count: 10, codeLength: 16, maxAttempts: 5, lockout: 900 },
    },
    webauthn: { rpId: '', rpName: '', rpOrigins: [], challengeExpiry: 300 }, passkeys: { enabled: false, maxPerUser: 10 },
    saml: { enabled: false, allowEncryptedAssertions: false, relayStateExpiry: 120, privateKey: '', privateKeyNext: '', externalUrl: '', fetch: publicFetch(fetch, false) },
    maxRequestDuration: 10, oauthServer: { enabled: false, dynamicRegistration: false, authorizationPath: '', authorizationTtl: 600, defaultScope: 'email' }, customOAuth: { enabled: true, maxProviders: 0, externalUrl: '', fetch: publicFetch(fetch, false), refuse: checkUrlSafe, assertion: null },
    rateLimitHeader: '', limits: {}, emailsSent: { events: 30, over: 3600 }, smsSent: { events: 30, over: 3600 },
    experimental: { linkingDomains: {}, cursorPagination: false, emailIdentityOnPassword: false, ottIsTruth: false, ottExpiry: false, rejectUnverifiedEmailInUse: false, scim: false },
  }
}
