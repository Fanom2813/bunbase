/**
 * `auth.uid()` and `auth.role()` without parsing the token's claims for every row.
 *
 * A policy such as `auth.uid() = owner` runs once per row that a query looks at, and GoTrue's functions turn the whole
 * claims JSON into jsonb each time. So a request also sets the two values on their own, beside a copy of the claims they
 * came from. The functions use them only while `request.jwt.claims` still is that same text: SQL that changes the claims
 * on the way (to act as someone else) gets what the new claims say, as does a connection that never set the values.
 */
import type { DbEngine } from './engine.js'
import { escapedLiteral } from './literals.js'

/** function name, claim, and the type the function gives */
const FUNCTIONS = [
  ['uid', 'sub', 'uuid'],
  ['role', 'role', 'text'],
] as const

/**
 * `set_config(...)` calls for the claims of one request, to go into a select list. `json` is `claims` as text.
 * Claims that jsonb would read differently from JavaScript are left to the functions' own parsing.
 */
export function claimSettings(json: string, claims: Record<string, unknown> | null): string {
  const plain = `set_config('request.jwt.claims', ${escapedLiteral(json)}, true)`
  if (!claims) return plain
  let values = ''
  for (const [, claim] of FUNCTIONS) {
    const v = claims[claim] ?? null
    if (v !== null && (typeof v !== 'string' || v === '' || /[\0\p{Surrogate}]/u.test(v))) return plain
    values += `, set_config('bunbase.${claim}', ${escapedLiteral(v ?? '')}, true)`
  }
  return `set_config('bunbase.claims', ${plain}, true)${values}`
}

const own = (claim: string): string => `nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> '${claim}'`
const squash = (sql: string): string => sql.replace(/\s+/g, '')

/** Swap GoTrue's two functions for the ones described above. One that a project has written itself stays. */
export async function installClaimFunctions(engine: DbEngine): Promise<void> {
  const { rows } = await engine.query<{ name: string; body: string }>(
    `select proname::text as name, prosrc as body from pg_proc where pronamespace = 'auth'::regnamespace and pronargs = 0 and proname in ('uid', 'role')`
  )
  const found = new Map(rows.map((r) => [r.name, squash(r.body)]))
  const sql = FUNCTIONS.flatMap(([name, claim, type]) => {
    const legacy = `nullif(current_setting('request.jwt.claim.${claim}', true), '')`
    if (found.get(name) !== squash(`select coalesce(${legacy}, (${own(claim)}))::${type}`)) return []
    return `create or replace function auth.${name}() returns ${type} language sql stable as $$
  select coalesce(
    ${legacy},
    case when current_setting('bunbase.claims', true) = current_setting('request.jwt.claims', true)
      then nullif(current_setting('bunbase.${claim}', true), '')
      else ${own(claim)}
    end
  )::${type}
$$;`
  })
  if (sql.length > 0) await engine.exec(sql.join('\n'))
}
