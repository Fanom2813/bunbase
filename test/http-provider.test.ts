import { describe, expect, it } from 'bun:test'
import { fill, HttpMailer, HttpSmsSender, validateHttpProvider } from '../src/auth/http-provider.js'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadProjectConfig } from '../src/node/load-config.js'

function loadProjectConfigFrom(toml: string) {
  const dir = mkdtempSync(join(tmpdir(), 'hp-'))
  try {
    mkdirSync(join(dir, 'supabase'))
    writeFileSync(join(dir, 'supabase', 'config.toml'), toml)
    return loadProjectConfig(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const record = () => {
  const calls: { url: string; init: RequestInit }[] = []
  const fetchImpl = (async (url: string, init: RequestInit) => (calls.push({ url, init }), new Response('{"ok":true}', { status: 202 }))) as unknown as typeof fetch
  return { calls, fetchImpl }
}

describe('your own SMS and mail service, from config.toml', () => {
  it('fills a JSON body with escaped values and sends the headers', async () => {
    const { calls, fetchImpl } = record()
    await new HttpSmsSender({ url: 'https://sms.example.com/send?to={{ .PhoneDigits }}', body: '{"to":"{{ .Phone }}","text":"{{ .Message }}"}', headers: { Authorization: 'Bearer k' } }, fetchImpl).send({ to: '+256700000001', body: 'Code "123456"\nbye' })
    expect(calls[0]!.url).toBe('https://sms.example.com/send?to=256700000001')
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ to: '+256700000001', text: 'Code "123456"\nbye' })
    expect((calls[0]!.init.headers as Record<string, string>)['Content-Type']).toBe('application/json')
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer k')
  })

  it('sends a form when the body is not JSON', async () => {
    const { calls, fetchImpl } = record()
    await new HttpSmsSender({ url: 'https://x.test/', body: 'to={{ .Phone }}&msg={{ .Message }}' }, fetchImpl).send({ to: '+1500', body: 'a b&c' })
    expect(calls[0]!.init.body).toBe('to=%2B1500&msg=a%20b%26c')
    expect((calls[0]!.init.headers as Record<string, string>)['Content-Type']).toBe('application/x-www-form-urlencoded')
  })

  it('mails with To, From, Subject, Text and Html', async () => {
    const { calls, fetchImpl } = record()
    await new HttpMailer({ url: 'https://mail.test/send', from: 'App <a@b.c>', body: '{"from":"{{ .From }}","to":"{{ .To }}","subject":"{{ .Subject }}","html":"{{ .Html }}"}' }, fetchImpl).send({ to: 'u@x.y', subject: 'Hi', text: 't', html: '<b>"x"</b>' })
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ from: 'App <a@b.c>', to: 'u@x.y', subject: 'Hi', html: '<b>"x"</b>' })
  })

  it('fails with the status only, not what the service said, when it does not answer 2xx', async () => {
    const fetchImpl = (async () => new Response('bad number', { status: 422 })) as unknown as typeof fetch
    await expect(new HttpSmsSender({ url: 'https://x.test/', body: '{}' }, fetchImpl).send({ to: '+1', body: 'x' })).rejects.toThrow(/answered 422$/)
  })

  it('logs who answered, never what they said unless asked, and then without the code or the number', async () => {
    const fetchImpl = (async () => new Response('bad number +256700000001 code 123456', { status: 422 })) as unknown as typeof fetch
    const logged: string[] = []
    const warn = console.warn
    console.warn = (m: string) => void logged.push(String(m))
    try {
      await new HttpSmsSender({ url: 'https://x.test/', body: '{}' }, fetchImpl).send({ to: '+256700000001', body: 'Code 123456', code: '123456' }).catch(() => {})
      process.env.BUNBASE_LOG_PROVIDER_BODY = '1'
      await new HttpSmsSender({ url: 'https://x.test/', body: '{}' }, fetchImpl).send({ to: '+256700000001', body: 'Code 123456', code: '123456' }).catch(() => {})
    } finally {
      console.warn = warn
      delete process.env.BUNBASE_LOG_PROVIDER_BODY
    }
    expect(logged[0]).toBe('  [http provider] x.test answered 422')
    expect(logged[1]).toContain('bad number [redacted] code [redacted]')
    expect(logged.join('')).not.toContain('123456')
  })

  it('refuses a url that is not http(s)', () => {
    expect(() => validateHttpProvider({ url: 'ftp://x' }, 'auth.sms.http')).toThrow('http or https')
    expect(() => validateHttpProvider({ url: 'nope' }, 'auth.sms.http')).toThrow('not a valid URL')
    expect(fill('{{ .A }}-{{.B}}', { A: '1' }, 'text')).toBe('1-')
  })

  it('is read from config.toml, secrets from env(NAME)', () => {
    process.env.MY_SMS_KEY = 'sekret'
    const cfg = loadProjectConfigFrom(`[auth.sms.http]
enabled = true
url = "https://sms.example.com/send"
body = '{"to":"{{ .Phone }}"}'
[auth.sms.http.headers]
Authorization = "Bearer env(MY_SMS_KEY)"
[auth.email.http]
url = "https://mail.example.com"
from = "App <a@b.c>"
`)
    expect(cfg.auth.smsHttp).toEqual({ enabled: true, url: 'https://sms.example.com/send', body: '{"to":"{{ .Phone }}"}', headers: { Authorization: 'Bearer sekret' } })
    expect(cfg.auth.emailHttp?.from).toBe('App <a@b.c>')
    delete process.env.MY_SMS_KEY
  })
})
