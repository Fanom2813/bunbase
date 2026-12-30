/** `/auth/v1/*`: GoTrue's auth server (./gotrue) with a project's settings, which may change while it runs. */
import { createCipheriv, createDecipheriv, hkdfSync } from 'node:crypto'
import { randomBytes } from '../crypto.js'
import { isIP } from 'node:net'
import type { Database } from '../db/database.js'
import type { AuthConfig, HookConfig, OAuthProfile, OAuthProviderConfig, RateLimitRule } from './config.js'
import { Shared } from './gotrue/api.js'
import { defaultConfig, type Config, type Hook, type LimitName, type ProviderConfig, type SmsSender } from './gotrue/config.js'
import type { Profile } from './gotrue/oidc.js'
import { checkUrlSafe, publicFetch } from './gotrue/safe-url.js'
import { AuthServer } from './gotrue/server.js'
import { DEFAULT_AUTH_SETTINGS } from './settings.js'
import { DEFAULT_SMS_TEMPLATE, e164 } from './sms.js'
import { DEFAULT_EMAILS, htmlToText } from './templates.js'

/** Who a request came from. The HTTP server sets it (src/node/server.ts); a client can't. */
const PEER = 'x-bunbase-remote-addr'
const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** GoTrue's defaults, per client. A project names them in `rateLimits`; `otp` is also for magic links and resending. */
export const LIMITS: Record<LimitName, RateLimitRule> = {
  anonymous: { limit: 30, windowMs: HOUR }, otp: { limit: 30, windowMs: 5 * MINUTE }, magiclink: { limit: 30, windowMs: 5 * MINUTE }, recover: { limit: 30, windowMs: 5 * MINUTE },
  resend: { limit: 30, windowMs: 5 * MINUTE }, signup: { limit: 30, windowMs: 5 * MINUTE }, user: { limit: 30, windowMs: 5 * MINUTE }, token: { limit: 150, windowMs: 5 * MINUTE },
  verify: { limit: 30, windowMs: 5 * MINUTE }, web3: { limit: 30, windowMs: 5 * MINUTE }, sso: { limit: 30, windowMs: 5 * MINUTE }, passkey: { limit: 30, windowMs: 5 * MINUTE },
  factorVerify: { limit: 15, windowMs: MINUTE }, factorChallenge: { limit: 15, windowMs: MINUTE }, oauthRegister: { limit: 10, windowMs: 5 * MINUTE }, samlAssertion: { limit: 15, windowMs: 5 * MINUTE },
}
const AT_ONCE = 30
function limitsOf(own: Record<string, RateLimitRule>): Config['limits'] {
  const given: Record<string, RateLimitRule | undefined> = { ...own, magiclink: own.magiclink ?? own.otp, resend: own.resend ?? own.otp, oauthRegister: own.oauthRegister ?? own.oauth_register }
  return Object.fromEntries(
    Object.entries(LIMITS).map(([name, usual]) => {
      const { limit, windowMs } = given[name] ?? usual
      // (a project that asks for 100 in five minutes may use them in the first one)
      return [name, { burst: given[name] ? limit : Math.min(limit, AT_ONCE), perSecond: limit / (windowMs / 1000) }]
    })
  )
}
const messages = (rule: RateLimitRule | undefined, usual: number) => ({ events: rule?.limit ?? usual, over: (rule?.windowMs ?? HOUR) / 1000 })

function hookOf(h: HookConfig | undefined, how: typeof fetch | undefined): Hook | undefined {
  if (!h?.uri || h.enabled === false) return undefined
  return { uri: h.uri, secrets: (h.secret ?? '').split('|').filter(Boolean).map((s) => (s.startsWith('v1,') ? s : `v1,${s}`)), fetch: how }
}

