import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { loadStoredSecrets, saveStoredSecrets, withStored } from '../src/functions/secret-store.js'
import { StudioPack, writePack } from '../src/studio/pack.js'
import { startStudio, type RunningStudio } from '../src/studio/server.js'
import { testEngine } from './helpers.js'

let backend: BunbaseBackend
let studio: RunningStudio
let dir: string
let env: Record<string, string>
let reloads = 0

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'studio-secrets-'))
  env = { FROM_DOTENV: 'a' }
  backend = await createBackend({ engine: await testEngine(), log: () => {} })
  const pack = await writePack(new Map([['_shell.html', Buffer.from('x')]]), 5)
  studio = startStudio(backend, {
    port: 0, apiPort: 1234, dir, pages: () => StudioPack.open(new Blob([pack])),
    secrets: {
      list: () => env,
      save: async (change) => {
        saveStoredSecrets(dir, change)
        env = withStored(dir, { FROM_DOTENV: 'a' })
        reloads++
      },
    },
  })
})
afterAll(async () => {
  await studio?.close()
  await backend?.close()
  rmSync(dir, { recursive: true, force: true })
})

const call = (method: string, body?: unknown) =>
  fetch(`${studio.url}/api/v1/projects/default/secrets`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })

describe("Studio's Edge Functions > Secrets", () => {
  it('adds, lists as digests (never the value), and deletes; the file stays private and survives', async () => {
    expect((await call('POST', [{ name: 'MY_SMS_KEY', value: 'sekret' }])).status).toBe(201)
    const list = (await (await call('GET')).json()) as { name: string; value: string }[]
    const mine = list.find((s) => s.name === 'MY_SMS_KEY')!
    expect(mine.value).toBe(new Bun.CryptoHasher('sha256').update('sekret').digest('hex'))
    expect(JSON.stringify(list)).not.toContain('sekret')
    expect(loadStoredSecrets(dir)).toEqual({ MY_SMS_KEY: 'sekret' })
    expect(statSync(join(dir, '.bunbase', 'function-secrets.json')).mode & 0o777).toBe(0o600)
    expect(reloads).toBe(1)
    expect((await call('DELETE', ['MY_SMS_KEY'])).status).toBe(200)
    expect(loadStoredSecrets(dir)).toEqual({})
    expect(((await (await call('GET')).json()) as { name: string }[]).map((s) => s.name)).toEqual(['FROM_DOTENV'])
  })

  it('refuses names Supabase refuses, and ones that steer the runtime', async () => {
    for (const name of ['SUPABASE_URL', '1BAD', 'has space']) {
      const res = await call('POST', [{ name, value: 'x' }])
      expect(res.status, name).toBe(400)
    }
    expect((await call('DELETE', ['SUPABASE_ANON_KEY'])).status).toBe(400) // deleting is no way round it
    expect((await call('DELETE', ['PGHOST'])).status).toBe(400)
    expect((await call('POST', [{ name: 'OK', value: 5 }])).status).toBe(400)
    expect((await call('POST', [])).status).toBe(400)
    expect(loadStoredSecrets(dir)).toEqual({})
  })
})

describe("Studio's Vault page (it only runs SQL)", () => {
  it('creates, reads, updates and deletes a secret through the SQL Studio sends', async () => {
    const q = async (query: string) => (await fetch(`${studio.url}/api/platform/pg-meta/default/query`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }) })).json() as Promise<any>
    const made = await q(`select vault.create_secret('top-secret', 'my_key', 'what it is') as id`)
    const id = made[0].id
    expect((await q(`select name, description, decrypted_secret from vault.decrypted_secrets where id = '${id}'`))[0]).toMatchObject({ name: 'my_key', description: 'what it is', decrypted_secret: 'top-secret' })
    expect((await q(`select secret from vault.secrets where id = '${id}'`))[0].secret).not.toBe('top-secret') // what is stored is encrypted
    await q(`select vault.update_secret('${id}', 'new-value')`)
    expect((await q(`select decrypted_secret from vault.decrypted_secrets where id = '${id}'`))[0].decrypted_secret).toBe('new-value')
    await q(`delete from vault.secrets where id = '${id}'`)
    expect(await q(`select 1 from vault.secrets where id = '${id}'`)).toEqual([])
  })
})

describe('secrets set and unset from the CLI (admin API) are kept like those of Studio', () => {
  it('reach the store, so a later reload does not bring back what was unset', async () => {
    const kept: { set?: Record<string, string>; remove?: string[] }[] = []
    const b = await createBackend({ engine: await testEngine(), log: () => {}, functionEnv: { OLD: 'x' }, persistFunctionSecrets: (c) => void kept.push(c) })
    try {
      const call = (method: string, path: string, body?: unknown) =>
        b.fetch(new Request(`http://localhost:54321/admin/v1/edge-functions/secrets${path}`, { method, headers: { authorization: `Bearer ${b.serviceRoleKey}`, apikey: b.serviceRoleKey, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }))
      expect((await call('PUT', '', { secrets: { NEW_ONE: 'v' } })).status).toBe(200)
      expect((await call('DELETE', '?name=OLD')).status).toBe(200)
      expect(kept).toEqual([{ set: { NEW_ONE: 'v' } }, { remove: ['OLD'] }])
    } finally {
      await b.close()
    }
  })
})

describe('a deleted secret stays deleted', () => {
  it('even when .env or config.toml still has it, until it is set again; the first form of the file still reads', () => {
    const d = mkdtempSync(join(tmpdir(), 'ss-'))
    try {
      const files = { FROM_ENV: 'e', KEEP: 'k' }
      expect(withStored(d, files)).toEqual(files)
      saveStoredSecrets(d, { remove: ['FROM_ENV'] })
      expect(withStored(d, files)).toEqual({ KEEP: 'k' })
      saveStoredSecrets(d, { set: { OTHER: 'o' } })
      expect(withStored(d, files)).toEqual({ KEEP: 'k', OTHER: 'o' })
      saveStoredSecrets(d, { set: { FROM_ENV: 'again' } })
      expect(withStored(d, files)).toEqual({ FROM_ENV: 'again', KEEP: 'k', OTHER: 'o' })
      Bun.write(join(d, '.bunbase', 'function-secrets.json'), JSON.stringify({ OLD_FORM: 'x' }))
      expect(loadStoredSecrets(d)).toEqual({ OLD_FORM: 'x' })
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })
})

describe('the folder of the saved secrets', () => {
  it('is kept out of git before the file is written', () => {
    const d = mkdtempSync(join(tmpdir(), 'ss-'))
    try {
      saveStoredSecrets(d, { set: { A: 'b' } })
      expect(Bun.file(join(d, '.bunbase', '.gitignore')).size).toBeGreaterThan(0)
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })
})
