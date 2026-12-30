import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { aiFromEnv, chatMessages } from '../src/studio/ai.js'
import { StudioPack, writePack } from '../src/studio/pack.js'
import { startStudio, type RunningStudio } from '../src/studio/server.js'
import { testEngine } from './helpers.js'

let backend: BunbaseBackend
let studio: RunningStudio
let dir: string
let fake: ReturnType<typeof Bun.serve>
const seen: { path: string; auth: string | null; body: any }[] = []

beforeAll(async () => {
  // an OpenAI-compatible service of the owner's own
  fake = Bun.serve({
    port: 0,
    async fetch(req) {
      const body: any = await req.json()
      seen.push({ path: new URL(req.url).pathname, auth: req.headers.get('authorization'), body })
      if (!body.stream) return Response.json({ choices: [{ message: { content: '{"title":"Todos","description":"A table of todos"}' } }] })
      const sse = ['Hel', 'lo'].map((t) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`).join('') + 'data: [DONE]\n\n'
      return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  process.env.BUNBASE_AI_BASE_URL = `http://127.0.0.1:${fake.port}/v1`
  process.env.OPENAI_API_KEY = 'sk-test'
  dir = mkdtempSync(join(tmpdir(), 'studio-ai-'))
  backend = await createBackend({ engine: await testEngine(), log: () => {}, migrations: [{ version: '1', name: 'init', sql: 'create table public.todos (id int primary key, title text)' }] })
  const pack = await writePack(new Map([['_shell.html', Buffer.from('x')]]), 5)
  studio = startStudio(backend, { port: 0, apiPort: 1234, dir, pages: () => StudioPack.open(new Blob([pack])) })
})
afterAll(async () => {
  delete process.env.BUNBASE_AI_BASE_URL
  delete process.env.OPENAI_API_KEY
  await studio?.close()
  await backend?.close()
  fake?.stop(true)
  rmSync(dir, { recursive: true, force: true })
})

const post = (path: string, body: unknown) => fetch(studio.url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

describe("Studio's assistant, with the owner's own key", () => {
  it('says there is a key, and streams an answer that carries the table names but no rows', async () => {
    expect(await (await fetch(studio.url + '/api/ai/sql/check-api-key')).json()).toEqual({ hasKey: true })
    const res = await post('/api/ai/sql/generate-v4', { messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'add a due date to todos' }] }], projectRef: 'default', connectionString: '' })
    expect(res.headers.get('x-vercel-ai-ui-message-stream')).toBe('v1')
    const events = (await res.text()).split('\n\n').map((l) => l.replace(/^data: /, '')).filter(Boolean)
    expect(events.at(-1)).toBe('[DONE]')
    const parsed = events.slice(0, -1).map((e) => JSON.parse(e))
    expect(parsed.map((p) => p.type)).toEqual(['start', 'start-step', 'text-start', 'text-delta', 'text-delta', 'text-end', 'finish-step', 'finish'])
    expect(parsed.filter((p) => p.type === 'text-delta').map((p) => p.delta).join('')).toBe('Hello')
    const sent = seen.at(-1)!
    expect(sent.path).toBe('/v1/chat/completions')
    expect(sent.auth).toBe('Bearer sk-test')
    expect(sent.body.messages[0].content).toContain('public.todos(id, title)')
    expect(sent.body.messages.at(-1)).toEqual({ role: 'user', content: 'add a due date to todos' })
  })

  it('names a snippet', async () => {
    const res = await post('/api/ai/sql/title-v2', { sql: 'create table todos (id int)' })
    expect(await res.json()).toEqual({ title: 'Todos', description: 'A table of todos' })
  })

  it('picks the service from the environment, and does nothing without one', () => {
    expect(aiFromEnv({})).toBeUndefined()
    expect(aiFromEnv({ OPENAI_API_KEY: 'k' })).toMatchObject({ provider: 'openai', baseUrl: 'https://api.openai.com/v1' })
    expect(aiFromEnv({ BUNBASE_AI_BASE_URL: 'http://127.0.0.1:11434/v1/', BUNBASE_AI_MODEL: 'llama3' })).toMatchObject({ provider: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3', apiKey: undefined })
    expect(aiFromEnv({ ANTHROPIC_API_KEY: 'a' })).toMatchObject({ provider: 'anthropic', baseUrl: 'https://api.anthropic.com' })
    expect(chatMessages([{ role: 'user', parts: [{ type: 'text', text: 'a' }, { type: 'tool-x' }, { type: 'text', text: 'b' }] }, { role: 'tool' }])).toEqual([{ role: 'user', content: 'ab' }])
  })
})