/** What a project's own `profileMap` made of an answer, as GoTrue keeps it. */
function profileFrom(p: OAuthProfile): Profile {
  const verified = p.emailVerified === true
  return {
    emails: p.emails ?? (p.email ? [{ email: p.email, verified, primary: true }] : []),
    claims: p.identityData ?? { sub: p.id, provider_id: p.id, ...(p.name ? { name: p.name, full_name: p.name } : {}), ...p.metadata, email_verified: verified, phone_verified: false },
  }
}
const senderOf = (own: AuthConfig['smsSender']): SmsSender => ({
  send: async (phone, body, channel, code) => (await own.send({ to: e164(phone), body, channel, code })) ?? '',
  ...(own.verify ? { verify: (phone: string, code: string) => own.verify!(e164(phone), code) } : {}),
})
const list = (commaSeparated: string | undefined): string[] => (commaSeparated ?? '').split(',').map((s) => s.trim()).filter(Boolean)
function providersOf(c: AuthConfig, redirectUri: string): Record<string, ProviderConfig> {
  const out: Record<string, ProviderConfig> = {}
  for (const name of new Set([...Object.keys(c.oauthProviders ?? {}), ...Object.keys(c.idTokenClients ?? {})])) {
    const p: Partial<OAuthProviderConfig> = c.oauthProviders?.[name] ?? {}
    const { profileMap } = p
    const changed = p.authorizeUrl || p.tokenUrl || p.userInfoUrl || p.scopes !== undefined || p.authorizeParams
    out[name] = {
      clientIds: [...new Set([...list(p.clientId), ...(c.idTokenClients?.[name] ?? [])])], secret: p.clientSecret ?? '', redirectUri, url: p.url ?? '', apiUrl: '',
      emailOptional: c.emailOptional?.includes(name) ?? false, skipNonceCheck: c.skipNonceCheck?.includes(name) ?? false, fetch: c.oauthFetch,
      ...(changed
        ? {
            own: {
              authUrl: p.authorizeUrl, tokenUrl: p.tokenUrl, userinfoUrl: p.userInfoUrl, scopes: p.scopes?.split(/\s+/).filter(Boolean), params: p.authorizeParams,
              profile: profileMap && ((raw) => profileFrom(profileMap(raw))),
            },
          }
        : {}),
    }
  }
  return out
}

/** Client secrets of custom providers are never in the database as they are. */
function vault(secret: string): NonNullable<Config['customOAuth']['vault']> {
  const keyOf = (id: string) => Buffer.from(hkdfSync('sha256', secret, 'bunbase-custom-oauth', id, 32))
  return {
    seal(id, plain) {
      const nonce = randomBytes(12)
      const c = createCipheriv('aes-256-gcm', keyOf(id), nonce).setAAD(Buffer.from(id))
      return JSON.stringify({ alg: 'aes-gcm-hkdf', nonce: nonce.toBase64(), data: Buffer.concat([c.update(plain, 'utf8'), c.final(), c.getAuthTag()]).toString('base64') })
    },
    open(id, stored) {
      if (!stored.startsWith('{"alg":"aes-gcm-hkdf"')) return stored
      const { nonce, data } = JSON.parse(stored) as { nonce: string; data: string }
      const sealed = Buffer.from(data, 'base64')
      const d = createDecipheriv('aes-256-gcm', keyOf(id), Buffer.from(nonce, 'base64')).setAAD(Buffer.from(id)).setAuthTag(sealed.subarray(-16))
      return Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]).toString('utf8')
    },
  }
}

