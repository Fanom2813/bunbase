/**
 * Auth mails. A project supplies HTML per type, as Go templates with GoTrue's variables (`{{ .ConfirmationURL }}`, `{{ .Token }}`,
 * `{{ .TokenHash }}`, …), so the same templates work here and on Supabase; what it doesn't supply is sent as below.
 */
import type { MailTemplate } from './gotrue/config.js'

/** The email types a project can override. Keys match Supabase's config.toml. */
export type EmailTemplateName = MailTemplate

/** One override: the body, and optionally the subject line. */
export interface EmailTemplate {
  /** HTML body with `{{ .Variable }}` placeholders. */
  content?: string
  /** Subject line; the built-in default is used when absent. */
  subject?: string
}

export type EmailTemplates = Partial<Record<EmailTemplateName, EmailTemplate>>

/**
 * A link and the code beside it, where the code alone will do. No images, stylesheets or fonts: they get stripped or land mail in spam.
 * The link is a real `<a href>`, as clients that look for addresses in plain text cut long ones short.
 */
const mail = (lead: string, action: string, withCode: boolean): string =>
  [
    `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.5;color:#1a1a1a">`,
    `<p style="margin:0 0 20px">${lead}</p>`,
    ...(action ? [`<p style="margin:0 0 24px"><a href="{{ .ConfirmationURL }}" style="display:inline-block;padding:12px 20px;background:#1a1a1a;color:#fff;text-decoration:none;border-radius:8px">${action}</a></p>`] : []),
    ...(action && withCode ? [`<p style="margin:0 0 8px;color:#666;font-size:14px">Or use this code:</p>`] : []),
    ...(withCode ? [`<p style="margin:0 0 24px;font-size:24px;letter-spacing:3px;font-weight:600">{{ .Token }}</p>`] : []),
    ...(action ? [`<p style="margin:0;color:#888;font-size:13px">If the button does not work, copy this address into your browser:<br><span style="word-break:break-all">{{ .ConfirmationURL }}</span></p>`] : []),
    `</div>`,
  ].join('')

/** (no code to reset a password with: it would be a far weaker key to an account than the link; and someone invited has nowhere to type one) */
export const DEFAULT_EMAILS: EmailTemplates = {
  confirmation: { subject: 'Confirm your email', content: mail('Confirm your email address with this link:', 'Confirm your email', true) },
  magic_link: { subject: 'Your login code', content: mail('Sign in with this link:', 'Sign in', true) },
  recovery: { subject: 'Reset your password', content: mail('Reset your password with this link:', 'Reset your password', false) },
  invite: { subject: "You've been invited", content: mail("You've been invited. Accept with this link:", 'Accept the invitation', false) },
  email_change: { subject: 'Confirm your email change', content: mail('Confirm {{ .NewEmail }} as your new email address with this link:', 'Confirm the change', true) },
  reauthentication: { subject: 'Confirm reauthentication', content: mail('Enter this code to confirm it is you:', '', true) },
}

/**
 * A plain-text companion for an HTML template, so the message is still
 * multipart: some clients prefer text, and a text part is one of the things
 * spam filters look for.
 */
export function htmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    // keep the href of a link, which is the whole point of these emails
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => {
      const text = label.replace(/<[^>]+>/g, '').trim()
      return text && !text.includes(href) ? `${text}: ${href}` : href
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(?:x([0-9a-f]+)|(\d+));/gi, (_m, hex?: string, dec?: string) => String.fromCodePoint(hex ? parseInt(hex, 16) : Number(dec)))
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
