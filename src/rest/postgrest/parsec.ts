/**
 * A small port of Haskell's Parsec. PostgREST puts Parsec's own error text in its answers
 * (`unexpected "x" expecting "not" or operator (eq, gt, ...)`), and which texts are merged
 * depends on where each alternative failed, so the combinators follow Parsec's rules exactly.
 */

const enum Msg { SysUnexpect, Unexpect, Expect, Message }
interface PError { pos: number; msgs: [Msg, string][] }
interface Result<T> { ok: boolean; consumed: boolean; pos: number; err: PError; value?: T }
export type Parser<T> = (s: string[], pos: number) => Result<T>

const unknown = (pos: number): PError => ({ pos, msgs: [] })
const good = <T>(value: T, consumed: boolean, pos: number, err: PError): Result<T> => ({ ok: true, consumed, pos, err, value })
const bad = (consumed: boolean, err: PError): Result<never> => ({ ok: false, consumed, pos: err.pos, err })

function merge(a: PError, b: PError): PError {
  if (b.msgs.length === 0) return a.msgs.length || a.pos >= b.pos ? a : b
  if (a.msgs.length === 0) return b
  return a.pos > b.pos ? a : a.pos < b.pos ? b : { pos: a.pos, msgs: [...a.msgs, ...b.msgs] }
}
/** Replaces every message of the same kind, as Parsec's setErrorMessage does. */
const withMessage = (e: PError, kind: Msg, text: string): PError => ({ pos: e.pos, msgs: [[kind, text], ...e.msgs.filter((m) => m[0] !== kind)] })

/** Haskell's `show` of a string. */
export const hsShow = (s: string): string => {
  let out = '"'
  for (const c of s) {
    const n = c.codePointAt(0)!
    out += c === '"' ? '\\"' : c === '\\' ? '\\\\' : c === '\n' ? '\\n' : c === '\t' ? '\\t' : c === '\r' ? '\\r' : n < 32 || n > 126 ? `\\${n}` : c
  }
  return `${out}"`
}

export const pure = <T>(v: T): Parser<T> => (_, pos) => good(v, false, pos, unknown(pos))
export const fail: Parser<never> = (_, pos) => bad(false, unknown(pos))

export const bind = <A, B>(p: Parser<A>, f: (a: A) => Parser<B>): Parser<B> => (s, pos) => {
  const a = p(s, pos)
  if (!a.ok) return a as Result<never>
  const b = f(a.value!)(s, a.pos)
  if (b.consumed) return b
  const err = merge(a.err, b.err)
  return b.ok ? good(b.value!, a.consumed, b.pos, err) : bad(a.consumed, err)
}
export const map = <A, B>(p: Parser<A>, f: (a: A) => B): Parser<B> => (s, pos) => {
  // bind(p, a => pure(f(a))) without allocating a parser and empty error for each success.
  const r = p(s, pos)
  if (!r.ok) return r as Result<never>
  const err = r.err.msgs.length === 0 && r.err.pos < r.pos ? unknown(r.pos) : r.err
  return good(f(r.value!), r.consumed, r.pos, err)
}
export const then = <B>(p: Parser<unknown>, q: Parser<B>): Parser<B> => bind(p, () => q)
export const skip = <A>(p: Parser<A>, q: Parser<unknown>): Parser<A> => bind(p, (a) => map(q, () => a))
export const between = <T>(open: Parser<unknown>, close: Parser<unknown>, p: Parser<T>): Parser<T> => then(open, skip(p, close))
/** One after the other, giving all the values. */
export const seq = <T extends unknown[]>(...ps: { [K in keyof T]: Parser<T[K]> }): Parser<T> =>
  ps.reduceRight<Parser<unknown[]>>((rest, p) => bind(p as Parser<unknown>, (x) => map(rest, (xs) => [x, ...xs])), pure([])) as Parser<T>

export const alt = <T>(...ps: Parser<T>[]): Parser<T> =>
  ps.reduceRight((q, p) => (s, pos) => {
    const a = p(s, pos)
    if (a.ok || a.consumed) return a
    const b = q(s, pos)
    if (b.consumed) return b
    const err = merge(a.err, b.err)
    return b.ok ? good(b.value!, false, b.pos, err) : bad(false, err)
  })
