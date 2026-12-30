/**
 * Turns thrown errors into PostgREST-shaped JSON error responses
 * ({ code, message, details, hint }) and maps Postgres SQLSTATEs to HTTP
 * statuses the way PostgREST does.
 */
import { pgErrorOf, statusForSqlState } from '../db/errors.js'
import { jsonResponse } from '../http.js'
import { ApiError } from '../types.js'
import { ParseError } from './parse.js'

export { jsonResponse, statusForSqlState }

/**
 * Normalize any thrown value into a JSON Response: ApiError/ParseError keep
 * their status; anything with a 5-char SQLSTATE is mapped via
 * {@link statusForSqlState}; everything else becomes a 500.
 */
export function errorToResponse(e: unknown): Response {
  if (e instanceof ApiError) {
    return jsonResponse(e.status, e.body)
  }
  if (e instanceof ParseError) {
    return jsonResponse(400, { code: 'PGRST100', message: e.message, details: null, hint: null })
  }
  const pg = pgErrorOf(e)
  if (pg) {
    return jsonResponse(statusForSqlState(pg.code), {
      code: pg.code,
      message: pg.message,
      details: pg.detail ?? null,
      hint: pg.hint ?? null,
    })
  }
  const message = e instanceof Error ? e.message : String(e)
  return jsonResponse(500, { code: 'PGRST500', message, details: null, hint: null })
}


