/** Auth hooks: a Postgres function or an HTTP endpoint that has a say in what the auth server does. */
import type { Call } from './api.js'
import type { Hook, HookName } from './config.js'
import { badRequest, HttpError, internal, unprocessable } from './errors.js'
import { userJson } from './json.js'
import { uuid, type Json, type Tx, type User } from './models.js'

const NAMES: Record<HookName, string> = {
  send_sms: 'send-sms', send_email: 'send-email', custom_access_token: 'customize-access-token', mfa_verification_attempt: 'mfa-verification',
  password_verification_attempt: 'password-verification', before_user_created: 'before-user-created', after_user_created: 'after-user-created',
}
const HTTP_TIMEOUT = 5000
const HTTP_TRIES = 3
const HTTP_PAUSE = 2000
const MAX_ANSWER = 200 * 1024
const PG_TIMEOUT = 2000

/** Run a hook. `tx` is the transaction a Postgres function joins; without one it gets its own. */
export async function runHook(k: Call, tx: Tx | null, name: HookName, input: Json): Promise<Json> {
  const hook = k.c.hooks[name]!
  const payload = JSON.stringify({ metadata: { uuid: uuid(), time: new Date().toISOString(), name: NAMES[name], ip_address: k.ip }, ...input })
  let answer: string | null
  try {
    if (hook.run) answer = JSON.stringify((await hook.run(JSON.parse(payload) as Json)) ?? null)
    else if (/^https?:/.test(hook.uri)) answer = await callHttp(hook, payload)
    else if (hook.uri.startsWith('pg-functions:')) answer = await callPostgres(k, tx, hook, payload)
    else throw new Error(`unsupported protocol: "${hook.uri}" only postgres hooks and HTTPS functions are supported at the moment`)
  } catch (e) {
    if (e instanceof HttpError) throw e
    console.warn(`[bunbase] auth hook ${NAMES[name]} failed:`, (e as Error).message)
    throw internal(`Error running hook: ${NAMES[name]}`).because(e)
  }
  if (answer === null) return {}
  let out: unknown
  try {
    out = JSON.parse(answer)
  } catch (e) {
    throw internal('Error unmarshaling JSON output.').because(e)
  }
  const error = (out as { error?: { http_code?: number; message?: string } } | null)?.error
  if (error?.message) throw new HttpError(error.http_code || 500, '', error.message)
  if (out === null) return {}
  if (typeof out !== 'object' || Array.isArray(out)) throw internal('Error unmarshaling JSON output.')
  return out as Json
}

/** `pg-functions://postgres/<schema>/<function>` */
function functionOf(uri: string): string {
  const [schema, name] = new URL(uri).pathname.slice(1).split('/')
  if (![schema, name].every((s) => /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(s ?? ''))) throw new Error(`invalid hook function in "${uri}"`)
  return `"${schema}"."${name}"`
}
async function callPostgres(k: Call, tx: Tx | null, hook: Hook, payload: string): Promise<string | null> {
  const fn = functionOf(hook.uri)
  const run = async (q: Tx): Promise<string | null> => {
    // (names without a schema are the auth server's own first, as they are for Supabase's connection)
    await q.query(`set local statement_timeout to '${PG_TIMEOUT}'`)
    await q.query('set local search_path to auth, public, extensions')
    const { rows } = await q.query<{ out: string | null }>(`select ${fn}($1)::text as out`, [payload])
    await q.query('set local search_path to default')
    await q.query('set local statement_timeout to default')
    return rows[0]?.out ?? null
  }
  return tx ? run(tx) : k.transaction(run)
}

/** Standard Webhooks: every secret signs, so that one can be replaced without a gap. */
export function signatures(secrets: string[], id: string, at: number, payload: string): string {
  return secrets.map((secret) => {
    if (!secret.startsWith('v1,')) throw internal('Error generating signatures: invalid signature format')
    const key = Buffer.from(secret.slice(3).replace(/^whsec_/, ''), 'base64')
    return `v1,${new Bun.CryptoHasher('sha256', key).update(`${id}.${at}.${payload}`).digest('base64')}`
  }).join(', ')
}
async function callHttp(hook: Hook, payload: string): Promise<string | null> {
  const deadline = Date.now() + HTTP_TIMEOUT
  const tooSlow = () => unprocessable('hook_timeout', `Failed to reach hook within maximum time of ${(HTTP_TIMEOUT / 1000).toFixed(6)} seconds`)
  for (let i = 0; i < HTTP_TRIES; i++) {
    const id = uuid()
    const at = Math.floor(Date.now() / 1000)
    const headers = { 'Content-Type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(at), ...(hook.secrets.length > 0 ? { 'webhook-signature': signatures(hook.secrets, id, at, payload) } : {}), 'Accept-Encoding': 'identity' }
    let res: Response
    try {
      res = await (hook.fetch ?? fetch)(hook.uri, { method: 'POST', headers, body: payload, signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) })
    } catch (e) {
      if ((e as Error).name === 'TimeoutError') throw tooSlow()
      if (i === HTTP_TRIES - 1) throw unprocessable('hook_timeout_after_retry', 'Failed to reach hook after maximum retries')
      if (Date.now() + HTTP_PAUSE >= deadline) {
        await Bun.sleep(Math.max(0, deadline - Date.now()))
        throw tooSlow()
      }
      await Bun.sleep(HTTP_PAUSE)
      continue
    }
    if (res.status === 204) return null
    if (res.status === 200 || res.status === 202) return readAnswer(res)
    if (res.status === 429 || res.status === 503) {
      if (res.headers.get('retry-after')) continue
      throw internal('Service currently unavailable due to hook')
    }
    if (res.status === 400) throw internal('Invalid payload sent to hook')
    if (res.status === 401) throw internal('Hook requires authorization token')
    throw internal(`Unexpected status code returned from hook: ${res.status}`)
  }
  throw internal('Service currently unavailable due to hook')
}
async function readAnswer(res: Response): Promise<string> {
  const type = res.headers.get('content-type')
  if (!type) throw badRequest('hook_payload_invalid_content_type', 'Invalid Content-Type: Missing Content-Type header')
  if (type.split(';')[0].trim().toLowerCase() !== 'application/json') throw badRequest('hook_payload_invalid_content_type', `Invalid JSON response. Received content-type: ${type}`)
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength
    if (size > MAX_ANSWER) throw unprocessable('hook_payload_over_size_limit', `Payload size exceeded size limit of ${MAX_ANSWER} bytes`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const NEVER = '0001-01-01T00:00:00Z'
/** May refuse the account; not inside a transaction, which would stay open while the hook runs. */
export async function beforeUserCreated(k: Call, u: User): Promise<void> {
  if (k.c.hooks.before_user_created) await runHook(k, null, 'before_user_created', { user: { ...userJson(u), created_at: NEVER, updated_at: NEVER } })
}
export async function afterUserCreated(k: Call, u: User): Promise<void> {
  if (k.c.hooks.after_user_created) await runHook(k, null, 'after_user_created', { user: userJson(u) })
}
