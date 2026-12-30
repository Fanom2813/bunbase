# Auth

What needs settings of its own. Everything else works as in the Supabase docs. [Back to the README](../README.md)

## How users' tokens are signed

A new project signs them with an ES256 key of its own, as Supabase does. It is made at the first start and kept in the
database, encrypted with a key that comes from the JWT secret, so **a new JWT secret means a new key and signs everyone out**.
The public half is at `/auth/v1/.well-known/jwks.json`; `supabase.auth.getClaims()` checks tokens with it. The anon and
service_role keys are still signed with the JWT secret.

- Your own key: `[auth] signing_keys_path` in config.toml.
- The JWT secret instead, for a program that checks tokens with it: start with `BUNBASE_JWT_ALG=HS256`.
- A project that already has users when this version first starts it stays with the JWT secret.
- `createBackend()` signs with `jwtSecret` unless you pass `jwtSigningKeys: 'auto'` or keys.

## Phone auth (SMS OTP)

`signInWithOtp({ phone })`, `verifyOtp({ phone, token, type: 'sms' })`, `signUp({ phone, password })`,
`updateUser({ phone })` (confirmed with `type: 'phone_change'`) and `resend({ phone, type: 'sms' })`
work as they do against Supabase. Phone auth is off until the project turns it on, with the same
`supabase/config.toml` Supabase uses:

```toml
[auth.sms]
enable_signup = true          # phone sign-ins and signups
enable_confirmations = false  # true: a phone signup must verify its code before it can sign in
max_frequency = "60s"         # shortest gap between texts to one number
template = "Your code is {{ .Code }}. Do not share this code."

[auth.sms.twilio]
enabled = true
account_sid = "ACxxxxxxxx"
message_service_sid = "MGxxxxxxxx"
auth_token = "env(TWILIO_AUTH_TOKEN)"
```

The provider is Twilio's Messages API, called directly (no SDK). Any field left empty is filled from
`BUNBASE_SMS_TWILIO_ACCOUNT_SID` / `_AUTH_TOKEN` / `_MESSAGE_SERVICE_SID`; `api_url` (or `BUNBASE_SMS_TWILIO_API_URL`) points the same
request at a Twilio-compatible gateway that holds the real credential. Without credentials a
text fails to send, unless `BUNBASE_SMS_INBOX=1` captures it in the dev inbox at `/inbox`. Studio's Sign In / Providers
page has the same switches and fields; the auth token is never shown back. Embedders pass their own
`smsSender` to `createBackend`, as with `mailer`.

Codes are 6 digits (`[auth.sms] otp_length`), expire after 60 s (`otp_expiry`), lock after five wrong
guesses, and every send is paced per caller (`[auth.rate_limit] sms_sent`, default 30/hour) and per
recipient (`max_frequency`). Supabase's test phone numbers work too: `[auth.sms.test_otp]` maps a
number to a fixed code (`14152127777 = "123456"`: the full number with country code, no `+`); a listed
number is never texted and its code always verifies, for store reviewers' demo accounts and QA on the
live app. `BUNBASE_SMS_TEST_OTP="<number>:<code>,…"` adds more. The other
services of Supabase work by their own blocks (`[auth.sms.twilio_verify]`, `messagebird`, `textlocal`,
`vonage`), as do the `send_sms` hook and, through Twilio, `options: { channel: 'whatsapp' }`.
