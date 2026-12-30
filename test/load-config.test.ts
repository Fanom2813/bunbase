import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'
import { loadProjectConfig } from '../src/node/load-config.js'

function project(configToml?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'tb-config-'))
  if (configToml !== undefined) {
    mkdirSync(join(dir, 'supabase'), { recursive: true })
    writeFileSync(join(dir, 'supabase', 'config.toml'), configToml)
  }
  return dir
}

describe('loadProjectConfig — [auth] settings', () => {
  it('maps [auth] + [auth.email] + [auth.mfa] settings', () => {
    const dir = project(`
[auth]
disable_signup = false
enable_anonymous_sign_ins = false
minimum_password_length = 10

[auth.email]
enable_confirmations = true
otp_length = 8
otp_expiry = 900

[auth.mfa]
max_enrolled_factors = 3

[auth.mfa.totp]
enroll_enabled = false
verify_enabled = true
`)
    expect(loadProjectConfig(dir).auth.settings).toEqual({
      disableSignup: false,
      anonymousUsers: false,
      autoconfirm: false, // enable_confirmations = true -> not auto-confirmed
      minPasswordLength: 10,
      otpLength: 8,
      otpExpirySeconds: 900,
      maxEnrolledFactors: 3,
      totpEnrollEnabled: false,
      totpVerifyEnabled: true,
    })
  })

  it('enable_signup at [auth.email] disables signups too', () => {
    const dir = project(`\n[auth.email]\nenable_signup = false\n`)
    expect(loadProjectConfig(dir).auth.settings.disableSignup).toBe(true)
  })

  it('only reads the top-level [auth] table for legacy keys', () => {
    const dir = project(`
[auth]
disable_signup = false
[auth.sms]
disable_signup = true
`)
    expect(loadProjectConfig(dir).auth.settings.disableSignup).toBe(false)
  })
})

describe('loadProjectConfig — [auth] backend keys', () => {
  it('reads site_url, jwt_expiry, additional_redirect_urls, sessions, enabled', () => {
    const dir = project(`
[auth]
enabled = true
site_url = "http://localhost:3000"
jwt_expiry = 7200
additional_redirect_urls = ["http://localhost:3000/**", "https://app.example.com/cb"]

[auth.sessions]
timebox = "24h"
inactivity_timeout = "30m"
`)
    const auth = loadProjectConfig(dir).auth
    expect(auth.enabled).toBe(true)
    expect(auth.siteUrl).toBe('http://localhost:3000')
    expect(auth.jwtExpiry).toBe(7200)
    expect(auth.uriAllowList).toEqual(['http://localhost:3000/**', 'https://app.example.com/cb'])
    expect(auth.sessionTimeboxSeconds).toBe(24 * 3600)
    expect(auth.sessionInactivitySeconds).toBe(30 * 60)
  })

  it('reads an array written across several lines, the way Supabase writes a long one', () => {
    const dir = project(`
[auth]
site_url = "http://localhost:3000"
additional_redirect_urls = [
  "myapp://reset-password",
  "exp://**",
]
jwt_expiry = 7200

[auth.email]
enable_confirmations = false
`)
    const auth = loadProjectConfig(dir).auth
    expect(auth.uriAllowList).toEqual(['myapp://reset-password', 'exp://**'])
    // Keys on either side of the multi-line array still land, in their own table.
    expect(auth.jwtExpiry).toBe(7200)
    expect(auth.settings.autoconfirm).toBe(true)
  })

  it('reads where a bucket keeps its files', () => {
    const buckets = loadProjectConfig(project(`
[storage.buckets.images]
public = true
storage = "s3"
[storage.buckets.documents]
`)).storage.buckets
    expect(buckets?.map((b) => [b.id, b.storage])).toEqual([['images', 's3'], ['documents', undefined]])
    expect(() => loadProjectConfig(project('[storage.buckets.x]\nstorage = "r2"'))).toThrow(/"local" or "s3"/)
  })

  it('refuses a file that is not valid TOML, naming it', () => {
    // an array that is never closed: guessing where it ends would drop settings silently
    const dir = project(`
[auth]
additional_redirect_urls = [
  "myapp://cb"

[auth.sessions]
timebox = "24h"
`)
    expect(() => loadProjectConfig(dir)).toThrow(/config\.toml is not valid TOML/)
  })

  it('reads list entries with commas, escapes and multi-line strings', () => {
    const dir = project(`
[auth]
additional_redirect_urls = ["myapp://cb?a=1,2", 'exp://**']
[auth.sms]
template = """
Your "code" is\t{{ .Code }}"""
`)
    const auth = loadProjectConfig(dir).auth
    expect(auth.uriAllowList).toEqual(['myapp://cb?a=1,2', 'exp://**'])
    expect(auth.smsTemplate).toBe('Your "code" is\t{{ .Code }}')
  })

  it('maps [auth.rate_limit] to limiter rules', () => {
    const dir = project(`
[auth.rate_limit]
sign_in_sign_ups = 12
token_refresh = 90
token_verifications = 8
email_sent = 4
`)
    const rl = loadProjectConfig(dir).auth.rateLimits!
    expect(rl.token).toEqual({ limit: 90, windowMs: 5 * 60 * 1000 })
    expect(rl.signup).toEqual({ limit: 12, windowMs: 5 * 60 * 1000 })
    expect(rl.verify).toEqual({ limit: 8, windowMs: 5 * 60 * 1000 })
    expect(rl.otp).toEqual({ limit: 12, windowMs: 5 * 60 * 1000 })
    expect(rl.recover).toEqual({ limit: 12, windowMs: 5 * 60 * 1000 })
    // (as in the CLI, how much mail goes out is the project's own only with its own SMTP server)
    expect(rl.email_sent).toBeUndefined()
  })
})

