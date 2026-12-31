/**
 * Local email inbox - the bunbase equivalent of Supabase local's Inbucket /
 * Mailpit. When no custom mailer is configured, outgoing auth emails (magic
 * links, OTP codes, password recovery, email-change confirmations) are captured
 * in memory and viewable at /inbox, so you can test those flows locally without
 * a real SMTP server.
 *
 * Dev-only by nature: it exposes email contents (including sign-in links) with
 * no auth, exactly like Inbucket. Not for production - provide your own
 * `mailer` there and no inbox is mounted.
 */
import type { MailMessage, Mailer, SmsMessage } from '../types.js'
import { button, card, container, document, empty, esc, heading, shell, STYLESHEET } from '../studio/ui.js'

/** What the page needs of Studio's pack: its stylesheet and fonts. */
interface Look {
  find(like: RegExp): string | undefined
  has(path: string): boolean
  read(path: string, brotli: boolean): Promise<{ body: Blob | Uint8Array }>
}

/** A captured message plus the link/code extracted from its body for the inbox UI. */
export interface InboxEntry extends MailMessage {
  id: string
  created_at: string
  /** first URL found in the body (the magic/confirm/recovery link), if any */
  link: string | null
  /** first 6-10 digit code found in the body (the OTP), if any */
  code: string | null
  /** how it would have been delivered: an email, or a text to a phone number */
  channel: 'email' | 'sms'
}

const CAP = 200

/**
 * In-memory {@link Mailer} that captures the most recent {@link CAP} messages
 * and serves the /inbox UI. Texts ({@link sendSms}, the SMS fallback) land in
 * the same list as mail: locally there is no phone to deliver to, and the code
 * is what a developer is after either way.
 */
export class InboxMailer implements Mailer {
  private messages: InboxEntry[] = []
  /** Studio's pack, for the look of the page; without it the page is plain */
  look?: () => Promise<Look>
  private pack?: Promise<Look | undefined>

  /** `passthrough` still receives every message (e.g. to also log to console). */
  constructor(
    private passthrough?: (msg: MailMessage) => void,
    private smsPassthrough?: (msg: SmsMessage) => void
  ) {}

  async send(msg: MailMessage): Promise<void> {
    this.capture(msg, 'email')
    this.passthrough?.(msg)
  }

  /** Capture a text as the SMS fallback. The number is the `to`, the body the `text`. */
  async sendSms(msg: SmsMessage): Promise<void> {
    this.capture({ to: msg.to, subject: 'SMS', text: msg.body }, 'sms')
    this.smsPassthrough?.(msg)
  }

  private capture(msg: MailMessage, channel: 'email' | 'sms'): void {
    this.messages.unshift({
      ...msg,
      id: crypto.randomUUID(),
      created_at: new Date().toISOString(),
      link: msg.text.match(/https?:\/\/\S+/)?.[0] ?? null,
      code: msg.text.match(/\b\d{6,10}\b/)?.[0] ?? null,
      channel,
    })
    if (this.messages.length > CAP) this.messages.length = CAP
  }

  list(): InboxEntry[] {
    return this.messages
  }
  clear(): void {
    this.messages = []
  }

  /** (not waited for long: a source checkout may be downloading it) */
  private studio(): Promise<Look | undefined> {
    this.pack ??= this.look?.().catch(() => void (this.pack = undefined))
    return Promise.race([this.pack, Bun.sleep(2000).then(() => undefined)])
  }

  /** Serve GET /inbox (HTML), GET /inbox/api/messages (JSON), DELETE (clear), and Studio's stylesheet and fonts under /inbox/assets/. */
  async serve(req: Request, url: URL): Promise<Response> {
    const path = url.pathname
    const method = req.method.toUpperCase()
    if (path === '/inbox' || path === '/inbox/') {
      const css = (await this.studio())?.find(STYLESHEET)
      return new Response(inboxPage(this.messages, css && `inbox/${css}`), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
    }
    const file = /^\/inbox\/(assets\/(?:\w+\/)*[\w.-]+\.(woff2|css))$/.exec(path)
    const pack = file && (await this.studio())
    if (file && pack?.has(file[1])) {
      const { body } = await pack.read(file[1], false)
      const css = file[2] === 'css'
      // its fonts are asked for here too
      const content = css ? (await new Response(body as BodyInit).text()).replaceAll('url(/assets/', 'url(/inbox/assets/') : body
      return new Response(content as BodyInit, { headers: { 'content-type': css ? 'text/css; charset=utf-8' : 'font/woff2', 'cache-control': 'public, max-age=31536000, immutable' } })
    }
    if (path === '/inbox/api/messages') {
      if (method === 'DELETE') {
        this.clear()
        return new Response(null, { status: 204 })
      }
      return new Response(JSON.stringify({ messages: this.messages }), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })
    }
    return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } })
  }
}

/** The page, made of Studio's parts. It asks for itself now and then, and takes over the new list. */
function inboxPage(messages: InboxEntry[], css?: string): string {
  const one = (m: InboxEntry): string =>
    card(
      `<div class="flex items-baseline justify-between gap-4"><h2 class="text-sm font-medium text-foreground min-w-0 break-words">${esc(m.channel === 'sms' ? 'SMS' : m.subject)}</h2><time class="shrink-0 text-xs text-foreground-lighter" datetime="${m.created_at}">${m.created_at.slice(11, 19)}</time></div><p class="text-sm text-foreground-lighter">To ${esc(m.to)}</p><p class="mt-3 text-sm text-foreground-light whitespace-pre-wrap break-words">${esc(m.text)}</p>`,
      m.code || m.link
        ? `<div class="flex flex-wrap items-center gap-2">${m.code ? button(esc(m.code), { icon: 'copy', type: 'button', more: `data-code="${esc(m.code)}" title="Copy the code"` }) : ''}${m.link ? button('Open link', { variant: 'primary', href: m.link, more: 'target="_blank" rel="noreferrer"' }) : ''}</div>`
        : ''
    )
  const list = messages.length ? messages.map(one).join('') : empty('mail', 'No messages yet', 'Trigger a magic link, OTP, password reset, or phone sign-in, and it shows up here.')
  const clear = button('Clear', { icon: 'trash', type: 'button', more: 'id="clear"' })
  return document(
    'Inbox',
    shell(container(`${heading('Inbox', 'Emails and texts of Auth on this computer. They are not sent to anybody.', clear)}<div id="list" class="py-12 flex flex-col gap-4">${list}</div>`), { crumb: 'Inbox', home: '/inbox' }),
    {
      css,
      favicon: 'data:,',
      script: `const times=()=>document.querySelectorAll('time').forEach(t=>{t.textContent=new Date(t.dateTime).toLocaleTimeString()});times();
const load=async()=>{try{const next=new DOMParser().parseFromString(await(await fetch('/inbox')).text(),'text/html').getElementById('list').innerHTML;if(next!==was){was=next;document.getElementById('list').innerHTML=next;times()}}catch{}};let was='';
document.getElementById('clear').addEventListener('click',async()=>{await fetch('/inbox/api/messages',{method:'DELETE'});load()});
addEventListener('click',e=>{const b=e.target.closest('[data-code]');if(b)navigator.clipboard?.writeText(b.dataset.code)});
setInterval(load,4000);`,
    }
  )
}
