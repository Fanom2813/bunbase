/** Values as Postgres text: bound to a statement, or written into it. */

/** A literal that means the same whatever `standard_conforming_strings` is; for text that runs with our own rights. */
export function escapedLiteral(value: string): string {
  // most values have nothing to escape: skip the two copies
  if (!NEEDS_ESCAPE.test(value)) return `E'${value}'`
  return `E'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`
}
const NEEDS_ESCAPE = /['\\]/

/** Match PGlite's param serialization: arrays → pg literals, objects → JSON, the rest as text. */
export function normalizeParams(params: unknown[]): (string | null)[] {
  return params.map((p) => {
    if (p === null || p === undefined) return null
    if (Array.isArray(p)) return pgArrayLiteral(p)
    if (p instanceof Date) return p.toISOString()
    if (typeof p === 'object') return JSON.stringify(p)
    return String(p)
  })
}

/** Longer statements take the ordinary path, which doesn't copy the values into the text. */
const MAX_LITERALS = 256 * 1024

const PLACEHOLDER = /\$\d+/g
/** Text whose quotes can't be told by simple rules: comments, E'' strings, dollar quotes, and names such as a$1. */
const UNCLEAR = /--|\/\*|[eE&]'|\$[^\d]|\$$|[\w$\u0080-\uffff]\$\d/
/** A string, or a name in quotes. */
const QUOTED = /'[^']*'|"[^"]*"/g

/**
 * Whether the placeholders in `text` are exactly $1 to $n. Text can also hold values already (REST filters), and one that
 * looks like a placeholder must not be filled in. In order and once each, such a one makes a `$n` too many. Used twice or in
 * another order they only count when none is in quotes.
 */
function onlyPlaceholders(text: string, n: number): boolean {
  const holes = text.match(PLACEHOLDER) ?? []
  if (holes.length === n && holes.every((h, i) => h === `$${i + 1}`)) return true
  const used = new Set(holes)
  if (used.size !== n) return false
  for (let i = 1; i <= n; i++) if (!used.has(`$${i}`)) return false
  if (UNCLEAR.test(text)) return false
  const bare = text.replace(QUOTED, '')
  return !/['"]/.test(bare) && bare.match(PLACEHOLDER)?.length === holes.length
}

/**
 * A statement with its values written in, or null when that could change its
 * meaning. The message it goes in may hold several statements, so `text` must not
 * hold a `;` of its own, even in a value.
 */
export function withLiterals(text: string, params: unknown[]): string | null {
  if (text.includes(';') || !onlyPlaceholders(text, params.length)) return null
  const values = normalizeParams(params)
  const out = text.replace(PLACEHOLDER, (h) => {
    const v = values[Number(h.slice(1)) - 1]
    return v === null ? 'null' : escapedLiteral(v)
  })
  // a NUL would end the message early; Postgres refuses it in a bound value
  return out.length > MAX_LITERALS || out.includes('\0') ? null : out
}

/** Serialize a JS array into a Postgres array literal (`{a,b,...}`), recursing for nested arrays. */
export function pgArrayLiteral(arr: unknown[]): string {
  const items = arr.map((el): string => {
    if (el === null || el === undefined) return 'NULL'
    if (Array.isArray(el)) return pgArrayLiteral(el)
    if (typeof el === 'number' || typeof el === 'boolean') return String(el)
    const s = typeof el === 'object' ? JSON.stringify(el) : String(el)
    return `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
  })
  return `{${items.join(',')}}`
}
