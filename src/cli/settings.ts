/** Settings that come from config.toml and the environment together. */
import { ConfigError } from '../node/config-toml.js'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { JWK } from 'jose'
import { HttpMailer, HttpSmsSender, validateHttpProvider } from '../auth/http-provider.js'
import { ResendMailer } from '../auth/resend.js'
import { parseTestOtpEnv } from '../auth/sms.js'
import type { loadProjectConfig } from '../node/load-config.js'
import { SmtpMailer } from '../node/smtp-mailer.js'
import { isNetworkExposed } from '../security.js'
import type { CdnConfig } from '../storage/cdn.js'
import type { Mailer, S3Config } from '../types.js'
import type { WebhookConfig } from '../webhooks/service.js'

type ProjectConfig = ReturnType<typeof loadProjectConfig>

/** Who sends this project's auth email, and how the start-up summary says so. */
/** `[auth.sms.http]`: the project's own SMS service, when it has one switched on. */
export function httpSmsSender(cfg: ProjectConfig): HttpSmsSender | undefined {
  const c = cfg.auth.smsHttp
  if (!c?.url || c.enabled === false) return undefined
  try {
    validateHttpProvider({ url: c.url }, 'auth.sms.http')
  } catch (e) {
    throw new ConfigError((e as Error).message)
  }
  return new HttpSmsSender({ ...c, url: c.url })
}

