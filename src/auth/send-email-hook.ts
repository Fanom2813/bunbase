/** What a send-email hook (`[auth.hook.send_email]`) is sent: an endpoint that writes and sends the mail itself. Same as GoTrue's. */
import type { HookConfig } from './config.js'

export type SendEmailHookConfig = HookConfig

/** The GoTrue action names an endpoint switches on. */
export type EmailActionType =
  | 'signup'
  | 'invite'
  | 'magiclink'
  | 'recovery'
  | 'email_change'
  | 'email_change_current'
  | 'email_change_new'
  | 'reauthentication'

/** The `email_data` half of the payload. */
export interface EmailData {
  token: string
  token_hash: string
  redirect_to: string
  email_action_type: EmailActionType
  site_url: string
  token_new: string
  token_hash_new: string
}

export interface SendEmailHookPayload {
  user: Record<string, unknown>
  email_data: EmailData
}
