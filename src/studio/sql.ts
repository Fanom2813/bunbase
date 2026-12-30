/**
 * Runs Studio's SQL and answers the way Supabase's `postgres-meta` service does:
 * same choice of result, same JSON types, same psql-style error text.
 */
import { rewriteMigrationSql } from '../db/sql-compat.js'
import type { Database } from '../db/database.js'
import type { EngineTextResult } from '../db/engine.js'
import { isSqlState } from '../db/errors.js'
import { parsePgArray } from '../node/native/wire.js'

/** A failed query, as Studio reads it. */
export interface StudioSqlError {
  message: string
  code: string
  formattedError: string
}

export type StudioSqlResult = { rows: Record<string, unknown>[]; error?: undefined } | { rows?: undefined; error: StudioSqlError }

const jsonArray = (text: string) => parsePgArray(text).map((v) => (v === null ? null : JSON.parse(v)))
const numberArray = (text: string) => parsePgArray(text).map((v) => (v === null ? null : Number(v)))
const bytes = (hex: string) => Buffer.from(hex.slice(2), 'hex').toJSON()

/**
 * node-postgres' parsers with postgres-meta's changes. Dates and intervals stay as
 * Postgres wrote them, so Studio shows them unchanged and a saved cell loses nothing.
 */
const PARSERS: Record<number, (text: string) => unknown> = {
  16: (t) => t === 't',
  17: bytes,
  20: (t) => (Number.isSafeInteger(Number(t)) ? Number(t) : t),
  21: Number,
  23: Number,
  26: Number,
  114: JSON.parse,
  199: jsonArray,
  // JSON has no NaN or Infinity
  700: (t) => (Number.isFinite(Number(t)) ? Number(t) : t),
  701: (t) => (Number.isFinite(Number(t)) ? Number(t) : t),
  1000: (t) => parsePgArray(t).map((v) => (v === null ? null : v === 't')),
  1001: (t) => parsePgArray(t).map((v) => (v === null ? null : bytes(v))),
  1005: numberArray,
  1007: numberArray,
  1021: numberArray,
  1022: numberArray,
  1028: numberArray,
  3802: JSON.parse,
  3807: jsonArray,
}
// arrays whose items stay text: cidr, name, "char", char, text, varchar, int8, macaddr, inet, dates, times, money, numeric, uuid, ranges
for (const oid of [651, 791, 1002, 1003, 1008, 1009, 1014, 1015, 1016, 1040, 1041, 1115, 1182, 1183, 1185, 1187, 1231, 1270, 2951, 3907]) {
  PARSERS[oid] = parsePgArray
}

/** One value as postgres-meta's JSON gives it. */
export function parseStudioValue(text: string, oid: number): unknown {
  const parse = PARSERS[oid]
  if (!parse) return text
  // a nested array ({{1,2},{3,4}}) is beyond the parser: Studio shows the text
  if (text.startsWith('{{') && parse !== JSON.parse && parse !== jsonArray) return text
  return parse(text)
}

/** Rows of text as objects. A plain loop: a table page or a schema listing has tens of thousands of values. */
export function studioRows({ fields, rows }: EngineTextResult): Record<string, unknown>[] {
  const names = fields.map((f) => f.name)
  const types = fields.map((f) => f.type)
  return rows.map((row) => {
    const out: Record<string, unknown> = {}
    for (let i = 0; i < names.length; i++) {
      const text = row[i]
      const value = text === null ? null : parseStudioValue(text, types[i])
      // assigning this one name would change the object instead of adding a column
      if (names[i] === '__proto__') Object.defineProperty(out, names[i], { value, enumerable: true, configurable: true, writable: true })
      else out[names[i]] = value
    }
    return out
  })
}

/** Run `sql` (one statement or a script) as the superuser. */
export async function runStudioSql(db: Database, query: string): Promise<StudioSqlResult> {
  // `create extension pg_cron` and its like: Bunbase has them as plain SQL, so it is already done
  const sql = /\bextension\b/i.test(query) ? rewriteMigrationSql(query, true) : query
  try {
    const text = db.execText(sql)
    if (!text) {
      const all = (await db.execMany(sql)) ?? [await db.query(sql)]
      return { rows: all.findLast((r) => r.rows.length > 0)?.rows ?? [] }
    }
    // of a script, the last statement that returned rows
    const last = (await text).findLast((r) => r.rows.length > 0)
    return { rows: last ? studioRows(last) : [] }
  } catch (e) {
    return { error: describeError(e, sql) }
  } finally {
    await db.invalidateIfSchemaChanged().catch(() => {})
    // on an engine with one shared session, a `SET` here would reach every later request
    await db.resetSession().catch(() => {})
  }
}

type PgError = Error & Partial<Record<'code' | 'severity' | 'position' | 'detail' | 'hint' | 'internalQuery' | 'where', string>>

/** The error as psql prints it, with a caret under the offending character. */
function describeError(e: unknown, sql: string): StudioSqlError {
  const err = (e instanceof Error ? e : new Error(String(e))) as PgError
  const code = err.code
  if (!isSqlState(code)) return { message: err.message, code: '', formattedError: err.message }
  let text = `${err.severity ?? 'ERROR'}:  ${code}: ${err.message}\n`
  if (err.position) {
    const before = [...sql].slice(0, Number(err.position) - 1).join('') // Postgres counts characters
    const number = before.split('\n').length
    const offset = before.length - (before.lastIndexOf('\n') + 1)
    text += `LINE ${number}: ${sql.split('\n')[number - 1]}\n${' '.repeat(7 + String(number).length + offset)}^\n`
  }
  if (err.detail) text += `DETAIL:  ${err.detail}\n`
  if (err.hint) text += `HINT:  ${err.hint}\n`
  if (err.internalQuery) text += `QUERY:  ${err.internalQuery}\n`
  if (err.where) text += `CONTEXT:  ${err.where}\n`
  return { message: err.message, code, formattedError: text }
}

/**
 * Run a query through one of the read-only functions (see the bootstrap SQL). The rows
 * come as JSON, so that every engine gives the same types. The transaction is undone at
 * the end, and with it any setting the query changed on this connection.
 */
export async function runReadOnly(db: Database, call: string, params: string[]): Promise<Record<string, unknown>[]> {
  const undo = new Error('undo')
  let rows: { row: string }[] = []
  await db
    .transaction(async (q) => {
      await q('set transaction read only')
      await q(`set local timezone = 'UTC'`)
      rows = (await q(`select r::text as row from ${call} r`, params)).rows as { row: string }[]
      throw undo
    })
    .catch((e) => {
      if (e !== undo) throw e
    })
  return rows.map((r) => JSON.parse(r.row))
}
