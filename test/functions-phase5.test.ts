import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { loadFunctions, loadFunctionEnv } from '../src/node/index.js'

const backends: BunbaseBackend[] = []
afterAll(async () => {
  while (backends.length) await backends.pop()!.close()
})

const invoke = (b: BunbaseBackend, name: string) =>
  b.fetch(
    new Request(`http://localhost:54321/functions/v1/${name}`, {
      method: 'POST',
      headers: { apikey: b.anonKey, authorization: `Bearer ${b.anonKey}`, 'content-type': 'application/json' },
      body: '{}',
    })
  )

describe('edge functions from a folder', () => {
  it('runs a TypeScript function with a relative import', { timeout: 30000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bunbase-fn-'))
    const fnDir = join(dir, 'supabase', 'functions', 'greet')
    await mkdir(fnDir, { recursive: true })
    await writeFile(join(fnDir, 'util.ts'), `export const greeting = (name: string): string => \`hi \${name}\`\n`)
    await writeFile(
      join(fnDir, 'index.ts'),
      `import { greeting } from './util.ts'\nexport default (_req: Request) => new Response(greeting('world'))\n`
    )

    const functions = await loadFunctions(dir)
    expect(functions.has('greet')).toBe(true)

    const backend = await createBackend({ functions })
    backends.push(backend)
    const res = await invoke(backend, 'greet')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('hi world')
  })
})

describe('edge function secrets', () => {
  it('parses supabase/functions/.env', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bunbase-env-'))
    await mkdir(join(dir, 'supabase', 'functions'), { recursive: true })
    await writeFile(
      join(dir, 'supabase', 'functions', '.env'),
      '# a comment\nMY_SECRET=abc123\nQUOTED="hi there"\nEMPTY=\n'
    )
    const env = await loadFunctionEnv(dir)
    expect(env.MY_SECRET).toBe('abc123')
    expect(env.QUOTED).toBe('hi there')
    expect(env.EMPTY).toBe('')
  })

  it('exposes functionEnv to a function given in code as ctx.env', async () => {
    const backend = await createBackend({ functionEnv: { MY_SECRET: 's3cr3t' }, functions: { viactx: (_req, ctx) => new Response(ctx.env.MY_SECRET ?? 'missing') } })
    backends.push(backend)
    expect(await (await invoke(backend, 'viactx')).text()).toBe('s3cr3t')
  })
})
