import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { testEngine } from './helpers.js'

/** The schema caches are dropped only when a volatile RPC changed the schema (bunbase.ddl_epoch). */
const MIGRATION = `
create table doomed (id int primary key);
create table spare (id int primary key);
create function drop_doomed() returns void language plpgsql security definer as $$ begin drop table doomed; end $$;
create function helper() returns int language sql as $$ select 1 $$;
create function drop_helper() returns void language plpgsql security definer as $$ begin drop function helper(); end $$;
-- runs as the caller, who owns nothing and has no rights on the bunbase schema
create function with_temp() returns int language plpgsql as $$
declare n int;
begin
  create temp table scratch (v int) on commit drop;
  insert into scratch values (1), (2);
  select count(*) into n from scratch;
  return n;
end $$;
create function with_temp_dropped() returns int language plpgsql as $$
begin create temp table scratch2 (v int); drop table scratch2; return 1; end $$;
grant all on all tables in schema public to anon, authenticated;
`

let backend: BunbaseBackend
beforeAll(async () => {
  backend = await createBackend({
    engine: await testEngine(),
    migrations: [{ name: '20240101000000_epoch', sql: MIGRATION }],
  })
})
afterAll(() => backend.close())

const rpc = (fn: string) =>
  backend.fetch(
    new Request(`http://localhost:54321/rest/v1/rpc/${fn}`, {
      method: 'POST',
      body: '{}',
      headers: { apikey: backend.anonKey, Authorization: `Bearer ${backend.anonKey}`, 'content-type': 'application/json' },
    })
  )

describe('DDL epoch', () => {
  it('sees a dropped table', async () => {
    expect((await backend.db.getSchemaInfo('public')).tables.has('doomed')).toBe(true)
    expect((await rpc('drop_doomed')).status).toBe(204)
    expect((await backend.db.getSchemaInfo('public')).tables.has('doomed')).toBe(false)
  })

  it('sees a dropped function', async () => {
    expect((await rpc('helper')).status).toBe(200)
    expect((await rpc('drop_helper')).status).toBe(204)
    expect((await rpc('helper')).status).toBe(404)
    expect(((await (await rpc('helper')).json()) as { code: string }).code).toBe('PGRST202')
  })

  it.each([
    ['with_temp', 2],
    ['with_temp_dropped', 1],
  ])('lets an ordinary caller use a temp table, and keeps the cache (%s)', async (fn, result) => {
    const before = await backend.db.getSchemaInfo('public')
    const res = await rpc(fn)
    expect([res.status, await res.json()]).toEqual([200, result])
    expect(await backend.db.getSchemaInfo('public')).toBe(before)
  })
})
