import { expect, it } from 'bun:test'
import { withLiterals } from '../src/db/literals.js'

/** Values are written into a statement only when every placeholder surely is one. */
it('fills in placeholders, also twice and in any order', () => {
  expect(withLiterals('select $1, $2', ['a', null])).toBe(`select E'a', null`)
  expect(withLiterals('update t set a = $2, b = $2 where id = $1', [1, `it's $1 \\`])).toBe(`update t set a = E'it''s $1 \\\\', b = E'it''s $1 \\\\' where id = E'1'`)
  expect(withLiterals(`select "a b", 'x', $2::int where $1 like '\\' or $1 = 'it''s'`, ['v', 3])).toBe(`select "a b", 'x', E'3'::int where E'v' like '\\' or E'v' = 'it''s'`)
  expect(withLiterals('select 1', [])).toBe('select 1')
})
it('leaves a statement alone when a placeholder may be something else', () => {
  for (const text of [
    `select '$1', $1`, `select "a$1", $1`, `select '$1', $2, $1`, `select "$2" where $1 = $2`, `select 'it''s $1', $1`, // in quotes
    `select E'\\'', $1, $1, '$1'`, `select U&'x', $1, $1`, // strings with other rules
    `select $1, $1 -- '`, `select /* ' */ $1, $1`, `select $$ $1 $$, $1`, `select $a$ $1 $a$, $1`, `select a$1, $1`, `select é$1, $1`,
    `select $1, $1, 'open`, `select $1, $1, "open`,
  ]) expect(withLiterals(text, text.includes('$2') ? ['a', 'b'] : ['a'])).toBeNull()
  expect(withLiterals('select $1, $3', ['a', 'b', 'c'])).toBeNull()
  expect(withLiterals('select $2, $2', ['a', 'b'])).toBeNull()
  expect(withLiterals('select $1, $1, $2', ['a'])).toBeNull()
  expect(withLiterals('select $01, $1', ['a'])).toBeNull()
  expect(withLiterals('select $1; select $1', ['a'])).toBeNull()
  expect(withLiterals('select $1, $1', ['a\0'])).toBeNull()
})
