/** What the auth server writes to people: links and codes by mail, codes by phone, and word of changes to their account. */
import type { Call } from './api.js'
import type { MailTemplate, Notification, SmsChannel } from './config.js'
import { generateOtp, tokenHash } from './crypto.js'
import { badRequest, HttpError, internal, tooMany, unprocessable } from './errors.js'
import { runHook } from './hooks.js'
import { goEscape, userJson } from './json.js'
import { createOneTimeToken, PKCE_PREFIX, updateOnly, type Json, type OneTimeTokenType, type Tx, type User } from './models.js'

// ── templates ──
const DEFAULTS: Record<MailTemplate, [subject: string, body: string]> = {
  invite: ["You've been invited", `<h2>You've been invited</h2>

<p>You've been invited to create an account. Follow the link below to accept.</p>
<p><a href="{{ .ConfirmationURL }}">Accept invitation</a></p>`],
  confirmation: ['Confirm your email address', `<h2>Confirm your email address</h2>

<p>Follow the link below to confirm this email address and finish signing up.</p>
<p><a href="{{ .ConfirmationURL }}">Confirm email address</a></p>
`],
  recovery: ['Reset your password', `<h2>Reset your password</h2>

<p>We received a request to reset your password. Follow the link below to choose a new one.</p>
<p><a href="{{ .ConfirmationURL }}">Reset password</a></p>
<p>If you didn't request this, you can safely ignore this email.</p>`],
  magic_link: ['Your sign-in link', `<h2>Your sign-in link</h2>

<p>Follow the link below to sign in. This link expires shortly and can only be used once.</p>
<p><a href="{{ .ConfirmationURL }}">Sign in</a></p>`],
  email_change: ['Confirm your new email address', `<h2>Confirm your new email address</h2>

<p>Follow the link below to confirm {{ .NewEmail }} as your new email address.</p>
<p><a href="{{ .ConfirmationURL }}">Confirm new email address</a></p>
<p>If you didn't request this change, you can safely ignore this email.</p>`],
  reauthentication: ['{{ .Token }} is your verification code', `<h2>Your verification code</h2>

<p>Use the code below to verify your identity. It expires shortly.</p>
<p>{{ .Token }}</p>`],
  password_changed_notification: ['Your password was changed', `<h2>Your password was changed</h2>

<p>The password for your account was recently changed.</p>
<p>If you didn't make this change, reset your password and contact support immediately.</p>
`],
  email_changed_notification: ['Your email address was changed', `<h2>Your email address was changed</h2>

<p>The email address for your account was changed from {{ .OldEmail }} to {{ .Email }}.</p>
<p>If you didn't make this change, contact support immediately.</p>
`],
  phone_changed_notification: ['Your phone number was changed', `<h2>Your phone number was changed</h2>

<p>The phone number for your account was changed from {{ .OldPhone }} to {{ .Phone }}.</p>
<p>If you didn't make this change, contact support immediately.</p>
`],
  identity_linked_notification: ['A new sign-in method was linked to your account', `<h2>A new sign-in method was linked</h2>

<p>Your {{ .Provider }} account was linked as a new sign-in method for {{ .Email }}.</p>
<p>If you didn't make this change, contact support immediately.</p>
`],
  identity_unlinked_notification: ['A sign-in method was removed from your account', `<h2>A sign-in method was removed</h2>

<p>Your {{ .Provider }} account was removed as a sign-in method for {{ .Email }}.</p>
<p>If you didn't make this change, contact support immediately.</p>
`],
  mfa_factor_enrolled_notification: ['A new verification method was added to your account', `<h2>A new verification method was added</h2>

<p>Sign-in verification method {{ .FactorType }} was added to your account.</p>
<p>If you didn't make this change, contact support immediately.</p>
`],
  mfa_factor_unenrolled_notification: ['A verification method was removed from your account', `<h2>A verification method was removed</h2>

<p>Sign-in verification method {{ .FactorType }} was removed from your account.</p>
<p>If you didn't make this change, contact support immediately.</p>
`],
}

