import { afterAll, beforeAll, expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { createNativeEngine } from '../src/node/native/engine.js'

let backend: BunbaseBackend
let url: string
beforeAll(async () => {
  const engine = await createNativeEngine({ dataDir: mkdtempSync(`${tmpdir()}/tb-vault-`) })
  const e = engine.env!
  url = `postgresql://${e.PGUSER}@localhost:${e.PGPORT}/postgres?host=${encodeURIComponent(e.PGHOST)}`
  backend = await createBackend({ engine })
})
afterAll(async () => {
  await backend.close()
})

it('Vault also works for a client that connects straight to Postgres', async () => {
  const sql = new Bun.SQL(url)
  try {
    await sql`select vault.create_secret('direct-secret', 'direct_name')`
    const [row] = await sql`select decrypted_secret from vault.decrypted_secrets where name = 'direct_name'`
    expect(row.decrypted_secret).toBe('direct-secret')
  } finally {
    await sql.close()
  }
})

it('and a secret made through Bunbase reads the same either way', async () => {
  await backend.db.query(`select vault.create_secret('via-bunbase', 'bb_name')`)
  const sql = new Bun.SQL(url)
  try {
    const [row] = await sql`select decrypted_secret from vault.decrypted_secrets where name = 'bb_name'`
    expect(row.decrypted_secret).toBe('via-bunbase')
  } finally {
    await sql.close()
  }
})
