/** The services that deliver codes to phones, by the names and settings Supabase knows them under. */
import type { SmsSender } from './config.js'

export interface SmsSettings {
  twilio?: { account_sid?: string; auth_token?: string; message_service_sid?: string; content_sid?: string }
  twilio_verify?: { account_sid?: string; auth_token?: string; message_service_sid?: string }
  messagebird?: { access_key?: string; originator?: string }
  textlocal?: { api_key?: string; sender?: string }
  vonage?: { api_key?: string; api_secret?: string; from?: string }
}
const TIMEOUT = 10_000

async function post<T>(how: typeof fetch, url: string, form: Record<string, string>, authorization?: string): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = authorization ? { Authorization: authorization } : {}
  const res = await how(url, { method: 'POST', headers, body: new URLSearchParams(form), signal: AbortSignal.timeout(TIMEOUT) })
  return { status: res.status, body: (await res.json()) as T }
}
const basic = (user: string, password: string): string => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`
const isOk = (status: number): boolean => status === 200 || status === 201
function need<T extends object, K extends keyof T>(name: string, settings: T | undefined, fields: Record<K, string>): { [N in K]: string } {
  for (const [field, what] of Object.entries(fields)) if (!settings?.[field as K]) throw new Error(`missing ${name} ${what}`)
  return settings as { [N in K]: string }
}
const smsOnly = (name: string, channel: string): void => {
  if (channel !== 'sms') throw new Error(`channel type ${JSON.stringify(channel)} is not supported for ${name}`)
}

const TWILIO = { account_sid: 'account SID', auth_token: 'auth token', message_service_sid: 'message service SID or Twilio phone number' }
interface TwilioAnswer { sid?: string; status?: string; valid?: boolean; error_code?: unknown; error_message?: string; message?: string; more_info?: string }
async function twilioPost(how: typeof fetch, url: string, form: Record<string, string>, c: { account_sid: string; auth_token: string }): Promise<TwilioAnswer> {
  const { status, body } = await post<TwilioAnswer>(how, url, form, basic(c.account_sid, c.auth_token))
  if (!isOk(status)) throw new Error(`${body.message ?? ''} More information: ${body.more_info ?? ''}`)
  return body
}

/** @param o `apiUrl`: where Twilio's API is, for a host that puts its own in front @throws when a setting is missing */
export function smsSender(provider: string, settings: SmsSettings, { apiUrl = 'https://api.twilio.com', fetch: how = fetch }: { apiUrl?: string; fetch?: typeof fetch } = {}): SmsSender {
  switch (provider) {
    case 'twilio': {
      const c = need('Twilio', settings.twilio, TWILIO)
      const contentSid = settings.twilio?.content_sid
      return {
        async send(phone, message, channel, code) {
          const whatsapp = channel === 'whatsapp'
          const from = c.message_service_sid
          const m = await twilioPost(
            how,
            `${apiUrl}/2010-04-01/Accounts/${encodeURIComponent(c.account_sid)}/Messages.json`,
            {
              To: `${whatsapp ? 'whatsapp:' : ''}+${phone}`, Channel: channel, From: whatsapp && /^[1-9][0-9]{1,14}$/.test(from.replace(/^\+/, '').replaceAll(' ', '')) ? `whatsapp:${from}` : from,
              ...(whatsapp && contentSid ? { ContentSid: contentSid, ContentVariables: JSON.stringify({ 1: code }) } : { Body: message }),
            },
            c
          )
          if (m.status === 'failed' || m.status === 'undelivered') throw new Error(`twilio error: ${m.error_message} ${m.error_code} for message ${m.sid}`)
          return m.sid ?? ''
        },
      }
    }
    case 'twilio_verify': {
      const c = need('Twilio', settings.twilio_verify, TWILIO)
      const service = `https://verify.twilio.com/v2/Services/${encodeURIComponent(c.message_service_sid)}`
      return {
        send: async (phone, _message, channel) => (await twilioPost(how, `${service}/Verifications`, { To: `+${phone}`, Channel: channel }, c)).sid ?? '',
        async verify(phone, code) {
          const v = await twilioPost(how, `${service}/VerificationCheck`, { To: `+${phone}`, Code: code }, c)
          if (v.status !== 'approved' || !v.valid) throw new Error(`twilio verification error: ${v.error_message ?? ''} ${v.status}`)
        },
      }
    }
    case 'messagebird': {
      const c = need('Messagebird', settings.messagebird, { access_key: 'access key', originator: 'originator' })
      return {
        async send(phone, message, channel) {
          smsOnly('Messagebird', channel)
          const { status, body } = await post<{ id?: string; recipients?: { totalSentCount?: number }; errors?: { description: string }[] }>(
            how, 'https://rest.messagebird.com/messages', { originator: c.originator, body: message, recipients: phone, type: 'sms', datacoding: 'unicode' }, `AccessKey ${c.access_key}`
          )
          if ([400, 401, 403, 422].includes(status)) throw new Error(body.errors?.[0]?.description ?? `messagebird error: ${status}`)
          if (!body.recipients?.totalSentCount) throw new Error('messagebird error: total sent count is 0')
          return body.id ?? ''
        },
      }
    }
    case 'textlocal': {
      const c = need('Textlocal', settings.textlocal, { api_key: 'API key', sender: 'sender' })
      return {
        async send(phone, message, channel) {
          smsOnly('TextLocal', channel)
          const { body } = await post<{ status?: string; errors?: { code: number; message: string }[]; messages?: { id: string }[] }>(
            how, 'https://api.textlocal.in/send', { sender: c.sender, apikey: c.api_key, message, numbers: phone }
          )
          const id = body.messages?.[0]?.id ?? ''
          if (body.status === 'success') return id
          const e = body.errors?.[0]
          throw new Error(`textlocal error: ${e?.message} (code: ${e?.code}) ${e?.code === 80 ? `template message: ${message}` : `message ${id}`}`)
        },
      }
    }
    case 'vonage': {
      const c = need('Vonage', settings.vonage, { api_key: 'API key', api_secret: 'API secret', from: "'from' parameter" })
      return {
        async send(phone, message, channel) {
          smsOnly('Vonage', channel)
          const { body } = await post<{ messages?: { 'message-id': string; status: string; 'error-text'?: string }[] }>(how, 'https://rest.nexmo.com/sms/json', {
            from: c.from, to: phone, text: message, api_key: c.api_key, api_secret: c.api_secret, ...(/^[\x00-\x7f]*$/.test(message) ? {} : { type: 'unicode' }),
          })
          const m = body.messages?.[0]
          if (!m) throw new Error('vonage error: Internal Error')
          if (m.status !== '0') throw new Error(`vonage error: ${m['error-text']} (status: ${m.status}) for message ${m['message-id']}`)
          return m['message-id']
        },
      }
    }
  }
  throw new Error(`sms Provider ${provider} could not be found`)
}
