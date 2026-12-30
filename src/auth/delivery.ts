/** Who carries the auth server's emails and text messages, and a line in the log for each. */
import type { BackendConfig, MailMessage, Mailer, SmsMessage, SmsSender } from '../types.js'
import { smsSender as supabaseSms } from './gotrue/sms.js'
import { InboxMailer } from './inbox.js'
import type { loadAuthSettings } from './settings.js'
import { TwilioSmsSender } from './sms.js'

type Log = (message: string) => void

export function mailDelivery(config: BackendConfig, log: Log): { inbox: InboxMailer | null; mailer: Mailer } {
  // With no custom mailer, capture auth emails in an in-memory inbox (viewable
  // at /inbox). A provided mailer takes over and no inbox is mounted.
  //
  // The server log records only the recipient and subject - never the body,
  // which carries OTP codes and magic links. Set logMailBody: true to also log
  // the full body for local debugging (the /inbox UI always shows it in full).
  const logMail = (msg: MailMessage) =>
    log(
      config.logMailBody
        ? `[mail] to=${msg.to} subject="${msg.subject}"\n${msg.text}`
        : `[mail] to=${msg.to} subject="${msg.subject}"`
    )
  const inbox = config.mailer ? null : new InboxMailer(logMail)
  // Every send is logged, whichever transport is in use, and a failure is
  // logged with its reason. Only the dev inbox used to log, so on a real
  // deployment - the one case where you cannot look in /inbox - there was no
  // evidence that a password-reset mail had been sent at all, and a transport
  // that rejected it said so only in the HTTP response to the end user.
  const mailer: Mailer = config.mailer
    ? {
        send: async (msg) => {
          try {
            await config.mailer!.send(msg)
          } catch (e) {
            log(`[mail] FAILED to=${msg.to} subject="${msg.subject}": ${e instanceof Error ? e.message : String(e)}`)
            throw e
          }
          logMail(msg)
        },
      }
    : inbox!
  return { inbox, mailer }
}

export function smsDelivery(config: BackendConfig, authSettings: Awaited<ReturnType<typeof loadAuthSettings>>, inbox: InboxMailer | null, log: Log): { smsSender: SmsSender; smsProviderName: string } {
  // Phone OTP delivery. A custom sender wins, as a custom mailer does. Otherwise
  // the built-in Twilio provider, but decided per send rather than at boot: the
  // credentials are runtime settings (config.toml [auth.sms.twilio] with
  // BUNBASE_SMS_TWILIO_* filling gaps, Studio edits on top), so a project can
  // paste its Twilio keys into Studio and send without a restart. With no
  // credentials the text lands in the dev inbox like mail does - or, with a
  // custom mailer and so no inbox, is logged as undeliverable.
  const logSms = (msg: SmsMessage) =>
    log(config.logMailBody ? `[sms] to=${msg.to}\n${msg.body}` : `[sms] to=${msg.to}`)
  const service = config.smsProvider && !config.smsSender ? supabaseSms(config.smsProvider.name, { [config.smsProvider.name]: config.smsProvider.settings }, { fetch: config.smsFetch }) : null
  const bare = (to: string) => to.replace(/^\+/, '')
  const smsProviderName = config.smsSender ? 'custom' : config.smsProvider ? config.smsProvider.name : authSettings.smsTwilio.accountSid ? 'twilio' : config.smsInbox || process.env.BUNBASE_SMS_INBOX === '1' ? 'inbox' : ''
  const smsSender: SmsSender = {
    send: async (msg) => {
      const tw = authSettings.smsTwilio
      const provider: SmsSender | null = config.smsSender
        ? config.smsSender
        : service
          ? { send: (m) => service.send(bare(m.to), m.body, m.channel ?? 'sms', m.code ?? '') }
        : tw.accountSid && tw.authToken
          ? new TwilioSmsSender({ ...tw, apiUrl: config.smsApiUrl, fetch: config.smsFetch })
          : null
      if (!provider) {
        if (inbox && (config.smsInbox || process.env.BUNBASE_SMS_INBOX === '1')) {
          await inbox.sendSms(msg)
          logSms(msg)
          return
        }
        log(`[sms] NOT CONFIGURED to=${msg.to}: no SMS provider, the code was not sent`)
        throw new Error('no SMS provider is configured')
      }
      let id: string | void
      try {
        id = await provider.send(msg)
      } catch (e) {
        log(`[sms] FAILED to=${msg.to}: ${e instanceof Error ? e.message : String(e)}`)
        throw e
      }
      logSms(msg)
      return id
    },
    ...(config.smsSender?.verify ? { verify: (to: string, code: string) => config.smsSender!.verify!(to, code) } : service?.verify ? { verify: (to: string, code: string) => service.verify!(bare(to), code) } : {}),
  }
  return { smsSender, smsProviderName }
}
