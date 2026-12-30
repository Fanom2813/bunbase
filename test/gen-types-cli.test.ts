import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it } from 'bun:test'

const dir = mkdtempSync(join(tmpdir(), 'gen-types-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

it('prints only the types on stdout, so that `> database.types.ts` is a valid file', async () => {
  mkdirSync(join(dir, 'supabase', 'migrations'), { recursive: true })
  writeFileSync(join(dir, 'supabase', 'migrations', '20240101000000_t.sql'), 'create table public.todos (id bigserial primary key, task text not null);')
  const run = Bun.spawn(['bun', join(import.meta.dir, '..', 'src', 'cli.ts'), 'gen', 'types', '--dir', dir, '--engine', 'wasm'], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, BUNBASE_HOME: dir } })
  const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()])
  expect(await run.exited).toBe(0)
  expect(out.trimStart().startsWith('export type Json')).toBe(true)
  expect(out).toContain('todos')
  expect(out).not.toContain('applied migrations')
  expect(err).toContain('applied migrations')
}, 60_000)
