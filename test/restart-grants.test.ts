import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'

/**
 * The bootstrap SQL runs on every start. Its blanket grants used to run with it
 * and undo the revokes a project's migrations had made (bunbase#154).
 */
const MIGRATION = `
create table open_items (id int primary key);
create table locked_items (id int primary key);
revoke all on locked_items from anon, authenticated;
create sequence locked_seq;
revoke all on sequence locked_seq from anon;
create function open_fn() returns text language sql as $$ select 'ok' $$;
create function locked_fn() returns text language sql security definer as $$ select 'reached' $$;
revoke execute on function locked_fn() from public, anon, authenticated;
revoke execute on function pgmq.drop_queue(text) from public, anon, authenticated;
alter default privileges in schema public revoke all on tables from anon;
`
const migrations = [{ name: '20260101000000_locked.sql', sql: MIGRATION }]
const dir = mkdtempSync(join(tmpdir(), 'restart-grants-'))
let backend: BunbaseBackend

async function start(): Promise<BunbaseBackend> {
  if (process.env.BUNBASE_TEST_ENGINE === 'native') {
    const { createNativeEngine } = await import('../src/node/native/engine.js')
    return createBackend({ engine: await createNativeEngine({ dataDir: join(dir, 'pg') }), migrations })
  }
  return createBackend({ dataDir: join(dir, 'pg'), migrations })
}
const rpc = async (fn: string, key: string) =>
  (
    await backend.fetch(
      new Request(`http://localhost:54321/rest/v1/rpc/${fn}`, {
        method: 'POST',
        headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: '{}',
      })
    )
  ).status
const privileges = async () =>
  (
    await backend.db.query(`select
      has_table_privilege('anon', 'locked_items', 'select') as locked_table,
      has_sequence_privilege('anon', 'locked_seq', 'usage') as locked_seq,
      has_function_privilege('anon', 'pgmq.drop_queue(text)', 'execute') as locked_queue_fn,
      has_table_privilege('anon', 'open_items', 'select') as open_table,
      has_function_privilege('anon', 'pgmq.pop(text)', 'execute') as open_queue_fn`)
  ).rows[0]
const EXPECTED = { locked_table: false, locked_seq: false, locked_queue_fn: false, open_table: true, open_queue_fn: true }

beforeAll(async () => {
  backend = await start()
})
afterAll(async () => {
  await backend.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('privileges across a restart', () => {
  it('keeps what the migrations revoked, and what they left open', async () => {
    expect(await privileges()).toEqual(EXPECTED)
    expect([await rpc('locked_fn', backend.anonKey), await rpc('open_fn', backend.anonKey)]).toEqual([401, 200])

    await backend.close()
    backend = await start()

    expect(await privileges()).toEqual(EXPECTED)
    expect([await rpc('locked_fn', backend.anonKey), await rpc('open_fn', backend.anonKey)]).toEqual([401, 200])
  })

  it('keeps changed default privileges, and the untouched ones still apply', async () => {
    await backend.db.exec(`create table later (id int); create function later_fn() returns int language sql as 'select 1'`)
    const r = await backend.db.query(`select has_table_privilege('anon', 'later', 'select') as anon_table,
      has_table_privilege('authenticated', 'later', 'select') as user_table,
      has_function_privilege('anon', 'later_fn()', 'execute') as fn`)
    expect(r.rows[0]).toEqual({ anon_table: false, user_table: true, fn: true })
  })
})
