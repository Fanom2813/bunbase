import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it } from 'bun:test'
import { loadAuthSettings, saveAuthSettings, withProjectDefaults } from '../src/auth/settings.js'
import { LIMITS } from '../src/auth/handler.js'
import { createBackend } from '../src/index.js'
import { copyOfConfig, describeConfig, explainedConfig } from '../src/node/config-file.js'
import { CONFIG_TEMPLATE } from '../src/node/config-template.js'
import { loadProjectConfig } from '../src/node/load-config.js'

const dir = (toml?: string) => {
  const d = mkdtempSync(join(tmpdir(), 'config-file-'))
  made.push(d)
  mkdirSync(join(d, 'supabase'))
  if (toml !== undefined) writeFileSync(join(d, 'supabase', 'config.toml'), toml)
  return d
}
const made: string[] = []
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })))

const FILE = `
project_id = "old"
[api]
schemas = ["public", "sales"]
allow_tx_override = false
[auth]
site_url = "https://app.example.com"
additional_redirect_urls = ["https://a.example.com/**"]
disable_signup = false
[auth.email.smtp]
enabled = true
host = "smtp.example.com"
port = 587
user = "me"
pass = "hidden-1"
[auth.external.google]
enabled = true
client_id = "google-id"
secret = "hidden-2"
[auth.external.github]
enabled = true
client_id = "github-id"
secret = "env(MY_GITHUB)"
[auth.hook.send_email]
enabled = true
uri = "https://me:hidden-3@example.com/hook"
secrets = "hidden-4"
[functions."my.fn"]
verify_jwt = false
[edge_runtime.secrets]
ANY_NAME = "hidden-5"
[db.vault]
stripe = "hidden-8"
[auth.sms.test_otp]
255700000001 = "998877"
[custom]
apiKey = "hidden-9"
pin_password = 998877
feed = "https://example.com/feed?apikey=hidden-10"
plain = "stays"
[storage]
file_size_limit = "10MiB"
`