describe('loadProjectConfig — [api] / [storage] / [db.seed] / [functions]', () => {
  it('reads [api].schemas and max_rows', () => {
    const dir = project(`\n[api]\nschemas = ["public", "store"]\nmax_rows = 500\n`)
    expect(loadProjectConfig(dir).api).toEqual({ schemas: ['public', 'store'], maxRows: 500 })
  })

  it('reads [storage].file_size_limit and [storage.buckets.*]', () => {
    const dir = project(`
[storage]
file_size_limit = "50MiB"

[storage.buckets.avatars]
public = true
file_size_limit = "5MB"
allowed_mime_types = ["image/png", "image/jpeg"]

[storage.buckets.docs]
`)
    const s = loadProjectConfig(dir).storage
    expect(s.fileSizeLimit).toBe(50 * 1024 * 1024)
    expect(s.buckets).toEqual([
      { id: 'avatars', public: true, fileSizeLimit: 5 * 1000 * 1000, allowedMimeTypes: ['image/png', 'image/jpeg'] },
      { id: 'docs', public: false, fileSizeLimit: null, allowedMimeTypes: null },
    ])
  })

  it('reads [storage.vector]', () => {
    const read = (toml: string) => loadProjectConfig(project(toml)).storage.vector
    expect(read('[storage]')).toBeUndefined()
    expect(read('[storage.vector]\nenabled = false\nmax_buckets = 10')).toBe(false)
    expect(read('[storage.vector]\nenabled = true\nmax_buckets = 7\nmax_indexes = 5\n[storage.vector.buckets.documents]\n[storage.vector.buckets.images]')).toEqual({
      maxBuckets: 7,
      maxIndexes: 5,
      buckets: ['documents', 'images'],
    })
  })

  it('reads [storage].quota as a byte size', () => {
    const dir = project(`\n[storage]\nquota = "25MiB"\n`)
    expect(loadProjectConfig(dir).storage.quota).toBe(25 * 1024 * 1024)
  })

  it('reads [db] pool_size, and refuses what cannot be a pool', () => {
    expect(loadProjectConfig(project(`\n[db]\npool_size = 3\n`)).dbPoolSize).toBe(3)
    expect(loadProjectConfig(project(`\n[db]\nport = 54322\n`)).dbPoolSize).toBeUndefined()
    expect(() => loadProjectConfig(project(`\n[db]\npool_size = 0\n`))).toThrow('pool_size')
  })
  it('reads [db.seed] enabled + sql_paths', () => {
    const dir = project(`\n[db.seed]\nenabled = false\nsql_paths = ["seed.sql", "extra.sql"]\n`)
    expect(loadProjectConfig(dir).seed).toEqual({ enabled: false, paths: ['seed.sql', 'extra.sql'] })
  })

  it('reads per-function [functions.<name>] options', () => {
    const dir = project(`
[functions.hello]
enabled = true
verify_jwt = false

[functions.secret]
enabled = false
entrypoint = "supabase/functions/secret/main.ts"
`)
    expect(loadProjectConfig(dir).functions).toEqual({
      hello: { enabled: true, verifyJwt: false },
      secret: { enabled: false, entrypoint: 'supabase/functions/secret/main.ts' },
    })
  })

  it('returns empty sections when there is no config.toml', () => {
    const cfg = loadProjectConfig(project())
    expect(cfg.auth.settings).toEqual({})
    expect(cfg.api).toEqual({})
    expect(cfg.storage).toEqual({})
    expect(cfg.seed).toEqual({})
    expect(cfg.functions).toEqual({})
  })
})

