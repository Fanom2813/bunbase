/**
 * supabase/config.toml with everything that load-config.ts reads, for people and coding assistants to see what there is to set.
 * `key = value` holds the default. `#key = value` is not set, and shows the default or an example. A blank line ends a section.
 */
export const CONFIG_TEMPLATE = `# Settings of a Bunbase project, in the format of the Supabase CLI.
#
# - "#name = ..." is off: remove the # to set it. It shows the default, or an example. The others are set to what they show.
# - Never write a password or key in here, as this file goes into git: "env(NAME)" reads it from the environment.
# - bunbase start reads this file when it starts. In a folder linked to a project this is a copy of the project's settings:
#   bunbase config push sends your changes to it, and bunbase config pull brings its changes here. Tables are changed with
#   migrations (bunbase migration new, bunbase db push).

# A name for this project.
project_id = ""

# The API for tables (/rest/v1).
[api]
# The PostgreSQL schemas that apps can reach. A new one also needs "grant usage on schema ... to anon, authenticated, service_role".
schemas = ["public"]
# The most rows one request gets.
max_rows = 1000
# true: the API can reach a new table at once, and row level security decides who sees what. false: it needs a grant first.
auto_expose_new_tables = true
# Whether a request may ask to be rolled back (Prefer: tx=rollback), for tests.
#allow_tx_override = false

[db]
# The port of the database for other programs, on this computer only. Usually one after the API's.
#port = 54322
# The most connections to the database, 1 to 100. Without it: 2 to 6, by the size of the computer.
#pool_size = 6

# Rows to put into a new database, after the migrations.
[db.seed]
#enabled = true
# In this folder (supabase/).
#sql_paths = ["seed.sql"]

# Sign-in (/auth/v1).
[auth]
#enabled = true
# The address of your app: links in emails lead there.
#site_url = "https://app.example.com"
# Other addresses a sign-in may lead back to. * and ** stand for any text.
#additional_redirect_urls = ["https://preview.example.com/**"]
# The public address of this API, if it is not site_url.
#api_external_url = "https://api.example.com"
# Seconds until an access token has to be renewed.
jwt_expiry = 3600
# Every renewal gives a new refresh token. The old one still works for the seconds below.
enable_refresh_token_rotation = true
refresh_token_reuse_interval = 10
# Whether new users can sign up.
enable_signup = true
enable_anonymous_sign_ins = false
# Whether users can connect further providers to their account.
enable_manual_linking = false
minimum_password_length = 6
# letters_digits, lower_upper_letters_digits or lower_upper_letters_digits_symbols
#password_requirements = "letters_digits"
# Keys to sign tokens with, as a JSON file.
#signing_keys_path = "./supabase/signing_keys.json"

[auth.email]
# Whether an address has to be confirmed before the first sign-in. Needs a mail server (auth.email.smtp).
enable_confirmations = false
# Changing the address needs a confirmation from the old one as well.
secure_email_change_enabled = true
# Changing the password needs a recent sign-in, or a code.
secure_password_change = false
# The shortest time between two emails to one address.
max_frequency = "60s"
# Digits of a code, 6 to 10, and the seconds it works.
otp_length = 6
otp_expiry = 3600

# Your mail server.
#[auth.email.smtp]
#enabled = true
#host = "smtp.example.com"
#port = 587
#user = "me"
#pass = "env(SUPABASE_AUTH_EMAIL_SMTP_PASS)"
#admin_email = "no-reply@example.com"
#sender_name = "My app"

# Your own text for an email: confirmation, recovery, magic_link, invite, email_change or reauthentication.
#[auth.email.template.recovery]
#subject = "Reset your password"
#content_path = "./supabase/templates/recovery.html"

[auth.sms]
# Whether users can sign in with a phone number. Needs an SMS service, such as auth.sms.twilio.
enable_signup = false
enable_confirmations = false
max_frequency = "60s"
otp_length = 6
otp_expiry = 60
#template = "Your code is {{ .Code }}"

#[auth.sms.twilio]
#enabled = true
#account_sid = "AC..."
#message_service_sid = "MG..."
#auth_token = "env(SUPABASE_AUTH_SMS_TWILIO_AUTH_TOKEN)"

# Phone numbers that get no text: their code is always this one. For tests and app store reviews.
#[auth.sms.test_otp]
#4152127777 = "env(SUPABASE_AUTH_SMS_TEST_OTP_4152127777)"

# A second step when signing in.
[auth.mfa]
max_enrolled_factors = 10

# With an authenticator app.
[auth.mfa.totp]
enroll_enabled = true
verify_enabled = true

# With a text message.
#[auth.mfa.phone]
#enroll_enabled = true
#verify_enabled = true

# With a security key.
#[auth.mfa.web_authn]
#enroll_enabled = true
#verify_enabled = true

# Sign-in with a passkey.
#[auth.passkey]
#enabled = false

# Ends a session after some time, or when it was not used for some time. Without these a session does not end.
#[auth.sessions]
#timebox = "24h"
#inactivity_timeout = "8h"

# The most requests from one address: in 5 minutes, or in an hour for anonymous_users and sms_sent.
#[auth.rate_limit]
#sign_in_sign_ups = 30
#token_refresh = 150
#token_verifications = 30
#web3 = 30
#anonymous_users = 30
#sms_sent = 30

# Sign-in with another service: google, apple, github, facebook, azure and others, each in a section of its own.
#[auth.external.google]
#enabled = true
#client_id = "..."
#secret = "env(SUPABASE_AUTH_EXTERNAL_GOOGLE_SECRET)"

# Sign-in with a crypto wallet.
#[auth.web3.solana]
#enabled = false

#[auth.web3.ethereum]
#enabled = false

# A check against bots at sign-in: hcaptcha or turnstile.
#[auth.captcha]
#enabled = true
#provider = "turnstile"
#secret = "env(SUPABASE_AUTH_CAPTCHA_SECRET)"

# Calls your code during sign-in: custom_access_token, send_email, send_sms, before_user_created, after_user_created,
# mfa_verification_attempt or password_verification_attempt. The uri is https://... or pg-functions://postgres/<schema>/<function>
#[auth.hook.custom_access_token]
#enabled = true
#uri = "pg-functions://postgres/public/custom_access_token"

# Lets other apps offer "Sign in with" this project (OAuth 2.1).
#[auth.oauth_server]
#enabled = false
#allow_dynamic_registration = false
#authorization_url_path = "/oauth/consent"

# Files (/storage/v1).
[storage]
# The largest file: 50MiB unless set here ("0" for no limit). \`quota\` caps all files together; without it there is none.
#file_size_limit = "50MiB"
#quota = "10GiB"

# Access with the S3 protocol (/storage/v1/s3).
#[storage.s3_protocol]
#enabled = true

# A bucket that is made when the project starts, if it is not there.
#[storage.buckets.images]
#public = false
#file_size_limit = "5MiB"
#allowed_mime_types = ["image/png", "image/jpeg"]

# Messages between apps, and changes in tables as they happen (/realtime/v1).
[realtime]
# Whether only private channels work, which policies on realtime.messages guard.
#private_only = false
#max_channels_per_client = 100
# Without this there is no limit.
#max_concurrent_users = 200

# An edge function, in supabase/functions/<name>. It needs a section only to change these.
#[functions.hello]
#enabled = true
# false: anybody can call it, without a token.
#verify_jwt = true
#entrypoint = "./supabase/functions/hello/index.ts"

# Environment variables for the edge functions.
#[edge_runtime.secrets]
#MY_KEY = "env(SUPABASE_EDGE_RUNTIME_SECRETS_MY_KEY)"

[studio]
#enabled = true
# Whether it asks for a password.
#login = true
`
