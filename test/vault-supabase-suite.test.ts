// The statements and expected results are those of Supabase's own Vault tests (github.com/supabase/vault, test/sql/test.sql and
// test/expected/test.out, Apache-2.0), run over a connection made straight to Postgres. Left out: what only the extension has
// (its version, its getkey_script setting, plpgsql_check).
import { afterAll, beforeAll, expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { createNativeEngine } from '../src/node/native/engine.js'

let backend: BunbaseBackend
let sql: InstanceType<typeof Bun.SQL>
beforeAll(async () => {
  const engine = await createNativeEngine({ dataDir: mkdtempSync(`${tmpdir()}/tb-vsuite-`) })
  const e = engine.env!
  backend = await createBackend({ engine })
  // as Supabase's init.sql
  await backend.db.engine.exec(`
    create role bob login password 'bob';
    grant usage on schema vault to bob with grant option;
    grant select on vault.secrets, vault.decrypted_secrets to bob with grant option;
    grant execute on function vault.create_secret, vault.update_secret to bob with grant option;`)
  sql = new Bun.SQL(`postgresql://${e.PGUSER}@localhost:${e.PGPORT}/postgres?host=${encodeURIComponent(e.PGHOST)}`, { max: 1 })
})
afterAll(async () => {
  await sql.close()
  await backend.close()
})

it("Supabase's Vault test: create, read, update, as bob, and the empty secret", async () => {
  await sql.unsafe(`do $$ begin perform vault.create_secret('s3kr3t_k3y', 'a_name', 'this is the foo secret key'); end $$`)
  expect(await sql.unsafe(`SELECT decrypted_secret, description FROM vault.decrypted_secrets WHERE name = 'a_name'`)).toEqual([
    { decrypted_secret: 's3kr3t_k3y', description: 'this is the foo secret key' },
  ])
  await sql.unsafe(`select vault.update_secret((select id from vault.secrets where name = 'a_name'), new_name:='a_new_name', new_secret:='new_s3kr3t_k3y', new_description:='this is the bar key')`)
  expect(await sql.unsafe(`SELECT decrypted_secret, name, description FROM vault.decrypted_secrets`)).toEqual([
    { decrypted_secret: 'new_s3kr3t_k3y', name: 'a_new_name', description: 'this is the bar key' },
  ])
  await sql.unsafe('TRUNCATE vault.secrets')

  await sql.unsafe('set role bob')
  await sql.unsafe(`do $$ begin perform vault.create_secret ('foo', 'bar', 'baz'); end $$`)
  expect(await sql.unsafe(`SELECT (decrypted_secret COLLATE "default") as decrypted_secret, name, description FROM vault.decrypted_secrets WHERE name = 'bar'`)).toEqual([
    { decrypted_secret: 'foo', name: 'bar', description: 'baz' },
  ])
  await sql.unsafe(`select vault.update_secret((select id from vault.secrets where name = 'bar'), 'fooz', 'barz', 'bazz')`)
  expect(await sql.unsafe(`SELECT (decrypted_secret COLLATE "default") as decrypted_secret, name, description FROM vault.decrypted_secrets`)).toEqual([
    { decrypted_secret: 'fooz', name: 'barz', description: 'bazz' },
  ])
  await sql.unsafe('reset role')
  await sql.unsafe('truncate vault.secrets')

  await sql.unsafe(`do $$ begin perform vault.create_secret(new_secret := '', new_name := 'empty_secret'); end $$`)
  const [empty] = await sql.unsafe(`select decrypted_secret collate "default" as decrypted_secret from vault.decrypted_secrets where name = 'empty_secret'`)
  expect(empty.decrypted_secret).toBe('')
})

it("Supabase's check that every security definer function names pg_catalog before pg_temp finds nothing", async () => {
  const rows = await sql.unsafe(`
    WITH s AS (
      SELECT n.nspname AS schema_name, p.proname AS function_name, string_to_array(unnest(p.proconfig), '=') AS cfg
      FROM pg_proc p JOIN pg_namespace n ON p.pronamespace = n.oid WHERE prosecdef = TRUE
    ), paths AS (
      SELECT schema_name, function_name, string_to_array(btrim(cfg[2], '"'), ',') AS ary FROM s WHERE cfg[1] = 'search_path'
    ), trimmed AS (
      SELECT schema_name, function_name, ARRAY(SELECT pg_catalog.btrim(x) FROM unnest(ary) WITH ORDINALITY AS t (x, i) ORDER BY i) AS ary FROM paths
    )
    SELECT schema_name, function_name, ary FROM trimmed
    WHERE array_position(ary, 'pg_temp') < array_position(ary, 'pg_catalog') AND array_position(ary, 'pg_temp') IS NOT NULL AND array_position(ary, 'pg_catalog') IS NOT NULL`)
  expect(rows).toEqual([])
})