describe('loadProjectConfig — OAuth providers ([auth.external.*] + env)', () => {
  const providers = (dir: string, env: Record<string, string> = {}) =>
    loadProjectConfig(dir, env).auth.oauthProviders

  it('reads [auth.external.*] and resolves env()', () => {
    const dir = project(`
[auth.external.google]
enabled = true
client_id = "google-id"
secret = "env(MY_GOOGLE_SECRET)"

[auth.external.github]
enabled = false
client_id = "gh-id"
secret = "gh-secret"
`)
    const p = providers(dir, { MY_GOOGLE_SECRET: 'resolved-secret' })
    expect(p.google.clientId).toBe('google-id')
    expect(p.google.clientSecret).toBe('resolved-secret')
    expect(p.github).toBeUndefined() // enabled = false -> skipped
  })

  it('falls back to GOTRUE_EXTERNAL_ env vars', () => {
    const p = providers(project(), {
      GOTRUE_EXTERNAL_GITHUB_CLIENT_ID: 'x',
      GOTRUE_EXTERNAL_GITHUB_SECRET: 'y',
      GOTRUE_EXTERNAL_GITHUB_ENABLED: 'true',
    })
    expect(p.github).toEqual(expect.objectContaining({ clientId: 'x', clientSecret: 'y' }))
  })

  it('config.toml wins over env for the same provider', () => {
    const dir = project(`
[auth.external.google]
enabled = true
client_id = "from-toml"
secret = "toml-secret"
`)
    const p = providers(dir, {
      GOTRUE_EXTERNAL_GOOGLE_CLIENT_ID: 'from-env',
      GOTRUE_EXTERNAL_GOOGLE_SECRET: 'env-secret',
    })
    expect(p.google.clientId).toBe('from-toml')
  })

  it('BUNBASE_OAUTH_ alias still works', () => {
    const p = providers(project(), {
      BUNBASE_OAUTH_GOOGLE_CLIENT_ID: 'a',
      BUNBASE_OAUTH_GOOGLE_CLIENT_SECRET: 'b',
    })
    expect(p.google?.clientId).toBe('a')
  })
})

describe('loadProjectConfig — [auth.email.template.*]', () => {
  it('reads subject and content_path per type, leaving the file on disk', () => {
    const dir = project(`
[auth.email.template.recovery]
subject = "Your reset code"
content_path = "./supabase/templates/recovery.html"

[auth.email.template.magic_link]
content_path = "./supabase/templates/magic_link.html"
`)
    const cfg = loadProjectConfig(dir)
    expect(cfg.auth.emailTemplates).toEqual({
      recovery: { subject: 'Your reset code', contentPath: './supabase/templates/recovery.html' },
      magic_link: { contentPath: './supabase/templates/magic_link.html' },
    })
  })

  it('is undefined when no template block is present', () => {
    expect(loadProjectConfig(project(`[auth]\nenabled = true\n`)).auth.emailTemplates).toBeUndefined()
  })

  it('ignores a block that names neither a subject nor a path', () => {
    expect(loadProjectConfig(project(`[auth.email.template.recovery]\n`)).auth.emailTemplates).toBeUndefined()
  })
})

