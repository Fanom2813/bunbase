import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configChanged, pendingMigrations, pendingMigrationsText, rememberConfig, watchForgotten } from '../src/cli/pending.js'

let dir = ''
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }))
const project = () => {
  dir = mkdtempSync(join(tmpdir(), 'pending-'))
  mkdirSync(join(dir, 'supabase', 'migrations'), { recursive: true })
  writeFileSync(join(dir, 'supabase', 'config.toml'), '[auth]\njwt_expiry = 3600\n')
  return dir
}

describe('forgotten migrations and config', () => {
  it('lists the migration files the ledger does not have', async () => {
    project()
    writeFileSync(join(dir, 'supabase', 'migrations', '20260101000000_a.sql'), 'select 1')
    writeFileSync(join(dir, 'supabase', 'migrations', '20260102000000_b.sql'), 'select 2')
    expect(await pendingMigrations(dir, [{ version: '20260101000000', name: '20260101000000_a' }])).toEqual(['20260102000000_b'])
    expect(await pendingMigrations(dir, [])).toHaveLength(2)
    expect(pendingMigrationsText(['x'])).toContain('1 migration is not applied yet (x)')
  })

  it('notices a config.toml change after the server started, but not an [api] one it applies itself', () => {
    project()
    rememberConfig(dir)
    expect(configChanged(dir)).toBe(false)
    writeFileSync(join(dir, 'supabase', 'config.toml'), '[auth]\njwt_expiry = 3600\n[api]\nschemas = ["public","food"]\n')
    expect(configChanged(dir)).toBe(false)
    writeFileSync(join(dir, 'supabase', 'config.toml'), '[auth]\njwt_expiry = 60\n')
    expect(configChanged(dir)).toBe(true)
  })

  it('says it once, a moment after the file stops changing', async () => {
    project()
    const said: string[] = []
    watchForgotten(dir, async () => [], (t) => said.push(t))
    writeFileSync(join(dir, 'supabase', 'migrations', '20260105000000_c.sql'), 'select 1')
    await Bun.sleep(2500)
    writeFileSync(join(dir, 'supabase', 'migrations', '20260105000000_c.sql'), 'select 1;')
    await Bun.sleep(2500)
    expect(said).toHaveLength(1)
    expect(said[0]).toContain('20260105000000_c')
  })
})
