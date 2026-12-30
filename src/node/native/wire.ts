/** Postgres values and errors as the rest of the code sees them, whichever engine ran the query. */

/** A Postgres error with its structured fields. */
export class PgWireError extends Error {
  /** SQLSTATE code */
  code?: string
  /** human-readable detail line */
  detail?: string
  /** suggested fix, if the server sent one */
  hint?: string
  /** severity level, e.g. ERROR / FATAL */
  severity?: string
  /** 1-based character in the query the error points at */
  position?: string
  /** what Postgres was doing (e.g. the function it was in) */
  where?: string
  constructor(
    message: string,
    fields: { code?: string; detail?: string; hint?: string; severity?: string; position?: string; where?: string }
  ) {
    super(message)
    this.code = fields.code
    this.detail = fields.detail
    this.hint = fields.hint
    this.severity = fields.severity
    this.position = fields.position
    this.where = fields.where
  }
}

/** Decode a text-format value by type OID to match PGlite's JS types. */
export function decodeValue(text: string, oid: number): unknown {
  switch (oid) {
    case 16: // bool
      return text === 't'
    case 20: {
      // int8: values beyond 2^53 lose precision as a JS number - return the
      // string in that range (matching node-postgres' default) so large ids
      // (snowflake, long-lived pgmq msg_ids) survive intact.
      const n = Number(text)
      return Number.isSafeInteger(n) ? n : text
    }
    case 21: // int2
    case 23: // int4
    case 26: // oid
      return Number(text)
    case 700:
    case 701: // float4/8
      return Number(text)
    case 114: // json
    case 3802: // jsonb
      return JSON.parse(text)
    case 1114: // timestamp
      return new Date(text.replace(' ', 'T') + 'Z')
    case 1184: {
      // timestamptz: "2026-07-05 14:00:00.1+00"
      let iso = text.replace(' ', 'T')
      if (/[+-]\d\d$/.test(iso)) iso += ':00'
      return new Date(iso)
    }
    case 1000: // _bool
      return parsePgArray(text).map((v) => v === 't')
    case 1007: // _int4
      return parsePgArray(text).map((v) => (v === null ? null : Number(v)))
    case 1016: // _int8: preserve values beyond 2^53 as strings, matching the scalar int8 case
      return parsePgArray(text).map((v) => {
        if (v === null) return null
        const n = Number(v)
        return Number.isSafeInteger(n) ? n : v
      })
    case 199: // _json
    case 3807: // _jsonb
      return parsePgArray(text).map((v) => (v === null ? null : JSON.parse(v)))
    case 1005: // _int2
    case 1028: // _oid
      return parsePgArray(text).map((v) => (v === null ? null : Number(v)))
    case 1002: // _char
    case 1003: // _name (e.g. array_agg over pg_enum.enumlabel / catalog name columns)
    case 1009: // _text
    case 1015: // _varchar
      return parsePgArray(text)
    default:
      return text
  }
}

/** Parse a one-dimensional Postgres array literal: {a,"b c",NULL} */
export function parsePgArray(text: string): (string | null)[] {
  const out: (string | null)[] = []
  if (text.length < 2) return out
  let i = 1
  while (i < text.length - 1) {
    if (text[i] === ',') {
      i++
      continue
    }
    if (text[i] === '"') {
      let value = ''
      i++
      while (text[i] !== '"') {
        if (text[i] === '\\') i++
        value += text[i++]
      }
      i++
      out.push(value)
    } else {
      let value = ''
      while (i < text.length - 1 && text[i] !== ',') value += text[i++]
      out.push(value === 'NULL' ? null : value)
    }
  }
  return out
}