export function mailSettings(cfg: ProjectConfig) {
  // Outgoing auth email. With BUNBASE_RESEND_API_KEY set, mail goes out through
  // Resend and the dev /inbox is not mounted (it is unauthenticated and would
  // expose every reset link). Without it, the in-memory inbox stays - right for
  // local dev, wrong for anything reachable by real users, so the banner says
  // which one is active. The key alone is not enough: Resend needs a verified
  // sender, so a missing/invalid BUNBASE_MAIL_FROM is a startup error rather
  // than a silently dropped email later.
  // Who sends this project's auth email, in precedence order:
  //
  //   1. the project's own [auth.email.smtp]  - it asked to send its own mail
  //   2. the deployment's transport (env)     - a platform sending for its tenants
  //   3. neither                              - the dev inbox, delivered nowhere
  //
  // A project's own block wins because it is the more specific statement of
  // intent, and because the addresses differ: sending as the project's address
  // is only legitimate when the project's own credentials carry it. On the
  // platform path the sender stays whatever the deployment set, so a tenant
  // cannot mail as someone else on the deployment's reputation.
  // The hook replaces rendering as well as delivery, so it outranks every
  // transport below: if an endpoint is going to compose and send the mail,
  // there is nothing here left to do.
  const hookCfg = cfg.auth.sendEmailHook
  const sendEmailHook =
    hookCfg?.uri && hookCfg.enabled !== false
      ? { uri: hookCfg.uri, ...(hookCfg.secret ? { secret: hookCfg.secret } : {}) }
      : undefined
  if (sendEmailHook) {
    try {
      new URL(sendEmailHook.uri)
    } catch {
      throw new ConfigError(`auth.hook.send_email: uri is not a valid URL: ${sendEmailHook.uri}`)
    }
  }

  // SMTP from two places, project first. The names mirror GoTrue's
  // (GOTRUE_SMTP_* -> BUNBASE_SMTP_*) so an operator moving between the two
  // configures the same things by the same names.
  //
  // Env exists because a deployment configures containers through the
  // environment, not by writing into each project's committed files - and a
  // platform that edited a tenant's config.toml would be editing something the
  // tenant owns. config.toml still wins: a project asking to send its own mail
  // is the more specific instruction.
  const envSmtpHost = process.env.BUNBASE_SMTP_HOST
  const smtpCfg = cfg.auth.smtp?.host
    ? cfg.auth.smtp
    : envSmtpHost
      ? {
          enabled: true,
          host: envSmtpHost,
          port: process.env.BUNBASE_SMTP_PORT ? parseInt(process.env.BUNBASE_SMTP_PORT, 10) : 587,
          user: process.env.BUNBASE_SMTP_USER,
          pass: process.env.BUNBASE_SMTP_PASS,
          adminEmail: process.env.BUNBASE_SMTP_ADMIN_EMAIL,
          senderName: process.env.BUNBASE_SMTP_SENDER_NAME,
        }
      : undefined
  // [auth.email.http] is the project's own, as smtp is, and goes first of the transports
  const httpCfg = cfg.auth.emailHttp
  const useHttp = !sendEmailHook && !!httpCfg?.url && httpCfg.enabled !== false
  const useProjectSmtp = !sendEmailHook && !useHttp && !!smtpCfg?.host && smtpCfg.enabled !== false
  const resendApiKey = process.env.BUNBASE_RESEND_API_KEY
  const mailFrom = process.env.BUNBASE_MAIL_FROM
  const resendEndpoint = process.env.BUNBASE_RESEND_ENDPOINT || undefined
  let mailer: Mailer | undefined
  let mailDescription = sendEmailHook ? `send-email hook \u2192 ${new URL(sendEmailHook.uri).host}` : ''
  if (useHttp) {
    try {
      validateHttpProvider({ url: httpCfg!.url! }, 'auth.email.http')
    } catch (e) {
      throw new ConfigError((e as Error).message)
    }
    mailer = new HttpMailer({ ...httpCfg!, url: httpCfg!.url! })
    mailDescription = `HTTP ${new URL(httpCfg!.url!.replace(/\{\{[^}]*\}\}/g, 'x')).host}`
  } else if (useProjectSmtp) {
    try {
      const m = new SmtpMailer({
        host: smtpCfg!.host!,
        port: smtpCfg!.port ?? 587,
        user: smtpCfg!.user,
        pass: smtpCfg!.pass,
        adminEmail: smtpCfg!.adminEmail ?? '',
        senderName: smtpCfg!.senderName,
        secure: smtpCfg!.secure,
      })
      mailer = m
      mailDescription = `SMTP ${smtpCfg!.host}:${smtpCfg!.port ?? 587} (from ${m.from})${cfg.auth.smtp?.host ? '' : ' [env]'}`
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e)
      if (cfg.auth.smtp?.host) {
        // The project's own config.toml: its author is looking at this output,
        // and a typo should stop them now rather than surface as mail that
        // never arrives.
        throw new ConfigError(`auth.email.smtp: ${detail}`)
      }
      // Injected by a platform for its tenants. Exiting here would take the
      // database down with the mail settings - and since one platform pushes
      // the same values to every tenant, a single bad address would stop every
      // app it hosts, not just their email. A misconfiguration that breaks
      // email should break email.
      console.error(
        `BUNBASE_SMTP_*: ${detail}\n` +
          '  Auth email is DISABLED for this instance; everything else is running. ' +
          'Fix the platform SMTP settings and restart to enable it.'
      )
    }
  } else if (resendApiKey && !sendEmailHook && !useHttp) {
    if (!mailFrom) {
      throw new ConfigError('BUNBASE_RESEND_API_KEY is set but BUNBASE_MAIL_FROM is not (e.g. "My App <noreply@example.com>")')
    }
    // Fail here rather than on the first email: a typo in the gateway URL would
    // otherwise look like mail simply never arriving.
    if (resendEndpoint !== undefined) {
      try {
        new URL(resendEndpoint)
      } catch {
        throw new ConfigError(`BUNBASE_RESEND_ENDPOINT is not a valid URL: ${resendEndpoint}`)
      }
    }
    try {
      // BUNBASE_RESEND_ENDPOINT points the transport at a Resend-compatible API
      // other than Resend itself. A platform running many tenants uses this to
      // send through its own gateway: the gateway holds the real provider
      // credential, so no tenant's container does, and it can attribute and cap
      // each tenant's sending - which a shared credential going straight to the
      // provider cannot. The payload shape is unchanged either way.
      mailer = new ResendMailer({ apiKey: resendApiKey, from: mailFrom, endpoint: resendEndpoint })
      mailDescription = `${resendEndpoint ? new URL(resendEndpoint).host : 'Resend'} (from ${mailFrom})`
    } catch (e) {
      throw new ConfigError(e instanceof Error ? e.message : String(e))
    }
  }
  return { mailer, sendEmailHook, mailDescription }
}

