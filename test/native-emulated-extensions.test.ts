import { afterAll, beforeAll, expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { createNativeEngine } from '../src/node/native/engine.js'

let backend: BunbaseBackend
beforeAll(async () => {
  backend = await createBackend({ engine: await createNativeEngine({ dataDir: mkdtempSync(`${tmpdir()}/tb-ext-`) }) })
})
afterAll(async () => {
  await backend.close()
})

it('pg_cron, pg_net, supabase_vault and pgmq are listed, and can be created and used', async () => {
  const names = ['pg_cron', 'pg_net', 'supabase_vault', 'pgmq']
  const listed = (await backend.db.query<{ name: string }>(`select name from pg_available_extensions where name = any($1)`, [names])).rows.map((r) => r.name)
  expect(listed.sort()).toEqual([...names].sort())
  for (const n of names) await backend.db.query(`create extension if not exists ${n} with schema extensions`)
  const made = (await backend.db.query<{ extname: string }>(`select extname from pg_extension where extname = any($1)`, [names])).rows.map((r) => r.extname)
  expect(made.sort()).toEqual([...names].sort())
  // the SQL behind them is as it was
  expect((await backend.db.query(`select cron.schedule('t', '* * * * *', 'select 1')`)).rows).toHaveLength(1)
  expect((await backend.db.query(`select vault.create_secret('s', 'n')`)).rows).toHaveLength(1)
})