/** `try`: a failure counts as having read nothing. */
export const attempt = <T>(p: Parser<T>): Parser<T> => (s, pos) => {
  const r = p(s, pos)
  return r.ok ? r : bad(false, r.err)
}
export const lookAhead = <T>(p: Parser<T>): Parser<T> => (s, pos) => {
  const r = p(s, pos)
  return r.ok ? good(r.value!, false, pos, unknown(pos)) : r
}
/** `p <?> name` */
export const label = <T>(p: Parser<T>, name: string): Parser<T> => (s, pos) => {
  const r = p(s, pos)
  if (r.consumed) return r
  if (r.ok) return r.err.msgs.length === 0 ? r : { ...r, err: withMessage(r.err, Msg.Expect, name) }
  return bad(false, withMessage(r.err, Msg.Expect, name))
}
export const many = <T>(p: Parser<T>): Parser<T[]> => (s, pos) => {
  const out: T[] = []
  let at = pos
  for (;;) {
    const r = p(s, at)
    if (!r.ok) return r.consumed ? bad(true, r.err) : good(out, out.length > 0, at, r.err)
    if (!r.consumed) throw new Error('many: the parser reads nothing')
    out.push(r.value!)
    at = r.pos
  }
}
export const many1 = <T>(p: Parser<T>): Parser<T[]> => {
  const rest = many(p)
  return bind(p, (x) => map(rest, (xs) => [x, ...xs]))
}
export const sepBy1 = <T>(p: Parser<T>, sep: Parser<unknown>): Parser<T[]> => {
  const rest = many(then(sep, p))
  return bind(p, (x) => map(rest, (xs) => [x, ...xs]))
}
export const sepBy = <T>(p: Parser<T>, sep: Parser<unknown>): Parser<T[]> => alt(sepBy1(p, sep), pure<T[]>([]))
export const option = <T, D>(d: D, p: Parser<T>): Parser<T | D> => alt<T | D>(p, pure(d))
export const optional = <T>(p: Parser<T>): Parser<T | undefined> => option(undefined, p)

export const satisfy = (f: (c: string) => boolean): Parser<string> => (s, pos) =>
  pos >= s.length
    ? bad(false, { pos, msgs: [[Msg.SysUnexpect, '']] })
    : f(s[pos])
      ? good(s[pos], true, pos + 1, unknown(pos + 1))
      : bad(false, { pos, msgs: [[Msg.SysUnexpect, hsShow(s[pos])]] })
export const char = (c: string): Parser<string> => label(satisfy((x) => x === c), hsShow(c))
export const oneOf = (cs: string): Parser<string> => satisfy((x) => cs.includes(x))
export const noneOf = (cs: string): Parser<string> => satisfy((x) => !cs.includes(x))
export const anyChar = satisfy(() => true)
export const digit = label(satisfy((c) => c >= '0' && c <= '9'), 'digit')
export const letter = label(satisfy((c) => /\p{L}/u.test(c)), 'letter')
export const string = (text: string): Parser<string> => {
  const want = [...text]
  const expected = hsShow(text)
  return (s, pos) => {
    for (let i = 0; i < want.length; i++) {
      if (s[pos + i] === want[i]) continue
      return bad(i > 0, { pos, msgs: [[Msg.Expect, expected], [Msg.SysUnexpect, pos + i >= s.length ? '' : hsShow(s[pos + i])]] })
    }
    return good(text, want.length > 0, pos + want.length, unknown(pos + want.length))
  }
}
/** Haskell's `show` of one character. */
const showChar = (c: string): string => (c === "'" ? "'\\''" : c === '"' ? `'"'` : `'${hsShow(c).slice(1, -1)}'`)
export const notFollowedBy = (p: Parser<string>): Parser<void> => (s, pos) => {
  const r = p(s, pos)
  return r.ok ? bad(false, { pos: r.pos, msgs: [[Msg.Unexpect, showChar(r.value!)]] }) : good(undefined, false, pos, merge(r.err, unknown(pos)))
}
export const eof: Parser<void> = label((s, pos) => (pos < s.length ? bad(false, { pos, msgs: [[Msg.Unexpect, showChar(s[pos])]] }) : good(undefined, false, pos, unknown(pos))), 'end of input')

const clean = (xs: string[]): string[] => [...new Set(xs.filter((x) => x !== ''))]
function showMany(pre: string, xs: string[]): string {
  const ms = clean(xs)
  if (ms.length === 0) return ''
  const list = ms.length === 1 ? ms[0] : `${ms.slice(0, -1).join(', ')} or ${ms[ms.length - 1]}`
  return pre ? `${pre} ${list}` : list
}

/** A parse failure, worded as PostgREST words it. */
export class ParsecError extends Error {
  constructor(message: string, readonly details: string) {
    super(message)
  }
}

export function run<T>(p: Parser<T>, name: string, text: string): T {
  const s = [...text]
  const r = p(s, 0)
  if (r.ok) return r.value!
  let line = 1
  let col = 1
  for (const c of s.slice(0, r.err.pos)) {
    if (c === '\n') [line, col] = [line + 1, 1]
    else col = c === '\t' ? col + 8 - ((col - 1) % 8) : col + 1
  }
  const of = (kind: Msg): string[] => r.err.msgs.filter((m) => m[0] === kind).map((m) => m[1])
  const sys = of(Msg.SysUnexpect)
  const un = of(Msg.Unexpect)
  const parts = clean([
    un.length > 0 || sys.length === 0 ? '' : `unexpected ${sys[0] || 'end of input'}`,
    showMany('unexpected', un),
    showMany('expecting', of(Msg.Expect)),
    showMany('', of(Msg.Message)),
  ])
  throw new ParsecError(`"${name}" (line ${line}, column ${col})`, r.err.msgs.length === 0 ? 'unknown parse error' : parts.join(' ').trim())
}
