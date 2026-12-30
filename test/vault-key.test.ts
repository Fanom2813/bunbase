import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectVaultKey } from '../src/cli/vault-key.js'

let dir = ''
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }))
const fresh = () => (dir = mkdtempSync(join(tmpdir(), 'vk-')))

describe('the key Vault encrypts with', () => {
  it('is its own for a new project, kept in a file only its owner reads, and the same at every start', () => {
    fresh()
    const data = join(dir, '.bunbase', 'pgdata')
    const key = projectVaultKey(dir, data, {})
    expect(key).toMatch(/^[0-9a-f]{64}$/)
    expect(statSync(join(dir, '.bunbase', 'vault-key')).mode & 0o777).toBe(0o600)
    mkdirSync(data, { recursive: true }) // the engine made it
    writeFileSync(join(data, 'PG_VERSION'), '17')
    expect(projectVaultKey(dir, data, {})).toBe(key)
  })

  it('is made for a folder that exists and is empty (a wasm project before its first start)', () => {
    fresh()
    const data = join(dir, '.bunbase', 'db')
    mkdirSync(data, { recursive: true })
    expect(projectVaultKey(dir, data, {})).toMatch(/^[0-9a-f]{64}$/)
  })

  it('is only looked up, never made, by a command that does not start the project', () => {
    fresh()
    const data = join(dir, '.bunbase', 'pgdata')
    expect(projectVaultKey(dir, data, {}, false)).toBeUndefined()
    const made = projectVaultKey(dir, data, {})
    expect(projectVaultKey(dir, data, {}, false)).toBe(made)
  })

  it('is not made for a project that has data and no key: its secrets are under the derived one', () => {
    fresh()
    const data = join(dir, '.bunbase', 'pgdata')
    mkdirSync(data, { recursive: true })
    writeFileSync(join(data, 'PG_VERSION'), '17')
    expect(projectVaultKey(dir, data, {})).toBeUndefined()
    expect(existsSync(join(dir, '.bunbase', 'vault-key'))).toBe(false)
  })

  it('is the one in BUNBASE_VAULT_KEY or VAULT_ENC_KEY (as a self-hosted Supabase sets it) when there is one', () => {
    fresh()
    expect(projectVaultKey(dir, join(dir, 'x'), { BUNBASE_VAULT_KEY: 'a' })).toBe('a')
    expect(projectVaultKey(dir, join(dir, 'x'), { VAULT_ENC_KEY: 'b' })).toBe('b')
    expect(existsSync(join(dir, '.bunbase', 'vault-key'))).toBe(false)
  })
})
