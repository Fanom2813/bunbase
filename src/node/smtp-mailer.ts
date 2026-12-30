/**
 * SMTP transport — the way a project sends its own auth email.
 *
 * This is the one that makes bunbase self-sufficient. A provider-specific
 * client (see {@link import('../auth/resend.js').ResendMailer}) makes our
 * choice of vendor everyone else's problem: to send real mail you would have to
 * open an account with the one provider we happened to implement. SMTP is a
 * protocol rather than a vendor, and every provider speaks it - SES, Postmark,
 * Mailgun, Resend, or a mail server the operator runs - so one implementation
 * covers all of them. It is also what GoTrue does, which keeps a project's
 * `[auth.email.smtp]` block portable between bunbase and Supabase.
 *
 * Node-only, and imported lazily: `nodemailer` reaches for `node:net`/`node:tls`,
 * which the browser build must never pull in.
 */
import type { MailMessage, Mailer } from '../types.js'

/** `[auth.email.smtp]`, using Supabase's key names. */
export interface SmtpConfig {
  host: string
  port: number
  user?: string
  pass?: string
  /** Address mail is sent from; GoTrue calls this admin_email. */
  adminEmail: string
  /** Display name shown beside the address. */
  senderName?: string
  /**
   * Implicit TLS from the first byte (port 465). Left unset, this follows the
   * port, and STARTTLS is negotiated on the usual submission ports - which is
   * what nearly every provider expects on 587.
   */
  secure?: boolean
}

/** Minimal shape we use from nodemailer, so the import stays type-safe without the dependency. */
interface Transporter {
  sendMail(opts: { from: string; to: string; subject: string; text: string; html?: string }): Promise<unknown>
  close(): void
}

/** Emails close together share connections, as connecting and signing in takes longer than sending. More than this many wait their turn. */
const MAX_CONNECTIONS = 20
/** How long unused connections stay open: far less than mail servers allow, so that none hangs up as we start to send. */
const IDLE_MS = 5000

/**
 * Whether the server closed the connection, which a shared one may do at any time: worth one more try. Should it have taken
 * the email just before, the user gets the same one twice, which is better than none.
 */
const hungUp = (e: { code?: string; responseCode?: number }): boolean => e.code === 'ECONNECTION' || e.code === 'ESOCKET' || e.responseCode === 421

export class SmtpMailer implements Mailer {
  private transporter: Transporter | undefined
  /** emails on their way */
  private sending = 0
  private idle: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly cfg: SmtpConfig,
    private readonly idleMs = IDLE_MS
  ) {
    if (!cfg.host) throw new Error('SMTP: host is required')
    if (!cfg.adminEmail) throw new Error('SMTP: admin_email is required (the address mail is sent from)')
    if (!Number.isFinite(cfg.port) || cfg.port <= 0) throw new Error(`SMTP: invalid port ${cfg.port}`)
  }

  /** `Display Name <address>` when a name is configured, otherwise the bare address. */
  get from(): string {
    return this.cfg.senderName ? `${this.cfg.senderName} <${this.cfg.adminEmail}>` : this.cfg.adminEmail
  }

  /**
   * Built on first send, not in the constructor: the process should start even
   * when the mail server is unreachable, and an unsendable email should fail
   * the request that asked for it rather than the whole server.
   */
  private async transport(): Promise<Transporter> {
    if (this.transporter) return this.transporter
    let nodemailer: { createTransport(opts: unknown): Transporter }
    try {
      nodemailer = (await import('nodemailer')) as unknown as { createTransport(opts: unknown): Transporter }
    } catch {
      throw new Error(
        'SMTP is configured but the `nodemailer` package is not installed. Install it, or remove [auth.email.smtp].'
      )
    }
    const { host, port, user, pass, secure } = this.cfg
    // (another email may have made it while this one waited for the import)
    this.transporter ??= nodemailer.createTransport({
      host,
      port,
      // 465 is implicit TLS; everything else negotiates STARTTLS.
      secure: secure ?? port === 465,
      pool: true,
      maxConnections: MAX_CONNECTIONS,
      // what it does by itself when a connection closes: not forever, which is its default
      maxRequeues: 1,
      ...(user || pass ? { auth: { user, pass } } : {}),
    })
    return this.transporter
  }

  async send(msg: MailMessage): Promise<void> {
    clearTimeout(this.idle)
    this.sending++
    try {
      const transporter = await this.transport()
      const mail = { from: this.from, to: msg.to, subject: msg.subject, text: msg.text, ...(msg.html ? { html: msg.html } : {}) }
      await transporter.sendMail(mail).catch((e) => {
        if (!hungUp(e)) throw e
        return transporter.sendMail(mail)
      })
    } finally {
      if (--this.sending === 0) {
        this.idle = setTimeout(() => {
          this.transporter?.close()
          this.transporter = undefined
        }, this.idleMs)
        this.idle.unref()
      }
    }
  }
}