type Node = string | { field: string } | { cond: string; then: Node[]; else: Node[] }
/** The part of Go's templates that mail templates use: `{{ .Field.Sub }}` and `{{ if }}…{{ else }}…{{ end }}` with eq, ne, and, or, not. */
function parse(source: string): Node[] {
  const root: Node[] = []
  const open: { node: { then: Node[]; else: Node[] }; back: Node[]; chained: boolean }[] = []
  let out = root
  let last = 0
  for (const m of source.matchAll(/\{\{(- )?\s*([^]*?)\s*( -)?\}\}/g)) {
    const before = source.slice(last, m.index)
    out.push(m[1] ? before.trimEnd() : before)
    last = m.index + m[0].length
    if (m[3]) while (/\s/.test(source[last] ?? '')) last++
    const action = m[2]
    if (action.startsWith('/*')) continue
    const [, orElse, cond] = /^(else\s+)?if\s+([^]+)$/.exec(action) ?? []
    if (orElse || action === 'else') {
      if (open.length === 0) throw new Error('unexpected {{else}}')
      out = open.at(-1)!.node.else
    }
    if (cond) {
      const node = { cond, then: [], else: [] }
      out.push(node)
      open.push({ node, back: out, chained: !!orElse })
      out = node.then
    } else if (action === 'end') {
      let closed = open.pop()
      while (closed?.chained) closed = open.pop()
      if (!closed) throw new Error('unexpected {{end}}')
      out = closed.back
    } else if (action !== 'else') {
      if (!/^\.[\w.]*$|^index\s/.test(action)) throw new Error(`unsupported template action {{ ${action} }}`)
      out.push({ field: action })
    }
  }
  if (open.length > 0) throw new Error('unexpected EOF: missing {{end}}')
  out.push(source.slice(last))
  return root
}
function valueOf(expr: string, data: Json): unknown {
  const e = expr.trim().replace(/^\(([^()]*)\)$/, '$1')
  if (/^"[^]*"$/.test(e)) return JSON.parse(e)
  if (/^-?\d+(\.\d+)?$/.test(e)) return Number(e)
  if (e === 'true' || e === 'false') return e === 'true'
  if (e.startsWith('.')) return e.split('.').slice(1).filter(Boolean).reduce<unknown>((v, name) => (v !== null && typeof v === 'object' && Object.hasOwn(v, name) ? (v as Json)[name] : undefined), data)
  const [fn, ...args] = e.match(/\([^()]*\)|"(?:[^"\\]|\\.)*"|\S+/g) ?? []
  const values = args.map((a) => valueOf(a, data))
  const truth = (v: unknown) => !!v && !(typeof v === 'object' && Object.keys(v).length === 0)
  if (fn === 'index') return values.slice(1).reduce<unknown>((v, key) => (v !== null && typeof v === 'object' && Object.hasOwn(v, String(key)) ? (v as Json)[String(key)] : undefined), values[0])
  if (fn === 'eq') return values.slice(1).some((v) => v === values[0])
  if (fn === 'ne') return values[0] !== values[1]
  if (fn === 'not') return !truth(values[0])
  if (fn === 'and') return values.find((v) => !truth(v)) ?? values.at(-1)
  if (fn === 'or') return values.find(truth) ?? values.at(-1)
  throw new Error(`function "${fn}" not defined`)
}
const HTML: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&#34;', "'": '&#39;' }
const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => HTML[c])
/** @param html whether values must not be able to add markup */
export function renderTemplate(source: string, data: Json, html: boolean): string {
  const show = (v: unknown): string => {
    const s = v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
    return html ? escapeHtml(s) : s
  }
  const render = (nodes: Node[]): string =>
    nodes.map((n) => {
      if (typeof n === 'string') return n
      if ('field' in n) return show(valueOf(n.field, data))
      const v = valueOf(n.cond, data)
      return render(v && !(typeof v === 'object' && Object.keys(v).length === 0) ? n.then : n.else)
    }).join('')
  return render(parse(source))
}

async function deliver(k: Call, userId: string, to: string, name: MailTemplate, data: Json): Promise<void> {
  const [subject, body] = DEFAULTS[name]
  const { subjects, templates } = k.c.mailer
  const render = (own: string | undefined, fallback: string, html: boolean): string => {
    if (!own) return renderTemplate(fallback, data, html)
    try {
      return renderTemplate(own, data, html)
    } catch (e) {
      console.warn(`[bunbase] auth: the project's "${name}" mail template cannot be used, sending the default:`, (e as Error).message)
      return renderTemplate(fallback, data, html)
    }
  }
  const headers = Object.fromEntries(Object.entries(k.c.mailer.headers).map(([h, values]) => [h, values.map((v) => v.replaceAll('$messageType', name))]))
  await k.c.mailer.send({ to, subject: render(subjects[name], subject, false), html: render(templates[name], body, true), type: name, headers, userId, data })
}