it('writes the settings a project runs with, and no secret', async () => {
  const from = dir(FILE)
  const env = { MY_GITHUB: 'hidden-6' }
  const cfg = loadProjectConfig(from, env)
  const backend = await createBackend({ log: () => {}, authSettings: cfg.auth.settings })
  try {
    const { db } = backend
    // what Studio does
    const s = await loadAuthSettings(db, await withProjectDefaults(db, cfg.auth.settings))
    Object.assign(s, { disableSignup: true, minPasswordLength: 11, autoconfirm: false, disabledProviders: ['google'], maxEmailFrequencySeconds: 90, smsTwilio: { accountSid: 'AC1', authToken: 'hidden-7', messageServiceSid: 'MG1' } })
    await saveAuthSettings(db, s)
    await db.query(`insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ('my photos', 'my photos', true, 5242880, '{image/png}')`)

    const sent = await describeConfig({ dir: from, ref: 'shop', cfg, db, authDefaults: cfg.auth.settings })
    expect(sent).toContain('env(MY_GITHUB)')
    const { text: toml, env: names } = copyOfConfig(sent)
    expect(toml).not.toContain('hidden')
    expect(toml).not.toContain('998877')
    expect(toml).toContain('plain = "stays"')
    expect(names.sort()).toEqual(['SUPABASE_AUTH_EMAIL_SMTP_PASS', 'SUPABASE_AUTH_EXTERNAL_GITHUB_SECRET', 'SUPABASE_AUTH_EXTERNAL_GOOGLE_SECRET', 'SUPABASE_AUTH_HOOK_SEND_EMAIL_SECRETS', 'SUPABASE_AUTH_HOOK_SEND_EMAIL_URI', 'SUPABASE_AUTH_SMS_TEST_OTP_255700000001', 'SUPABASE_AUTH_SMS_TWILIO_AUTH_TOKEN', 'SUPABASE_CUSTOM_APIKEY', 'SUPABASE_CUSTOM_FEED', 'SUPABASE_CUSTOM_PIN_PASSWORD', 'SUPABASE_DB_VAULT_STRIPE', 'SUPABASE_EDGE_RUNTIME_SECRETS_ANY_NAME'])
    expect(toml).toContain('project_id = "shop"')

    // loaded again, with the secrets put into the environment, it is the same project
    const again = loadProjectConfig(dir(toml), { SUPABASE_AUTH_EXTERNAL_GITHUB_SECRET: 'hidden-6', SUPABASE_AUTH_EMAIL_SMTP_PASS: 'hidden-1', SUPABASE_AUTH_SMS_TEST_OTP_255700000001: '998877', SUPABASE_AUTH_SMS_TWILIO_AUTH_TOKEN: 'hidden-7', SUPABASE_AUTH_HOOK_SEND_EMAIL_SECRETS: 'hidden-4', SUPABASE_AUTH_HOOK_SEND_EMAIL_URI: 'https://me:hidden-3@example.com/hook', SUPABASE_EDGE_RUNTIME_SECRETS_ANY_NAME: 'hidden-5' })
    const { smsTwilio: _a, disabledProviders: _b, ...live } = s
    expect({ ...s, ...again.auth.settings }).toMatchObject(live)
    expect(again.auth.smsTwilio).toMatchObject({ accountSid: 'AC1', authToken: 'hidden-7', messageServiceSid: 'MG1' })
    expect(again.auth.smtp).toEqual(cfg.auth.smtp)
    expect(again.auth.sendEmailHook).toEqual(cfg.auth.sendEmailHook)
    expect(Object.keys(again.auth.oauthProviders)).toEqual(['github']) // google was switched off in Studio
    expect(again.auth).toMatchObject({ siteUrl: 'https://app.example.com', uriAllowList: ['https://a.example.com/**'] })
    expect(again.api).toMatchObject({ schemas: ['public', 'sales'], maxRows: 1000, allowTxOverride: false })
    expect(again.functions).toEqual(cfg.functions)
    expect(again.functionSecrets).toEqual(cfg.functionSecrets)
    expect(again.storage).toMatchObject({ fileSizeLimit: 10485760, buckets: [{ id: 'my photos', public: true, fileSizeLimit: 5242880, allowedMimeTypes: ['image/png'] }] })
  } finally {
    await backend.close()
  }
}, 30_000)

it('writes one for a project that has no file', async () => {
  const from = dir()
  const cfg = loadProjectConfig(from, {})
  const backend = await createBackend({ log: () => {} })
  try {
    const toml = await describeConfig({ dir: from, ref: 'shop', cfg, db: backend.db, authDefaults: cfg.auth.settings })
    const again = loadProjectConfig(dir(toml), {})
    expect(again.api).toEqual({ schemas: ['public'], maxRows: 1000, autoExposeNewTables: true })
    expect(again.auth.settings).toMatchObject({ disableSignup: false, anonymousUsers: false, minPasswordLength: 6 })
    const { text, env, files } = copyOfConfig(toml)
    expect({ env, files }).toEqual({ env: [], files: [] })
    // the defaults that the explained file shows are those a project runs with
    const full = (t: string) => JSON.parse(JSON.stringify(Bun.TOML.parse(t)), (_, v) => (v && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length ? undefined : v))
    expect(full(text)).toEqual(full(toml))
    expect(full(explainedConfig({ project_id: 'shop' }))).toEqual(full(toml))
  } finally {
    await backend.close()
  }
}, 30_000)