describe('loadProjectConfig — [auth.email.smtp]', () => {
  it('reads the block with Supabase key names', () => {
    const dir = project(`
[auth.email.smtp]
enabled = true
host = "smtp.postmarkapp.com"
port = 587
user = "token"
admin_email = "noreply@acme.com"
sender_name = "Acme"
`)
    expect(loadProjectConfig(dir).auth.smtp).toEqual({
      enabled: true,
      host: 'smtp.postmarkapp.com',
      port: 587,
      user: 'token',
      adminEmail: 'noreply@acme.com',
      senderName: 'Acme',
    })
  })

  it('resolves the password through env() so the secret stays out of the file', () => {
    process.env.TB_TEST_SMTP_PASS = 's3cret'
    try {
      const dir = project(`
[auth.email.smtp]
host = "smtp.acme.com"
pass = "env(TB_TEST_SMTP_PASS)"
admin_email = "noreply@acme.com"
`)
      expect(loadProjectConfig(dir).auth.smtp?.pass).toBe('s3cret')
    } finally {
      delete process.env.TB_TEST_SMTP_PASS
    }
  })

  it('is undefined when no block is present', () => {
    expect(loadProjectConfig(project(`[auth]\nenabled = true\n`)).auth.smtp).toBeUndefined()
  })
})

describe('loadProjectConfig — [auth.email] max_frequency', () => {
  it('accepts a duration string, as Supabase writes it', () => {
    expect(loadProjectConfig(project(`[auth.email]\nmax_frequency = "60s"\n`)).auth.settings.maxEmailFrequencySeconds).toBe(60)
    expect(loadProjectConfig(project(`[auth.email]\nmax_frequency = "1m0s"\n`)).auth.settings.maxEmailFrequencySeconds).toBe(60)
  })

  it('accepts a bare number of seconds', () => {
    expect(loadProjectConfig(project(`[auth.email]\nmax_frequency = 30\n`)).auth.settings.maxEmailFrequencySeconds).toBe(30)
  })

  it('leaves the default in place when absent', () => {
    expect(loadProjectConfig(project(`[auth]\nenabled = true\n`)).auth.settings.maxEmailFrequencySeconds).toBeUndefined()
  })
})

describe('getDurationSeconds — compound Go durations', () => {
  it('reads every unit, not just the first', () => {
    // What Supabase writes. Reading only the leading unit turned "24h0m0s"
    // into 24 seconds — a session timebox a thousand times shorter than asked.
    const cfg = loadProjectConfig(
      project(`[auth.sessions]\ntimebox = "24h0m0s"\ninactivity_timeout = "1h30m0s"\n`)
    ).auth
    expect(cfg.sessionTimeboxSeconds).toBe(86400)
    expect(cfg.sessionInactivitySeconds).toBe(5400)
  })

  it('still reads the single-unit form', () => {
    const cfg = loadProjectConfig(project(`[auth.sessions]\ntimebox = "24h"\n`)).auth
    expect(cfg.sessionTimeboxSeconds).toBe(86400)
  })
})