// ── links ──
type LinkKind = 'invite' | 'signup' | 'recovery' | 'magiclink' | 'email_change'
const PATHS = { invite: 'invite', signup: 'confirmation', recovery: 'recovery', magiclink: 'recovery', email_change: 'email_change' } as const
export function actionLink(k: Call, kind: LinkKind, hash: string, redirectTo: string): string {
  const path = k.c.mailer.urlPaths[PATHS[kind]]
  const query = `token=${goEscape(k.linkToken(hash))}&type=${goEscape(kind)}&redirect_to=${/[&=#]/.test(redirectTo) ? goEscape(redirectTo) : redirectTo}`
  const url = new URL(path.replace(/\?[^]*$/, ''), k.externalUrl)
  return `${url.origin === 'null' ? `${url.protocol}//${url.host}` : url.origin}${url.pathname}?${query}`
}

// ── sending ──
type Action = 'signup' | 'invite' | 'recovery' | 'magiclink' | 'email_change' | 'reauthentication' | Notification
interface Letter {
  action: Action
  otp?: string
  otpNew?: string
  hash?: string
  oldEmail?: string
  oldPhone?: string
  provider?: string
  factorType?: string
  to?: string
}
class RateLimited extends Error {}

function checkAuthorized(k: Call, email: string): void {
  const { authorizedAddresses: list } = k.c.external.email
  const plain = email.replace(/[+][^@]+@/, '@').toLowerCase()
  if (email && list.length > 0 && !list.some((a) => a.toLowerCase() === plain)) throw badRequest('email_address_not_authorized', `Email address ${JSON.stringify(email)} cannot be used as it is not authorized`)
}

async function send(k: Call, tx: Tx, u: User, l: Letter): Promise<void> {
  const { mailer, hooks, siteUrl, emailsSent } = k.c
  const redirectTo = await k.referrer()
  const to = l.to || u.email || ''
  if (l.action === 'email_change') {
    checkAuthorized(k, u.email_change ?? '')
    if (mailer.secureEmailChange) checkAuthorized(k, u.email ?? '')
  } else checkAuthorized(k, to)
  if (emailsSent.events === 0) throw new RateLimited()
  if (!mailer.autoconfirm && !k.shared.limits.allowMessage('email', emailsSent)) throw new RateLimited()

  const secureChange = l.action === 'email_change' && mailer.secureEmailChange && !!u.email
  if (hooks.send_email) {
    const token = l.action === 'email_change' && !secureChange ? l.otpNew! : (l.otp ?? '')
    await runHook(k, tx, 'send_email', {
      user: userJson(u),
      email_data: {
        token, token_hash: k.linkToken(l.hash ?? ''), redirect_to: redirectTo, email_action_type: l.action, site_url: k.externalUrl, token_new: secureChange ? l.otpNew! : '',
        token_hash_new: secureChange ? k.linkToken(u.email_change_token_current ?? '') : '', old_email: l.oldEmail ?? '', old_phone: l.oldPhone ?? '', provider: l.provider ?? '', factor_type: l.factorType ?? '',
      },
    })
    return
  }
  const about: Json = { SiteURL: siteUrl, Email: u.email ?? '', Data: u.raw_user_meta_data ?? {} }
  switch (l.action) {
    case 'signup':
    case 'invite':
    case 'recovery':
    case 'magiclink': {
      const name = l.action === 'signup' ? 'confirmation' : l.action === 'magiclink' ? 'magic_link' : l.action
      return deliver(k, u.id, to, name, { ...about, ConfirmationURL: actionLink(k, l.action, l.hash!, redirectTo), Token: l.otp, TokenHash: k.linkToken(l.hash!), RedirectTo: redirectTo })
    }
    case 'email_change': {
      const letter = (address: string, otp: string, hash: string) =>
        deliver(k, u.id, address, 'email_change', { ...about, ConfirmationURL: actionLink(k, 'email_change', hash, redirectTo), NewEmail: u.email_change, Token: otp, TokenHash: k.linkToken(hash), SendingTo: address, RedirectTo: redirectTo })
      await Promise.all([letter(u.email_change!, l.otpNew!, u.email_change_token_new!), ...(secureChange ? [letter(u.email!, l.otp!, u.email_change_token_current!)] : [])])
      return
    }
    case 'reauthentication':
      return deliver(k, u.id, to, 'reauthentication', { ...about, Token: l.otp })
    default:
      return deliver(k, u.id, l.action === 'email_changed_notification' ? l.oldEmail! : to, l.action, {
        ...about, Email: l.to ?? about.Email, Phone: u.phone ?? '', OldEmail: l.oldEmail, OldPhone: l.oldPhone, Provider: l.provider, FactorType: l.factorType,
      })
  }
}
const sendFault = (what: string) => (e: unknown): never => {
  if (e instanceof RateLimited) throw tooMany('over_email_send_rate_limit', 'email rate limit exceeded')
  if (e instanceof HttpError) throw e
  console.warn(`[bunbase] auth: ${what} email could not be sent:`, (e as Error).message)
  throw internal(`Error sending ${what} email`).because(e)
}

