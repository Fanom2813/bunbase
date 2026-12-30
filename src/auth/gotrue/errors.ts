/** GoTrue's errors as they reach a client. */
import { pgErrorOf } from '../../db/errors.js'

/** Something was looked up and isn't there (GoTrue's `errNotFound` family); callers decide what that means. */
export class NotFound extends Error {}

export class HttpError extends Error {
  /** what really went wrong: a public Postgres error is answered in its own shape */
  internal?: unknown
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
  because(internal: unknown): this {
    this.internal = internal
    return this
  }
}
export const badRequest = (code: string, msg: string) => new HttpError(400, code, msg)
export const forbidden = (code: string, msg: string) => new HttpError(403, code, msg)
export const notFound = (code: string, msg: string) => new HttpError(404, code, msg)
export const unprocessable = (code: string, msg: string) => new HttpError(422, code, msg)
export const tooMany = (code: string, msg: string) => new HttpError(429, code, msg)
export const conflict = (msg: string) => new HttpError(409, 'conflict', msg)
export const internal = (msg: string) => new HttpError(500, 'unexpected_failure', msg)

export class OAuthError extends Error {
  constructor(readonly error: string, readonly description: string) {
    super(`${error}: ${description}`)
  }
}
export class WeakPassword extends Error {
  constructor(message: string, readonly reasons: string[]) {
    super(message)
  }
}
/** An error for the client that must not undo what the transaction did (GoTrue's `CommitWithError`). */
export class CommitWith {
  constructor(readonly error: Error) {}
}

export const DUPLICATE_EMAIL = 'A user with this email address has already been registered'
export const DUPLICATE_PHONE = 'A user with this phone number has already been registered'

const VERSION = 'X-Supabase-Api-Version'
const V2024 = '2024-01-01'
/** Go's `json.Marshal` also escapes these, so that JSON can sit inside HTML. */
const ESCAPES: Record<string, string> = { '<': '\\u003c', '>': '\\u003e', '&': '\\u0026', '\u2028': '\\u2028', '\u2029': '\\u2029' }
export const goJson = (body: unknown): string => JSON.stringify(body).replace(/[<>&\u2028\u2029]/g, (c) => ESCAPES[c])
export const json = (status: number, body: unknown, headers?: Headers): Response => {
  const h = new Headers(headers)
  h.set('Content-Type', 'application/json')
  return new Response(goJson(body), { status, headers: h })
}

/** The newest behaviour the client asked for; a date that isn't one counts as none. */
function wantsV2024(req: Request): boolean {
  const date = req.headers.get(VERSION) ?? ''
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(date)) && date >= V2024
}

/** Errors a trigger or constraint raised reach the client as Postgres worded them. */
function postgresError(e: unknown): { status: number; body: Record<string, unknown> } | null {
  const pg = pgErrorOf(e)
  if (!pg) return null
  const status = ['P0001', '23000', '23001', '23502', '23503', '23505', '23514', '23P01'].includes(pg.code) ? 500 : /^PT\d+$/.test(pg.code) ? Number(pg.code.slice(2)) : 0
  if (!status) return null
  return { status, body: { code: pg.code, message: pg.message, ...(pg.hint ? { hint: pg.hint } : {}), ...(pg.detail ? { detail: pg.detail } : {}) } }
}

/** `HandleResponseError` */
export function errorResponse(e: unknown, req: Request, headers?: Headers): Response {
  const h = new Headers(headers)
  const v2024 = wantsV2024(req)
  if (v2024) h.set(VERSION, V2024)
  if (e instanceof WeakPassword) {
    const weak_password = e.reasons.length > 0 ? { reasons: e.reasons } : {}
    if (v2024) return json(422, { code: 'weak_password', message: e.message, weak_password }, h)
    h.set('x-sb-error-code', 'weak_password')
    return json(422, { code: 422, error_code: 'weak_password', msg: e.message, weak_password }, h)
  }
  if (e instanceof OAuthError) return json(400, { error: e.error, ...(e.description ? { error_description: e.description } : {}) }, h)
  if (e instanceof HttpError) {
    if (e.code) h.set('x-sb-error-code', e.code)
    const code = e.code || (e.status === 500 ? 'unexpected_failure' : 'unknown')
    if (v2024) return json(e.status, { code, message: e.message }, h)
    const pg = postgresError(e.internal)
    if (pg) return json(pg.status, pg.body, h)
    return json(e.status, { code: e.status, error_code: code, msg: e.message }, h)
  }
  const message = 'Unexpected failure, please check server logs for more information'
  return v2024 ? json(500, { code: 'unexpected_failure', message }, h) : json(500, { code: 500, error_code: 'unexpected_failure', msg: message }, h)
}
