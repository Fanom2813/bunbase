/**
 * Your own SMS or mail service, with no code: one HTTP request that config.toml describes. Supabase has a fixed list of
 * providers (and a hook for the rest); this is for any service that takes a plain request.
 *
 *   [auth.sms.http]
 *   enabled = true
 *   url = "https://sms.example.com/v1/send"
 *   body = '{"to": "{{ .Phone }}", "text": "{{ .Message }}"}'
 *   [auth.sms.http.headers]
 *   Authorization = "Bearer env(MY_SMS_KEY)"
 *
 * Values are put into the body (and the URL) escaped for what it is: JSON, a form, or plain text.
 * `{{ .Phone }}` is the number with its `+`, `{{ .PhoneDigits }}` without. Mail has `{{ .To }}`, `{{ .From }}` (the sender
 * of `[auth.email.http] from`), `{{ .Subject }}`, `{{ .Text }}` and `{{ .Html }}`. Any 2xx answer is a delivery.
 */
import type { Mailer, MailMessage, SmsMessage, SmsSender } from '../types.js'

export interface HttpProviderConfig {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
  /** Default: JSON when the body starts with `{` or `[`, else a form. */
  contentType?: string
  /** Mail only: the sender, as `{{ .From }}`. */
  from?: string
}

type Kind = 'json' | 'form' | 'text'

const kindOf = (c: HttpProviderConfig): Kind => {
  const t = (c.contentType ?? '').toLowerCase()
  if (t.includes('json')) return 'json'
  if (t.includes('x-www-form-urlencoded')) return 'form'
  if (t) return 'text'
  return /^\s*[{[]/.test(c.body ?? '') ? 'json' : 'form'
}

const escaper: Record<Kind | 'url', (v: string) => string> = {
  json: (v) => JSON.stringify(v).slice(1, -1),
  form: encodeURIComponent,
  url: encodeURIComponent,
  text: (v) => v,
}

/** `{{ .Name }}` replaced by its value, escaped. A name that is not known stays empty. */
export function fill(template: string, values: Record<string, string>, how: Kind | 'url'): string {
  return template.replace(/\{\{\s*\.(\w+)\s*\}\}/g, (_m, name: string) => escaper[how](values[name] ?? ''))
}

export function validateHttpProvider(c: HttpProviderConfig, where: string): void {
  let u: URL
  try {
    u = new URL(c.url.replace(/\{\{[^}]*\}\}/g, 'x'))
  } catch {
    throw new Error(`${where}: url is not a valid URL: ${c.url}`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`${where}: url must be http or https`)
}

async function call(c: HttpProviderConfig, values: Record<string, string>, fetchImpl: typeof fetch): Promise<string> {
  const kind = kindOf(c)
  const method = (c.method ?? 'POST').toUpperCase()
  const headers: Record<string, string> = { ...(c.headers ?? {}) }
  const hasBody = c.body !== undefined && method !== 'GET' && method !== 'HEAD'
  if (hasBody && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) {
    headers['Content-Type'] = c.contentType ?? (kind === 'json' ? 'application/json' : kind === 'form' ? 'application/x-www-form-urlencoded' : 'text/plain')
  }
  const res = await fetchImpl(fill(c.url, values, 'url'), {
    method,
    headers,
    body: hasBody ? fill(c.body!, values, kind) : undefined,
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  })
  const text = await res.text().catch(() => '')
  if (res.status < 200 || res.status > 299) {
    // The log says who answered and how. What it said may repeat the code or the number, so it is logged only when asked for,
    // and then without the values that were sent.
    const host = new URL(fill(c.url, {}, 'url')).host
    let detail = ''
    if (text && process.env.BUNBASE_LOG_PROVIDER_BODY === '1') {
      detail = text
      for (const v of Object.values(values)) if (v.length > 2) detail = detail.split(v).join('[redacted]').split(JSON.stringify(v).slice(1, -1)).join('[redacted]')
      detail = `: ${detail.slice(0, 200).replace(/\s+/g, ' ')}`
    }
    console.warn(`  [http provider] ${host} answered ${res.status}${detail}`)
    throw new Error(`the service answered ${res.status}`)
  }
  return text
}

export class HttpSmsSender implements SmsSender {
  constructor(private cfg: HttpProviderConfig, private fetchImpl: typeof fetch = fetch) {}
  async send(msg: SmsMessage): Promise<void> {
    await call(this.cfg, { Phone: msg.to, PhoneDigits: msg.to.replace(/^\+/, ''), Message: msg.body, Code: msg.code ?? '', Channel: msg.channel ?? 'sms' }, this.fetchImpl)
  }
}

export class HttpMailer implements Mailer {
  constructor(private cfg: HttpProviderConfig, private fetchImpl: typeof fetch = fetch) {}
  async send(msg: MailMessage): Promise<void> {
    await call(this.cfg, { To: msg.to, From: this.cfg.from ?? '', Subject: msg.subject, Text: msg.text, Html: msg.html ?? '' }, this.fetchImpl)
  }
}