/** A project's settings in GoTrue's terms. What an administrator can change at runtime is read anew each time. */
export function gotrueConfig(c: AuthConfig): Config {
  const s = c.settings ?? DEFAULT_AUTH_SETTINGS
  const externalUrl = `${(c.apiExternalUrl ?? c.siteUrl).replace(/\/+$/, '')}/auth/v1`
  const base = defaultConfig({
    siteUrl: c.siteUrl, externalUrl, jwtSecret: c.jwtSecret,
    sendMail: ({ to, subject, html }) => c.mailer.send({ to, subject, html, text: htmlToText(html) }),
  })
  const site = URL.parse(c.siteUrl)
  const providers = providersOf(c, `${externalUrl}/callback`)
  const { customAccessTokenHook: tokenHook, mfa, saml, oauthServer, customOAuth, hookFetch } = c
  const mails = Object.entries(DEFAULT_EMAILS).map(([name, usual]) => [name, { ...usual, ...c.emailTemplates?.[name as keyof typeof DEFAULT_EMAILS] }] as const)
  const rates = c.rateLimits ?? {}
  const verify = `${externalUrl}/verify`
  const smsTemplate = c.smsTemplate || DEFAULT_SMS_TEMPLATE
  const allowInsecure = customOAuth?.allowInsecureUrls ?? false
  return {
    ...base,
    uriAllowList: c.uriAllowList ?? [], anyRedirect: !c.enforceRedirectAllowList,
    strict: true,
    // GoTrue only rate-limits verifying (`[auth.rate_limit] token_verifications`); BUNBASE_OTP_GUESS_LIMIT=1 also voids a code after five wrong guesses
    guessLimit: process.env.BUNBASE_OTP_GUESS_LIMIT === '1',
    get disableSignup() { return s.disableSignup },
    jwt: { ...base.jwt, exp: c.jwtExpiry, keys: c.signingKeys ?? [] },
    external: {
      ...base.external,
      get phone() { return s.phoneEnabled },
      get anonymous() { return s.anonymousUsers },
      get providers() { return s.disabledProviders.length > 0 ? Object.fromEntries(Object.entries(providers).filter(([name]) => !s.disabledProviders.includes(name))) : providers },
      iosBundleId: c.iosBundleId ?? '', idTokenIssuers: [...base.external.idTokenIssuers, ...Object.keys(c.allowedIdTokenIssuers ?? {})], idTokenAudiences: c.allowedIdTokenIssuers ?? {},
      web3: { solana: c.web3?.solana ?? false, ethereum: c.web3?.ethereum ?? false, maximumValidity: c.web3?.maximumValiditySeconds ?? 600 },
    },
    mailer: {
      ...base.mailer, allowUnverifiedEmailSignIns: c.allowUnverifiedEmailSignIns ?? false, urlPaths: { invite: verify, confirmation: verify, recovery: verify, email_change: verify },
      get autoconfirm() { return s.autoconfirm },
      get secureEmailChange() { return s.secureEmailChange },
      get otpExp() { return s.otpExpirySeconds },
      get otpLength() { return s.otpLength },
      get maxFrequency() { return s.maxEmailFrequencySeconds },
      subjects: Object.fromEntries(mails.map(([name, m]) => [name, m.subject])), templates: Object.fromEntries(mails.map(([name, m]) => [name, m.content])), notifications: c.notifications ?? {},
    },
    sms: {
      ...base.sms, sender: senderOf(c.smsSender), provider: c.smsProviderName ?? '', template: smsTemplate,
      get autoconfirm() { return s.smsAutoconfirm },
      get otpExp() { return s.smsOtpExpirySeconds },
      get otpLength() { return s.smsOtpLength },
      get maxFrequency() { return s.maxSmsFrequencySeconds },
      get testOtp() { return s.smsTestOtp },
    },
    password: { ...base.password, requiredCharacters: c.requiredPasswordCharacters ?? [], get minLength() { return s.minPasswordLength } },
    security: {
      ...base.security, captcha: { ...base.security.captcha, ...c.captcha, enabled: !!c.captcha }, refreshTokenRotation: c.refreshTokenRotation ?? true, refreshTokenReuse: c.refreshTokenReuseSeconds ?? 10,
      get reauthenticateForPassword() { return s.securePasswordChange },
      get manualLinking() { return s.manualLinking },
    },
    sessions: { ...base.sessions, timebox: c.sessionTimeboxSeconds || undefined, inactivity: c.sessionInactivitySeconds || undefined },
    hooks: Object.fromEntries(
      Object.entries({
        ...Object.fromEntries(Object.entries(c.hooks ?? {}).map(([name, h]) => [name, hookOf(h, hookFetch)])),
        send_email: hookOf(c.sendEmailHook, hookFetch), send_sms: hookOf(c.sendSmsHook, hookFetch),
        custom_access_token: typeof tokenHook === 'function' ? { uri: '', secrets: [], run: tokenHook as unknown as Hook['run'] } : hookOf(tokenHook, hookFetch),
      }).filter(([, h]) => h)
    ),
    mfa: {
      ...base.mfa,
      get maxEnrolled() { return s.maxEnrolledFactors },
      get maxVerified() { return s.maxEnrolledFactors },
      totp: { get enroll() { return s.totpEnrollEnabled }, get verify() { return s.totpVerifyEnabled } },
      phone: {
        ...base.mfa.phone, enroll: mfa?.phone?.enroll ?? true, verify: mfa?.phone?.verify ?? true, template: smsTemplate,
        get otpLength() { return s.smsOtpLength },
        get maxFrequency() { return mfa?.phone?.maxFrequencySeconds ?? s.maxSmsFrequencySeconds },
      },
      webauthn: { enroll: mfa?.webauthn?.enroll ?? true, verify: mfa?.webauthn?.verify ?? true },
      recoveryCodes: ((r, usual) => ({
        enroll: r?.enroll ?? usual.enroll, verify: r?.verify ?? usual.verify, count: r?.count ?? usual.count, codeLength: r?.codeLength ?? usual.codeLength,
        maxAttempts: r?.maxVerifyAttempts ?? usual.maxAttempts, lockout: r?.lockoutSeconds ?? usual.lockout,
      }))(mfa?.recoveryCodes, base.mfa.recoveryCodes),
    },
    webauthn: { ...base.webauthn, rpId: c.webauthn?.rpId ?? site?.hostname ?? '', rpName: c.webauthn?.rpName ?? site?.hostname ?? '', rpOrigins: c.webauthn?.rpOrigins ?? (site ? [site.origin] : []) },
    passkeys: { enabled: !!c.passkeys, maxPerUser: (typeof c.passkeys === 'object' ? c.passkeys.maxPerUser : undefined) ?? 10 },
    saml: {
      ...base.saml, fetch: publicFetch(c.oauthFetch ?? fetch, allowInsecure), enabled: saml?.enabled ?? false, allowEncryptedAssertions: saml?.allowEncryptedAssertions ?? false, relayStateExpiry: saml?.relayStateValiditySeconds ?? 120,
      privateKey: saml?.privateKey ?? '', certificate: saml?.certificate, privateKeyNext: saml?.privateKeyNext ?? '', certificateNext: saml?.certificateNext,
    },
    oauthServer: {
      enabled: oauthServer?.enabled ?? false, dynamicRegistration: oauthServer?.allowDynamicRegistration ?? false, authorizationPath: oauthServer?.authorizationPath ?? '',
      authorizationTtl: oauthServer?.authorizationTtlSeconds ?? 600, defaultScope: oauthServer?.defaultScope ?? 'email',
    },
    customOAuth: {
      ...base.customOAuth, enabled: customOAuth?.enabled ?? true, maxProviders: customOAuth?.maxProviders ?? 0, fetch: publicFetch(c.oauthFetch ?? fetch, allowInsecure),
      refuse: allowInsecure ? async () => null : checkUrlSafe, vault: vault(c.vaultKey ?? c.jwtSecret),
    },
    rateLimitHeader: PEER, limits: c.rateLimits === null ? {} : limitsOf(rates),
    // (mail costs nothing to send twice, and the same address is spared by `maxFrequency`; texts are paid for)
    emailsSent: messages(rates.email_sent, Infinity), smsSent: messages(rates.sms_sent ?? rates.sms, c.rateLimits === null ? Infinity : 30),
  }
}

export class AuthHandler {
  private readonly server: AuthServer

  constructor(db: Database, config: AuthConfig) {
    this.server = new AuthServer(db, gotrueConfig(config), undefined, new Shared(config.oauthFetch))
  }

  /** @param url the address asked for, below `/auth/v1` */
  handle(req: Request, url: URL): Promise<Response> {
    // (a caller inside this process has no address)
    if (!req.headers.has(PEER)) req.headers.set(PEER, 'local')
    const own = new URL(url)
    own.pathname = url.pathname.slice('/auth/v1'.length)
    const peer = req.headers.get(PEER)!
    return this.server.handle(req, isIP(peer) ? peer : '127.0.0.1', own)
  }
}
