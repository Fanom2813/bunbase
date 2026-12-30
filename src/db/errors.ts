/** Postgres error details carried by engine errors and Bun's SQL client. */
export interface PgError {
  code: string
  message?: string
  detail?: string
  hint?: string
}

const SQLSTATE = /^[0-9A-Z]{5}$/

/** Whether `code` is a five-character Postgres SQLSTATE. */
export function isSqlState(code: unknown): code is string {
  return typeof code === 'string' && SQLSTATE.test(code)
}

/** The SQLSTATE on a thrown error: `code`, or `errno` as Bun's client reports it. */
export function sqlStateOf(e: unknown): string | undefined {
  const pg = e as { code?: unknown; errno?: unknown } | null | undefined
  if (isSqlState(pg?.code)) return pg.code
  if (isSqlState(pg?.errno)) return pg.errno
  return undefined
}

/** The Postgres details of a thrown error, or null when it carries no SQLSTATE. */
export function pgErrorOf(e: unknown): PgError | null {
  const code = sqlStateOf(e)
  if (!code) return null
  const pg = e as PgError
  return { code, message: pg.message, detail: pg.detail, hint: pg.hint }
}

/** HTTP status for a Postgres SQLSTATE, following PostgREST's mapping. */
export function statusForSqlState(code: string): number {
  switch (code) {
    case '42501':
      return 403
    case '23503':
    case '23505':
      return 409
    case '42P01': // undefined_table
    case '42883': // undefined_function
      return 404
    case '40P01': // deadlock
    case '40001': // serialization_failure
      return 409
    case '57014': // query_canceled
      return 408
    default:
      return 400
  }
}