export const isEmail = (s: string): boolean => /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/.test(s)
export function validEmail(email: string): string {
  if (!email) throw badRequest('validation_failed', 'An email address is required')
  if (Buffer.byteLength(email) > 255) throw badRequest('validation_failed', 'An email address is too long')
  if (!isEmail(email)) throw badRequest('validation_failed', 'Unable to validate email address: invalid format')
  return email.toLowerCase()
}
export function tooSoon(sentAt: Date | null, every: number, code: string): void {
  if (!sentAt || sentAt.getTime() + every * 1000 <= Date.now()) return
  const left = Math.trunc((sentAt.getTime() + every * 1000 - Date.now()) / 1000)
  throw tooMany(code, `For security purposes, you can only request this after ${left} seconds.`)
}
export async function saveOneTimeToken(k: Call, tx: Tx, u: User, relatesTo: string, hash: string, type: OneTimeTokenType, seconds = k.c.mailer.otpExp): Promise<void> {
  await createOneTimeToken(tx, u.id, relatesTo, hash, type, k.c.experimental.ottExpiry ? seconds : undefined)
}

/** Each kind of letter with a code: where the code is kept, and since when. */
const CODES = {
  signup: { token: 'confirmation_token', sentAt: 'confirmation_sent_at', what: 'confirmation', spaced: true },
  invite: { token: 'confirmation_token', sentAt: 'confirmation_sent_at', what: 'invite', spaced: false },
  recovery: { token: 'recovery_token', sentAt: 'recovery_sent_at', what: 'recovery', spaced: true },
  magiclink: { token: 'recovery_token', sentAt: 'recovery_sent_at', what: 'magic link', spaced: true },
  reauthentication: { token: 'reauthentication_token', sentAt: 'reauthentication_sent_at', what: 'reauthentication', spaced: true },
} as const
export async function sendCode(k: Call, tx: Tx, u: User, action: keyof typeof CODES, pkce = false): Promise<void> {
  const { token, sentAt, what, spaced } = CODES[action]
  if (spaced) tooSoon(u[sentAt], k.c.mailer.maxFrequency, 'over_email_send_rate_limit')
  const otp = generateOtp(k.c.mailer.otpLength)
  const hash = tokenHash(u.email ?? '', otp)
  const before = u[token]
  u[token] = pkce ? PKCE_PREFIX + hash : hash
  const now = new Date()
  try {
    await send(k, tx, u, { action, otp, hash: u[token]! })
  } catch (e) {
    u[token] = before
    sendFault(what)(e)
  }
  u[sentAt] = now
  if (action === 'invite') u.invited_at = now
  await updateOnly(tx, 'users', u, token, sentAt, ...(action === 'invite' ? (['invited_at'] as const) : []))
  await saveOneTimeToken(k, tx, u, u.email ?? '', u[token]!, token)
}
export async function sendEmailChange(k: Call, tx: Tx, u: User, email: string, pkce: boolean): Promise<void> {
  tooSoon(u.email_change_sent_at, k.c.mailer.maxFrequency, 'over_email_send_rate_limit')
  const prefix = pkce ? PKCE_PREFIX : ''
  const otpNew = generateOtp(k.c.mailer.otpLength)
  let otp = ''
  u.email_change = email
  u.email_change_token_new = prefix + tokenHash(email, otpNew)
  if (k.c.mailer.secureEmailChange && u.email) {
    otp = generateOtp(k.c.mailer.otpLength)
    u.email_change_token_current = prefix + tokenHash(u.email, otp)
  }
  u.email_change_confirm_status = 0
  const now = new Date()
  await send(k, tx, u, { action: 'email_change', otp, otpNew, hash: u.email_change_token_new }).catch(sendFault('email change'))
  u.email_change_sent_at = now
  await updateOnly(tx, 'users', u, 'email_change_token_current', 'email_change_token_new', 'email_change', 'email_change_sent_at', 'email_change_confirm_status')
  if (u.email_change_token_current) await saveOneTimeToken(k, tx, u, u.email ?? '', u.email_change_token_current, 'email_change_token_current')
  await saveOneTimeToken(k, tx, u, email, u.email_change_token_new, 'email_change_token_new')
}
/** Word of a change, where the project wants it sent; the change stands even if the letter doesn't arrive. */
export async function notify(k: Call, tx: Tx, u: User, what: Notification, more: Omit<Letter, 'action'> = {}): Promise<void> {
  if (!k.c.mailer.notifications[what] || !(more.to ?? u.email)) return
  await send(k, tx, u, { action: what, ...more }).catch((e: unknown) => console.warn(`[bunbase] auth: ${what} email could not be sent:`, e instanceof RateLimited ? 'rate limit' : (e as Error).message))
}