/** Who sends its text messages. */
export function smsSettings(cfg: ProjectConfig, host: string) {
  // Phone OTP: Supabase's [auth.sms.twilio] block, with BUNBASE_SMS_TWILIO_*
  // filling any field the project left empty. Env exists for the same reason
  // as BUNBASE_SMTP_*: a platform configures containers through the
  // environment, and here it points every tenant's "Twilio" at its own gateway
  // (api_url) with the tenant's key as the auth token - the gateway holds the
  // real Twilio credential, so no container does. A project with its own
  // account fills the block itself and the env is never consulted.
  //
  // `enabled = false` in the block switches the provider off outright; absent,
  // credentials from either source are used. Missing credentials are not a
  // startup error: phone auth is off unless [auth.sms] enable_signup turns it
  // on, and when it is on with nothing to send through, the texts land in the
  // dev inbox (or are logged as unsent) - the same posture as mail.
  const twilioCfg = cfg.auth.smsTwilio ?? {}
  const twilioEnabled = twilioCfg.enabled !== false
  const smsTwilio = twilioEnabled
    ? {
        accountSid: twilioCfg.accountSid || process.env.BUNBASE_SMS_TWILIO_ACCOUNT_SID || '',
        authToken: twilioCfg.authToken || process.env.BUNBASE_SMS_TWILIO_AUTH_TOKEN || '',
        messageServiceSid: twilioCfg.messageServiceSid || process.env.BUNBASE_SMS_TWILIO_MESSAGE_SERVICE_SID || '',
      }
    : { accountSid: '', authToken: '', messageServiceSid: '' }
  const smsApiUrl = twilioCfg.apiUrl || process.env.BUNBASE_SMS_TWILIO_API_URL || undefined
  if (smsApiUrl !== undefined) {
    try {
      new URL(smsApiUrl)
    } catch {
      throw new ConfigError(`auth.sms.twilio.api_url / BUNBASE_SMS_TWILIO_API_URL is not a valid URL: ${smsApiUrl}`)
    }
  }
  // Test phone numbers: the project's [auth.sms.test_otp], plus
  // BUNBASE_SMS_TEST_OTP ("<number>:<code>,…", GoTrue's GOTRUE_SMS_TEST_OTP)
  // for numbers a platform reserves for every tenant. The project's entry wins
  // on a clash.
  const smsTestOtp = {
    ...(process.env.BUNBASE_SMS_TEST_OTP ? parseTestOtpEnv(process.env.BUNBASE_SMS_TEST_OTP) : {}),
    ...(cfg.auth.settings.smsTestOtp ?? {}),
  }
  if (twilioCfg.enabled === true && (!smsTwilio.accountSid || !smsTwilio.authToken)) {
    console.error(
      'auth.sms.twilio: enabled, but account_sid / auth_token are empty and BUNBASE_SMS_TWILIO_ACCOUNT_SID / ' +
        '_AUTH_TOKEN are not set. Phone OTP codes will not be delivered until they are.'
    )
  }
  const smsDescription = !cfg.auth.settings.phoneEnabled
    ? 'off ([auth.sms] enable_signup = false)'
    : cfg.auth.smsProvider
      ? cfg.auth.smsProvider.name
    : smsTwilio.accountSid && smsTwilio.authToken
      ? `Twilio via ${new URL(smsApiUrl ?? 'https://api.twilio.com').host}${twilioCfg.accountSid ? '' : ' [env]'}`
      : process.env.BUNBASE_SMS_INBOX === '1' && !isNetworkExposed(host)
        ? 'dev inbox (not delivered)'
        : 'NOT CONFIGURED - sending a text fails (set BUNBASE_SMS_INBOX=1 for the dev inbox)'
  return { smsTwilio, smsApiUrl, smsTestOtp, smsDescription }
}

