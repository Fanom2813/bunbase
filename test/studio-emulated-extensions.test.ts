import { afterAll, beforeAll, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { runStudioSql } from '../src/studio/sql.js'

let backend: BunbaseBackend
beforeAll(async () => {
  backend = await createBackend({})
})
afterAll(async () => {
  await backend.close()
})

it('asking for the extensions Bunbase has as SQL is already done; another missing one is still an error', async () => {
  for (const name of ['pg_cron', 'pg_net', 'supabase_vault', 'pgmq']) {
    const ok = await runStudioSql(backend.db, `create extension if not exists ${name} with schema extensions;`)
    expect(ok.error).toBeUndefined()
  }
  expect((await runStudioSql(backend.db, `create extension if not exists "pg_cron"; select cron.schedule('x', '* * * * *', 'select 1')`)).error).toBeUndefined()
  expect((await runStudioSql(backend.db, 'create extension not_a_real_extension')).error).toBeDefined()
})