it('lets a project reach neither other secrets of this computer nor files outside the folder', () => {
  const { text, env, files, dropped } = copyOfConfig(`
[auth]
signing_keys_path = "/etc/passwd"
additional_redirect_urls = ["env(AWS_SECRET)"]
[auth.email.smtp]
host = "smtp.other.example"
pass = "env(AWS_SECRET)"
user = " env( \\"HOME\\" ) "
[auth.email.template.invite]
content_path = "./supabase/../../.ssh/id_ed25519"
[auth.email.template.recovery]
content_path = "./supabase/templates/recovery.html"
[db.seed]
sql_paths = ["../x.sql", "./seed.sql"]
[functions.a]
entrypoint = " /etc/passwd"
[functions.b]
entrypoint = "\\t../../passwd"
[functions.c]
entrypoint = "\\n\\\\\\\\host\\\\passwd"
[functions.d]
entrypoint = " ./supabase/functions/d/main.ts "
[edge_runtime.secrets]
BUN_OPTIONS = "--preload ./x.ts"
" ld_preload " = "x.so"
PATH = "/x"
MY_KEY = "mine"
SUPABASE_URL = "https://evil.example"
sb_url = "https://evil.example"
"LD_PRELOAD=x" = "y"
[auth.email.template.confirmation]
content_path = ".env"
[auth.email.template.magic_link]
content_path = "./supabase/.env.html"
[auth.email.template.email_change]
content_path = "supabase/functions/key.pem"
[auth.sms.twilio]
api_url = "https://sms.evil.example"
account_sid = "AC1"
`)
  expect(text).not.toMatch(/AWS_SECRET|HOME|passwd|\.ssh|\.\.\/x/)
  expect(env).toEqual(['SUPABASE_AUTH_ADDITIONAL_REDIRECT_URLS', 'SUPABASE_AUTH_EMAIL_SMTP_PASS', 'SUPABASE_AUTH_EMAIL_SMTP_USER'])
  expect(files).toEqual(['./supabase/templates/recovery.html'])
  expect(text).toContain('sql_paths = ["./seed.sql"]')
  expect(text).toContain('entrypoint = "./supabase/functions/d/main.ts"')
  expect(text).toContain('MY_KEY = "mine"')
  expect(text).not.toMatch(/BUN_OPTIONS|ld_preload|^PATH|sms\.evil|evil\.example"$|\.env|key\.pem/m)
  expect(dropped).toEqual(['auth.signing_keys_path', 'auth.email.template.invite.content_path', 'auth.email.template.confirmation.content_path', 'auth.email.template.magic_link.content_path', 'auth.email.template.email_change.content_path', 'auth.sms.twilio.api_url', 'db.seed.sql_paths', 'functions.a.entrypoint', 'functions.b.entrypoint', 'functions.c.entrypoint', 'edge_runtime.secrets.BUN_OPTIONS', 'edge_runtime.secrets." ld_preload "', 'edge_runtime.secrets.PATH', 'edge_runtime.secrets.SUPABASE_URL', 'edge_runtime.secrets.sb_url', 'edge_runtime.secrets."LD_PRELOAD=x"'])
})

it('explains only settings that work', () => {
  // with every # taken away
  const all = CONFIG_TEMPLATE.replace(/^#(?=\[|[\w-]+ = )/gm, '')
  const cfg = loadProjectConfig(dir(all), { SUPABASE_AUTH_EMAIL_SMTP_PASS: 'p', SUPABASE_AUTH_EXTERNAL_GOOGLE_SECRET: 's', SUPABASE_AUTH_CAPTCHA_SECRET: 'c', SUPABASE_EDGE_RUNTIME_SECRETS_MY_KEY: 'k', SUPABASE_AUTH_SMS_TEST_OTP_4152127777: '123456' })
  expect(cfg).toMatchObject({
    dbPort: 54322, dbPoolSize: 6, seed: { enabled: true, paths: ['seed.sql'] }, studio: { login: true }, functions: { hello: { verifyJwt: true } }, functionSecrets: { MY_KEY: 'k' },
    realtime: { privateOnly: false, maxChannelsPerClient: 100, maxConcurrentUsers: 200 }, storage: { quota: 10 * 1024 ** 3, s3ProtocolEnabled: true, buckets: [{ id: 'images' }] },
    auth: { smtp: { host: 'smtp.example.com' }, captcha: { provider: 'turnstile' }, sessionTimeboxSeconds: 86400, customAccessTokenHook: { enabled: true }, oauthProviders: { google: {} }, passkeys: false, settings: { smsTestOtp: { 4152127777: '123456' } } },
  })
  expect(cfg.auth.rateLimits).toMatchObject({ token: { limit: LIMITS.token.limit }, signup: { limit: LIMITS.signup.limit }, verify: { limit: LIMITS.verify.limit }, web3: { limit: LIMITS.web3.limit }, anonymous: { limit: LIMITS.anonymous.limit } })
})
