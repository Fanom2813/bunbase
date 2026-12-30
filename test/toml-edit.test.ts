import { expect, it } from 'bun:test'
import { explainedConfig } from '../src/node/config-file.js'
import { editToml, settingsIn, type Table } from '../src/node/toml-edit.js'

const FILE = `# mine
project_id = "x" # the name

[api]
# how many
max_rows = 10   # rows
schemas = [
  "public", # one
  "api",
]

[auth]
site_url = "https://a.example#x"
sms.enable_signup = false

# about mail
[auth.email]
otp_length = 6

[storage]
file_size_limit = "5MiB"
`

it('changes only the values asked for', () => {
  const after = editToml(FILE, [
    { path: ['api', 'max_rows'], value: 20 },
    { path: ['api', 'schemas'], value: ['public'] },
    { path: ['auth', 'site_url'], value: 'https://b.example' },
    { path: ['auth', 'sms', 'enable_signup'], value: true },
    { path: ['auth', 'jwt_expiry'], value: 60 },
    { path: ['auth', 'external', 'my.idp', 'enabled'], value: true },
  ])
  expect(after).toBe(FILE.replace('10   # rows', '20   # rows')
    .replace(/schemas = \[[^\]]*\]/, 'schemas = ["public"]')
    .replace('https://a.example#x', 'https://b.example')
    .replace('enable_signup = false', 'enable_signup = true\njwt_expiry = 60')
    .replace('otp_length = 6\n', 'otp_length = 6\n\n[auth.external."my.idp"]\nenabled = true\n'))
  expect(editToml('', [{ path: ['api', 'max_rows'], value: 1 }]).trim()).toBe('[api]\nmax_rows = 1')
})

it('fills the explained file, and refuses what it cannot change', () => {
  const settings: Table = { api: { max_rows: 5 }, auth: { site_url: 'https://a', email: { smtp: { host: 'h', port: 25 } }, sms: { twilio: { enabled: true } } }, storage: { buckets: { 'a b': { public: true } } } }
  const text = explainedConfig({ project_id: 'p' })
  const after = editToml(text, settingsIn(settings))
  expect(Bun.TOML.parse(after)).toEqual({ ...(Bun.TOML.parse(text) as object), ...(Bun.TOML.parse(editToml(after, settingsIn(settings))) as object) })
  expect((Bun.TOML.parse(after) as any).auth.email.smtp).toEqual({ host: 'h', port: 25 })
  // every explanation is still there
  const comments = (t: string) => t.split('\n').filter((l) => l.startsWith('# '))
  expect(comments(after)).toEqual(comments(text))
  expect(() => editToml('auth = { site_url = "x" }\n', [{ path: ['auth', 'site_url'], value: 'y' }])).toThrow('by hand')
})