/** The project's own email texts. */
export function emailTemplateFiles(cfg: ProjectConfig, dir: string) {
  // Load the bodies named by [auth.email.template.*].content_path. Read here
  // rather than in load-config because that module is shared with the browser
  // build, which has no filesystem. A missing or unreadable file is a startup
  // error: silently falling back to the default would mail a template the
  // project believes it replaced.
  const emailTemplates: Record<string, { subject?: string; content?: string }> = {}
  for (const [name, t] of Object.entries(cfg.auth.emailTemplates ?? {})) {
    const entry: { subject?: string; content?: string } = {}
    if (t.subject !== undefined) entry.subject = t.subject
    if (t.contentPath) {
      const file = resolve(dir, t.contentPath)
      try {
        entry.content = readFileSync(file, 'utf8')
      } catch (e) {
        throw new ConfigError(`auth.email.template.${name}: cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    emailTemplates[name] = entry
  }
  return emailTemplates
}

/** Optional webhooks config at supabase/webhooks.json: [{ table, events?, url, headers? }]. */
export function loadWebhooks(dir: string): WebhookConfig[] {
  try {
    const raw = readFileSync(join(dir, 'supabase', 'webhooks.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/**
 * S3 endpoint settings from BUNBASE_S3_* (env wins over config.toml's
 * [storage.s3_protocol] enabled). Exits when only one half of the key pair is set.
 */
export function s3SettingsFromEnv(enabledInConfig?: boolean): S3Config {
  const accessKeyId = process.env.BUNBASE_S3_ACCESS_KEY_ID?.trim() || undefined
  const secretAccessKey = process.env.BUNBASE_S3_SECRET_ACCESS_KEY?.trim() || undefined
  if (!!accessKeyId !== !!secretAccessKey) {
    throw new ConfigError('Set BUNBASE_S3_ACCESS_KEY_ID and BUNBASE_S3_SECRET_ACCESS_KEY together, or neither.')
  }
  const flag = process.env.BUNBASE_S3_ENABLED?.trim().toLowerCase()
  const enabledInEnv = flag === undefined || flag === '' ? undefined : !['0', 'false', 'no', 'off'].includes(flag)
  return {
    accessKeyId,
    secretAccessKey,
    region: process.env.BUNBASE_S3_REGION?.trim() || undefined,
    enabled: enabledInEnv ?? enabledInConfig ?? true,
  }
}

/** The CDN in front: Cloudflare, and/or Supabase's own setting for a purge endpoint. */
export function cdnFromEnv(): CdnConfig | false {
  const { BUNBASE_CLOUDFLARE_ZONE_ID: zoneId, BUNBASE_CLOUDFLARE_API_TOKEN: apiToken, CDN_PURGE_ENDPOINT_URL: url, CDN_PURGE_ENDPOINT_KEY: key } = process.env
  if (!zoneId !== !apiToken) {
    throw new ConfigError('Set BUNBASE_CLOUDFLARE_ZONE_ID and BUNBASE_CLOUDFLARE_API_TOKEN together, or neither.')
  }
  if (url && !/^https?:$/.test(URL.parse(url)?.protocol ?? '')) {
    throw new ConfigError(`CDN_PURGE_ENDPOINT_URL is not an http(s) URL: ${url}`)
  }
  if (!zoneId && !url) return false
  return { ...(zoneId ? { cloudflare: { zoneId, apiToken: apiToken! } } : {}), ...(url ? { endpoint: { url, ...(key ? { key } : {}) } } : {}) }
}

/** Parse BUNBASE_STORAGE_QUOTA_BYTES: a non-negative integer byte count, else undefined (with a warning). */
export function parseQuotaEnv(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const n = Number(raw.trim())
  if (!Number.isSafeInteger(n) || n < 0) {
    console.warn(`  [storage] ignoring BUNBASE_STORAGE_QUOTA_BYTES=${raw}: expected a non-negative integer byte count`)
    return undefined
  }
  return n
}

/** What users' tokens are signed with: the file config.toml names, else a key of the project's own, else (when asked) the shared secret. */
export async function jwtSigningKeys(dir: string, path: string | undefined): Promise<JWK[] | 'auto' | undefined> {
  if (path) return readSigningKeys(dir, path)
  return process.env.BUNBASE_JWT_ALG?.toUpperCase() === 'HS256' ? undefined : 'auto'
}

/** `[auth] signing_keys_path`: the Supabase CLI keeps the file beside config.toml, so look there as well as in the project root. */
async function readSigningKeys(dir: string, path: string): Promise<JWK[]> {
  const file = [resolve(dir, path), resolve(dir, 'supabase', path)].find((f) => existsSync(f))
  if (!file) {
    throw new ConfigError(`auth.signing_keys_path: no such file: ${path}`)
  }
  return (await Bun.file(file).json()) as JWK[]
}
