/**
 * Studio's assistant, with the model and the key of the project's owner. Supabase's own is wired to its cloud; here
 * any OpenAI-compatible service works (OpenAI, OpenRouter, Groq, Ollama, a gateway of yours) or Anthropic's, chosen by environment:
 *
 *   OPENAI_API_KEY=sk-…                                  (as Studio's own message asks for)
 *   BUNBASE_AI_BASE_URL=http://127.0.0.1:11434/v1        any OpenAI-compatible address (Ollama: no key needed)
 *   ANTHROPIC_API_KEY=…                                  or BUNBASE_AI_PROVIDER=anthropic
 *   BUNBASE_AI_MODEL=…                                   otherwise a sensible default
 *
 * The answer goes to Studio in the stream format its chat reads. It sends the names of your tables and columns with the
 * question, never rows, and nothing leaves the server when no key is set.
 */
export interface AiConfig {
  provider: 'openai' | 'anthropic'
  apiKey?: string
  baseUrl: string
  model: string
}

export function aiFromEnv(env: NodeJS.ProcessEnv = process.env): AiConfig | undefined {
  const chosen = env.BUNBASE_AI_PROVIDER?.toLowerCase()
  const openaiKey = env.BUNBASE_AI_API_KEY || env.OPENAI_API_KEY
  const baseUrl = env.BUNBASE_AI_BASE_URL || env.OPENAI_BASE_URL
  if (chosen === 'anthropic' || (!chosen && env.ANTHROPIC_API_KEY && !openaiKey && !baseUrl)) {
    if (!env.ANTHROPIC_API_KEY) return undefined
    return { provider: 'anthropic', apiKey: env.ANTHROPIC_API_KEY, baseUrl: (env.BUNBASE_AI_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, ''), model: env.BUNBASE_AI_MODEL || 'claude-sonnet-5-6' }
  }
  // a service of your own (Ollama and the like) needs no key; OpenAI itself does
  if (!openaiKey && !baseUrl) return undefined
  return { provider: 'openai', apiKey: openaiKey, baseUrl: (baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, ''), model: env.BUNBASE_AI_MODEL || 'gpt-4.1-mini' }
}

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system'
  content: string
}

/** The text of Studio's messages (their `parts`); tool calls and files have no place in this assistant. */
export function chatMessages(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return []
  const out: ChatMessage[] = []
  for (const m of raw as { role?: string; parts?: { type?: string; text?: string }[]; content?: string }[]) {
    if (m?.role !== 'user' && m?.role !== 'assistant' && m?.role !== 'system') continue
    const text = typeof m.content === 'string' ? m.content : (m.parts ?? []).filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('')
    if (text.trim()) out.push({ role: m.role, content: text })
  }
  return out
}

function request(cfg: AiConfig, system: string, messages: ChatMessage[], stream: boolean, signal?: AbortSignal): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (cfg.provider === 'anthropic') {
    headers['x-api-key'] = cfg.apiKey ?? ''
    headers['anthropic-version'] = '2023-06-01'
    return fetch(`${cfg.baseUrl}/v1/messages`, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({ model: cfg.model, max_tokens: 4096, system, stream, messages: messages.filter((m) => m.role !== 'system') }),
    })
  }
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`
  return fetch(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({ model: cfg.model, stream, messages: [{ role: 'system', content: system }, ...messages] }),
  })
}

async function refused(res: Response): Promise<Error> {
  const text = await res.text().catch(() => '')
  let detail = text.slice(0, 300)
  try {
    const j = JSON.parse(text)
    detail = j?.error?.message ?? j?.message ?? detail
  } catch {
    // not JSON: the text will do
  }
  return new Error(`the AI service answered ${res.status}${detail ? `: ${detail}` : ''}`)
}

/** One answer, all at once. */
export async function complete(cfg: AiConfig, system: string, messages: ChatMessage[]): Promise<string> {
  const res = await request(cfg, system, messages, false, AbortSignal.timeout(60_000))
  if (!res.ok) throw await refused(res)
  const j = (await res.json()) as any
  return cfg.provider === 'anthropic' ? (j.content ?? []).map((c: { text?: string }) => c.text ?? '').join('') : (j.choices?.[0]?.message?.content ?? '')
}

/** The pieces of an answer, as the service sends them. */
export async function* deltas(cfg: AiConfig, system: string, messages: ChatMessage[], signal?: AbortSignal): AsyncGenerator<string> {
  const res = await request(cfg, system, messages, true, signal)
  if (!res.ok || !res.body) throw await refused(res)
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += value
    let at: number
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at).trim()
      buffer = buffer.slice(at + 1)
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (!data || data === '[DONE]') continue
      try {
        const j = JSON.parse(data)
        const piece = cfg.provider === 'anthropic' ? (j.type === 'content_block_delta' ? j.delta?.text : undefined) : j.choices?.[0]?.delta?.content
        if (typeof piece === 'string' && piece) yield piece
        if (j.type === 'error') throw new Error(j.error?.message ?? 'the AI service failed')
      } catch (e) {
        if (e instanceof SyntaxError) continue
        throw e
      }
    }
  }
}

/** Studio's chat reads this stream (the AI SDK's UI message stream, server-sent events). */
export function uiStream(source: AsyncGenerator<string>): Response {
  const enc = new TextEncoder()
  const id = crypto.randomUUID()
  const send = (c: unknown) => enc.encode(`data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`)
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(send({ type: 'start' }))
      controller.enqueue(send({ type: 'start-step' }))
      controller.enqueue(send({ type: 'text-start', id }))
      try {
        for await (const piece of source) controller.enqueue(send({ type: 'text-delta', id, delta: piece }))
        controller.enqueue(send({ type: 'text-end', id }))
        controller.enqueue(send({ type: 'finish-step' }))
        controller.enqueue(send({ type: 'finish' }))
      } catch (e) {
        controller.enqueue(send({ type: 'error', errorText: e instanceof Error ? e.message : String(e) }))
      }
      controller.enqueue(send('[DONE]'))
      controller.close()
    },
    cancel() {
      void source.return(undefined)
    },
  })
  return new Response(body, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-vercel-ai-ui-message-stream': 'v1', 'content-encoding': 'none' } })
}

export const SYSTEM = (schema: string) => `You are the assistant in the Studio of a Bunbase project: a PostgreSQL database with a Supabase-compatible API (auth, storage, realtime, edge functions on Bun).
Be brief and exact. Write SQL for PostgreSQL in \`\`\`sql blocks, with row level security policies and grants where tables are exposed to the API.
The names in the project's database (no rows):
${schema || '(no tables yet)'}`

/** `schema.table(column, …)` lines for the tables of the project, capped. */
export async function schemaSummary(query: (sql: string) => Promise<{ rows: { t: string; cols: string }[] }>): Promise<string> {
  const { rows } = await query(`select c.table_schema || '.' || c.table_name as t, string_agg(c.column_name, ', ' order by c.ordinal_position) as cols
    from information_schema.columns c
    where c.table_schema not in ('pg_catalog', 'information_schema', 'auth', 'storage', 'realtime', 'vault', 'cron', 'net', 'pgmq', 'bunbase', 'supabase_migrations', 'extensions', 'graphql', 'graphql_public', 'pgsodium', 'storage_vectors')
    group by 1 order by 1 limit 120`)
  return rows.map((r) => `${r.t}(${r.cols})`).join('\n').slice(0, 12_000)
}