describe('loadProjectConfig — [auth.sms] phone auth', () => {
  it("maps [auth.sms] to the phone settings and reads Supabase's [auth.sms.twilio] block plus api_url", () => {
    const dir = project(`
[auth.sms]
enable_signup = true
enable_confirmations = true
otp_length = 8
otp_expiry = 120
max_frequency = "5s"
template = "Acme: {{ .Code }}"

[auth.sms.twilio]
enabled = true
account_sid = "ACabc"
message_service_sid = "MGxyz"
auth_token = "env(TWILIO_TOKEN)"
api_url = "https://gateway.example.com"

[auth.rate_limit]
sms_sent = 7
`)
    const auth = loadProjectConfig(dir, { TWILIO_TOKEN: 'from-env' } as NodeJS.ProcessEnv).auth
    expect(auth.settings).toMatchObject({
      phoneEnabled: true,
      smsAutoconfirm: false,
      smsOtpLength: 8,
      smsOtpExpirySeconds: 120,
      maxSmsFrequencySeconds: 5,
    })
    expect(auth.smsTemplate).toBe('Acme: {{ .Code }}')
    expect(auth.smsTwilio).toEqual({
      enabled: true,
      accountSid: 'ACabc',
      authToken: 'from-env',
      messageServiceSid: 'MGxyz',
      apiUrl: 'https://gateway.example.com',
    })
    expect(auth.rateLimits?.sms_sent).toEqual({ limit: 7, windowMs: 60 * 60 * 1000 })
  })

  it('reads the other SMS services by Supabase\'s names, and says what is missing', () => {
    const vonage = `[auth.sms.vonage]\nenabled = true\nfrom = "Acme"\napi_key = "k"\napi_secret = "s"\n`
    expect(loadProjectConfig(project(vonage)).auth.smsProvider).toEqual({ name: 'vonage', settings: { from: 'Acme', api_key: 'k', api_secret: 's' } })
    expect(loadProjectConfig(project(vonage.replace('true', 'false'))).auth.smsProvider).toBeUndefined()
    expect(() => loadProjectConfig(project(vonage.replace('"s"', '""')))).toThrow('auth.sms.vonage: enabled, but api_secret is empty')
  })

  it("reads [auth.sms.test_otp] as Supabase's test phone numbers, keyed by bare digits", () => {
    const dir = project(`
[auth.sms]
enable_signup = true

[auth.sms.test_otp]
4152127777 = "123456"
"+91 98765 43210" = "000000"
notaphone = "123456"
4152127778 = "abc"
`)
    expect(loadProjectConfig(dir).auth.settings.smsTestOtp).toEqual({ '4152127777': '123456', '919876543210': '000000' })
  })

  it('leaves phone auth off and the provider absent when the sections are missing', () => {
    const dir = project(`\n[auth]\nsite_url = "http://localhost:3000"\n`)
    const auth = loadProjectConfig(dir).auth
    expect(auth.settings.phoneEnabled).toBeUndefined()
    expect(auth.smsTwilio).toBeUndefined()
    expect(auth.smsTemplate).toBeUndefined()
  })
})

describe('loadProjectConfig - tokens and wallets', () => {
  it('maps the custom access token hook, web3 chains and signing keys path', () => {
    const dir = project(`
[auth]
signing_keys_path = "./signing_keys.json"

[auth.hook.custom_access_token]
enabled = true
uri = "pg-functions://postgres/public/custom_access_token_hook"

[auth.web3.ethereum]
enabled = true

[auth.web3.solana]
enabled = false

[auth.mfa.phone]
enroll_enabled = true
verify_enabled = false
max_frequency = "10s"

[auth.mfa.web_authn]
enroll_enabled = false

[auth.passkey]
enabled = true

[auth.webauthn]
rp_display_name = "Shop"
rp_id = "localhost"
rp_origins = ["http://localhost:5173", "https://shop.example"]
`)
    const { auth } = loadProjectConfig(dir)
    expect(auth.mfa).toEqual({ phone: { enroll: true, verify: false, maxFrequencySeconds: 10 }, webauthn: { enroll: false } })
    expect(auth.passkeys).toBe(true)
    expect(auth.webauthn).toEqual({ rpId: 'localhost', rpName: 'Shop', rpOrigins: ['http://localhost:5173', 'https://shop.example'] })
    expect(auth.customAccessTokenHook).toEqual({ enabled: true, uri: 'pg-functions://postgres/public/custom_access_token_hook' })
    expect(auth.web3).toEqual({ ethereum: true, solana: false })
    expect(auth.signingKeysPath).toBe('./signing_keys.json')
  })
})
