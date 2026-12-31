# Auth

Anything not listed here works as in Supabase. [Back to the README](../README.md)

## Signing keys

A new project signs users' tokens with an ES256 key that Bunbase makes at its first start. The key is stored in the
project's database (`bunbase.signing_keys`), encrypted with a key derived from the JWT secret. The anon and
service_role keys stay signed with the JWT secret.

- **Changing the JWT secret ends every session.** The stored key can no longer be opened, so a new key is made.
- A project that already had users before this key existed keeps signing with the JWT secret.
- Sign with the JWT secret (HS256) instead: start with `BUNBASE_JWT_ALG=HS256`.
- Your own key, in config.toml (a JSON array of private JWKs, next to config.toml or in the project folder):

```toml
[auth]
signing_keys_path = "signing-keys.json"
```

- Symmetric keys (`"kty": "oct"`) are refused. Use `jwtSecret` for HS256.
- Embedders: `createBackend()` signs with `jwtSecret` unless you pass `jwtSigningKeys: 'auto'` (the project's own key,
  as above) or an array of JWKs.

**Secret check:** `bunbase start --prod` makes a JWT secret at first start in `<dir>/.bunbase/jwt-secret`. A network-exposed
host refuses to start with the public Supabase default secret or one shorter than 32 characters.

## Email (auth mail)

Who sends it is chosen when the server starts. The first of these that is set wins:

1. `[auth.hook.send_email]`: the endpoint writes and sends the mail. Rendering and every transport below are skipped.
2. `[auth.email.smtp]` in config.toml (`host`, `port`, `user`, `pass`, `admin_email`, `sender_name`).
3. `BUNBASE_SMTP_HOST` (plus `BUNBASE_SMTP_PORT`, `_USER`, `_PASS`, `_ADMIN_EMAIL`, `_SENDER_NAME`).
4. `BUNBASE_RESEND_API_KEY` with `BUNBASE_MAIL_FROM="My App <noreply@example.com>"`. `BUNBASE_RESEND_ENDPOINT` sends
   through a Resend-compatible gateway instead of api.resend.com.

With none of these, mail is **not sent**. It is kept in the dev inbox at `http://127.0.0.1:54321/inbox` (the port may
differ). The inbox is served only when the server listens on a loopback host and no mailer is configured. The log
records recipient and subject, not the body.

```bash
BUNBASE_RESEND_API_KEY=re_xxx BUNBASE_MAIL_FROM="My App <noreply@example.com>" bunbase start
```

## SMS (phone OTP)

The built-in provider is Twilio. It calls the Twilio Messages API directly, with no SDK.

```toml
[auth.sms.twilio]
enabled = true
account_sid = "ACxxxxxxxx"
auth_token = "env(TWILIO_AUTH_TOKEN)"
message_service_sid = "MGxxxxxxxx"
api_url = "https://gateway.example.com"   # Bunbase only: a Twilio-compatible gateway instead of api.twilio.com
```

- Empty fields are filled from `BUNBASE_SMS_TWILIO_ACCOUNT_SID`, `BUNBASE_SMS_TWILIO_AUTH_TOKEN`,
  `BUNBASE_SMS_TWILIO_MESSAGE_SERVICE_SID`. `BUNBASE_SMS_TWILIO_API_URL` sets the gateway (same as `api_url`).
- `enabled = false` turns the built-in Twilio off.
- Without credentials, texts are kept in the dev inbox (`/inbox`, same rule as mail) when `BUNBASE_SMS_INBOX=1`.
  Otherwise the send fails (500 `sms_send_failed`) and the log says the code was not sent.
- Supabase's other blocks `[auth.sms.twilio_verify]`, `messagebird`, `textlocal` and `vonage` are read too.
- Embedders: `createBackend({ smsSender })` replaces the provider, as `mailer` does for mail.

**Hooks.** `[auth.hook.send_sms]` replaces the provider. Your endpoint gets:

```json
{ "user": { "...": "..." }, "sms": { "otp": "123456", "phone": "15005550006" } }
```

It may be an https URL or `pg-functions://postgres/<schema>/<function>`.

**Test numbers.** A listed number is never texted, and its code always verifies. Keys are bare digits with the country code, no `+`.

```toml
[auth.sms.test_otp]
"14152127777" = "123456"
```

`BUNBASE_SMS_TEST_OTP="14152127777:123456,15005550006:0000"` adds numbers for every project on the server. A project's own
entry wins on a clash.

**Codes.** As in GoTrue, wrong guesses are limited only by `[auth.rate_limit] token_verifications`. `BUNBASE_OTP_GUESS_LIMIT=1` also voids a code after five wrong guesses (Bunbase only; a new code needs a new request).

**WhatsApp.** `options: { channel: 'whatsapp' }` works only with Twilio or Twilio Verify as the provider.

## Your own SMS or mail service, no code

For a service Supabase has no block for. One HTTP request, described in `config.toml`; any 2xx answer is a delivery. Values are
escaped for the body (JSON or form), and `env(NAME)` works inside header values.

```toml
[auth.sms.http]
enabled = true
url = "https://sms.example.com/v1/send"
body = '{"to": "{{ .Phone }}", "text": "{{ .Message }}"}'   # also {{ .PhoneDigits }}, {{ .Code }}; JSON if it starts with { or [, else a form
[auth.sms.http.headers]
Authorization = "Bearer env(MY_SMS_KEY)"

[auth.email.http]
url = "https://mail.example.com/send"
from = "App <noreply@example.com>"
body = '{"from": "{{ .From }}", "to": "{{ .To }}", "subject": "{{ .Subject }}", "html": "{{ .Html }}", "text": "{{ .Text }}"}'
```

`method` (default POST) and `content_type` can be set. The `send_sms` / `send_email` hooks still win; `[auth.email.http]` comes
before SMTP and Resend. Not given a provider, mail goes to the dev inbox and a text fails.

## Live settings

| Change | Applies |
|---|---|
| Studio (Sign In / Providers) or the admin API: signups, autoconfirm, OTP length and expiry, `max_frequency`s, phone on/off, Twilio credentials, test numbers, disabled providers | At once, with no restart. Saved in `auth.config`, so it survives restarts and overrides config.toml. |
| Twilio credentials changed in Studio or in the environment | At the next text. |
| config.toml `[auth]` edits | Not by themselves. Run `bunbase config push` (it writes the file and starts the project again) or `bunbase stop`, then `bunbase start`. `bunbase status` says when a change is not pushed. |
| Mail transport, SMS sender, hooks, JWT secret, `signing_keys_path`, `BUNBASE_*` / `GOTRUE_*` env | At start only. Restart. |

## Not supported

- Changing the mailer, the SMS sender, or the JWT secret on a running server. Restart.
- `secure_email_change_enabled` and `secure_password_change` are not live. They are set in config.toml only.
- Symmetric JWKs in `signing_keys_path` or `jwtSigningKeys`.
- WhatsApp with any provider other than Twilio or Twilio Verify.
- Delivery without a transport. Nothing is sent, and `/inbox` is not served on a network-exposed host.