// ── phones ──
export const formatPhone = (phone: string): string => phone.replace(/^\+/, '').replaceAll(' ', '')
export function validPhone(phone: string): string {
  const p = formatPhone(phone)
  if (!/^[1-9][0-9]{1,14}$/.test(p)) throw badRequest('validation_failed', 'Invalid phone number format (E.164 required)')
  return p
}
export function validChannel(k: Call, channel: string): SmsChannel {
  if (k.c.hooks.send_sms || channel === 'sms' || (channel === 'whatsapp' && ['twilio', 'twilio_verify'].includes(k.c.sms.provider))) return channel as SmsChannel
  throw badRequest('validation_failed', "Invalid channel, supported values are 'sms' or 'whatsapp'. 'whatsapp' is only supported if Twilio or Twilio Verify is used as the provider.")
}
export function testOtp(k: Call, phone: string): string | undefined {
  const { testOtp: codes, testOtpValidUntil: until } = k.c.sms
  return !until || new Date() < until ? codes[phone] : undefined
}
export function smsSender(k: Call, failure = 'Unable to get SMS provider') {
  const { sender, provider } = k.c.sms
  if (!sender) throw internal(failure).because(new Error(`sms Provider ${provider} could not be found`))
  return sender
}
const PHONE_CODES = {
  confirmation: { token: 'confirmation_token', sentAt: 'confirmation_sent_at' },
  phone_change: { token: 'phone_change_token', sentAt: 'phone_change_sent_at' },
  reauthentication: { token: 'reauthentication_token', sentAt: 'reauthentication_sent_at' },
} as const
/** @returns the provider's id for the message */
export async function sendPhoneCode(k: Call, tx: Tx, u: User, phone: string, kind: keyof typeof PHONE_CODES, channel: SmsChannel): Promise<string> {
  const { sms, hooks, smsSent } = k.c
  const { token, sentAt } = PHONE_CODES[kind]
  if (kind === 'phone_change') u.phone_change = phone
  tooSoon(u[sentAt], sms.maxFrequency, 'over_sms_send_rate_limit')
  const now = new Date()
  let otp = testOtp(k, phone)
  let id = otp ? 'test-otp' : ''
  if (!otp) {
    if (!sms.autoconfirm && !k.shared.limits.allowMessage('sms', smsSent)) throw tooMany('over_sms_send_rate_limit', 'SMS rate limit exceeded')
    otp = generateOtp(sms.otpLength)
    if (hooks.send_sms) await runHook(k, tx, 'send_sms', { user: userJson(u), sms: { otp, phone } })
    else id = await deliverCode(k, phone, renderTemplate(sms.template || 'Your code is {{ .Code }}', { Code: otp }, false), channel, otp, kind)
  }
  u[token] = tokenHash(phone, otp)
  u[sentAt] = now
  await updateOnly(tx, 'users', u, token, sentAt, ...(kind === 'phone_change' ? (['phone_change'] as const) : []))
  await saveOneTimeToken(k, tx, u, kind === 'phone_change' ? phone : (u.phone ?? ''), u[token]!, token, sms.otpExp)
  return id
}
async function deliverCode(k: Call, phone: string, message: string, channel: SmsChannel, otp: string, kind: string): Promise<string> {
  try {
    return await smsSender(k).send(phone, message, channel, otp)
  } catch (e) {
    if (e instanceof HttpError) throw e
    throw unprocessable('sms_send_failed', `Error sending ${kind} OTP to provider: ${(e as Error).message}`)
  }
}
