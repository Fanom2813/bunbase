import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { signJwt } from '../src/jwt.js'
import { serve, type RunningServer } from '../src/node/server.js'
import { testEngine } from './helpers.js'

/** What Supabase Realtime (Elixir) tells a client, asked with a raw Phoenix v1 socket so every string shows. */
const SECRET = 'realtime-parity-secret-with-at-least-32-characters'
let backend: BunbaseBackend
let server: RunningServer

beforeAll(async () => {
  backend = await createBackend({ engine: await testEngine(), jwtSecret: SECRET, migrations: [{ name: '20240101000000_par', sql: `create table pt (id int primary key, v text);
      create policy hear on realtime.messages for select to anon, authenticated using (realtime.topic() = 'pub');` }] })
  server = await serve(backend, { port: 0 })
}, 60_000)
afterAll(async () => {
  await server.close()
  await backend.close()
})

const jwt = (claims: Record<string, unknown> = {}) => signJwt({ role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 600, ...claims }, SECRET)
const wsUrl = (apikey?: string) => `${server.url.replace('http', 'ws')}/realtime/v1/websocket?vsn=1.0.0${apikey ? `&apikey=${apikey}` : ''}`

interface Raw {
  ws: WebSocket
  got: any[]
  send(topic: string, event: string, payload?: unknown, ref?: string): void
  next(match: (m: any) => boolean, ms?: number): Promise<any>
  /** every message that arrives within ms */
  quiet(ms?: number): Promise<any[]>
}
const open = async (apikey: string = backend.anonKey): Promise<Raw> => {
  const ws = new WebSocket(wsUrl(apikey))
  const got: any[] = []
  const waiting: [(m: any) => boolean, (m: any) => void][] = []
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data))
    got.push(m)
    for (const w of [...waiting]) if (w[0](m)) (waiting.splice(waiting.indexOf(w), 1), w[1](m))
  }
  await new Promise((r, f) => ((ws.onopen = r), (ws.onerror = f)))
  let n = 0
  return {
    ws,
    got,
    send: (topic, event, payload = {}, ref = String(++n)) => ws.send(JSON.stringify({ topic, event, payload, ref, join_ref: ref })),
    next: (match, ms = 3000) => {
      const seen = got.find(match)
      if (seen) return Promise.resolve(seen)
      return new Promise((r, f) => {
        waiting.push([match, r])
        setTimeout(() => f(new Error(`no message; got ${JSON.stringify(got)}`)), ms)
      })
    },
    quiet: async (ms = 150) => {
      const from = got.length
      await Bun.sleep(ms)
      return got.slice(from)
    },
  }
}
const joined = async (topic: string, config: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, apikey?: string) => {
  const raw = await open(apikey)
  raw.send(topic, 'phx_join', { config, ...extra }, 'j')
  const reply = await raw.next((m) => m.event === 'phx_reply' && m.ref === 'j')
  return { raw, reply }
}
const reasonOf = async (topic: string, config: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
  const { raw, reply } = await joined(topic, config, extra)
  raw.ws.close()
  return reply.payload
}

describe('socket connect', () => {
  const status = async (query: string) => {
    const r = await fetch(`${server.url}/realtime/v1/websocket?vsn=1.0.0${query}`, { headers: { upgrade: 'websocket', connection: 'upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } })
    return [r.status, r.status === 101 ? null : await r.json()]
  }
  it('refuses a missing, malformed, forged or expired key as Realtime does', async () => {
    expect(await status('')).toEqual([401, { error: 'API key is missing' }])
    expect(await status('&apikey=potato')).toEqual([401, { error: 'The token provided is not a valid JWT' }])
    expect(await status(`&apikey=${(await jwt()).slice(0, -4)}AAAA`)).toEqual([401, { error: 'Failed to validate JWT signature' }])
    expect(await status(`&apikey=${await jwt({ exp: Math.floor(Date.now() / 1000) - 60 })}`)).toEqual([401, { error: 'Token has expired' }])
    expect(await status(`&apikey=${await signJwt({ sub: 'x' }, SECRET)}`)).toEqual([401, { error: 'Fields `role` and `exp` are required in JWT' }])
  })
})

describe('join', () => {
  it('replies with "Code: message" for every refusal', async () => {
    expect(await reasonOf('realtime:')).toEqual({ status: 'error', response: { reason: 'TopicNameRequired: You must provide a topic name' } })
    expect((await reasonOf('room:1')).response).toEqual({ reason: 'unmatched topic' })
    expect((await reasonOf('realtime:a', {}, { access_token: await jwt({ exp: Math.floor(Date.now() / 1000) - 60 }) })).response.reason).toMatch(/^InvalidJWTToken: Token has expired \d+ seconds ago$/)
    expect((await reasonOf('realtime:a', {}, { access_token: 'potato' })).response.reason).toBe('MalformedJWT: The token provided is not a valid JWT')
    const forged = `${(await jwt()).slice(0, -4)}AAAA`
    expect((await reasonOf('realtime:a', {}, { access_token: forged })).response.reason).toBe('JwtSignatureError: Failed to validate JWT signature')
    expect((await reasonOf('realtime:a', {}, { access_token: await signJwt({ role: 'authenticated' }, SECRET) })).response.reason).toBe(
      'InvalidJWTToken: Fields `role` and `exp` are required in JWT'
    )
    expect((await reasonOf('realtime:a', { presence: { key: 'k'.repeat(1025) } })).response.reason).toBe('PresenceKeyTooLarge: Presence key is 1025 bytes, the maximum is 1024 bytes')
  })

  it('reads booleans as strings, and ignores what it cannot read', async () => {
    const a = await joined('realtime:flex', { private: 'false', broadcast: { self: 'TRUE', ack: 'true' } })
    expect(a.reply.payload.status).toBe('ok')
    a.raw.send('realtime:flex', 'broadcast', { type: 'broadcast', event: 'e', payload: { n: 1 } }, 'b')
    expect((await a.raw.next((m) => m.event === 'phx_reply' && m.ref === 'b')).payload).toEqual({ status: 'ok', response: {} })
    expect((await a.raw.next((m) => m.event === 'broadcast')).payload.payload).toEqual({ n: 1 })
    const b = await joined('realtime:flex2', { private: 'banana', broadcast: { self: 'nope' } })
    expect(b.reply.payload.status).toBe('ok')
    b.raw.send('realtime:flex2', 'broadcast', { type: 'broadcast', event: 'e', payload: {} }, 'b')
    expect(await b.raw.quiet()).toEqual([])
    a.raw.ws.close()
    b.raw.ws.close()
  })

  it('prefers user_token, and takes the connect key when asked with an sb_ key', async () => {
    expect((await reasonOf('realtime:a', {}, { access_token: await jwt({ exp: 1 }), user_token: await jwt() })).status).toBe('ok')
    expect((await reasonOf('realtime:a', {}, { access_token: 'sb_publishable_xyz' })).status).toBe('ok')
  })

  it('clamps a replay limit, defaults since, and names the errors', async () => {
    expect((await reasonOf('realtime:pub', { broadcast: { replay: {} } })).response.reason).toBe('UnableToReplayMessages: Replay is not allowed for public channels')
    expect((await reasonOf('realtime:pub', { private: true, broadcast: { replay: { since: 'x', limit: 3 } } })).response.reason).toBe(
      'UnableToReplayMessages: Replay params are not valid'
    )
    // a limit past the most is cut to it, not refused
    const ok = await reasonOf('realtime:pub', { private: true, broadcast: { replay: { limit: 5000 } } })
    expect(ok.status).toBe('ok')
  })

  it('does not wait for postgres_changes unless asked, then rejects a bad subscription', async () => {
    const bad = { postgres_changes: [{ event: 'INSERT', schema: 'public', table: 'missing' }] }
    const soft = await joined('realtime:pg', bad)
    expect(soft.reply.payload.status).toBe('ok')
    expect((await soft.raw.next((m) => m.event === 'system')).payload.status).toBe('error')
    soft.raw.ws.close()
    const hard = await reasonOf('realtime:pg', { ...bad, postgres_changes_options: { wait: 'true', timeout: 100 } })
    expect(hard.status).toBe('error')
    expect(hard.response.reason).toMatch(/^RealtimeDisabledForConfiguration: Unable to subscribe to changes with given parameters/)
  })
})

describe('messages on a channel', () => {
  it('answers a message to a channel that was not joined', async () => {
    const raw = await open()
    raw.send('realtime:nope', 'broadcast', { type: 'broadcast', event: 'e', payload: {} }, 'x')
    expect((await raw.next((m) => m.ref === 'x')).payload).toEqual({ status: 'error', response: { reason: 'unmatched topic' } })
    raw.send('realtime:nope', 'phx_leave', {}, 'y')
    expect((await raw.next((m) => m.ref === 'y')).payload).toEqual({ status: 'ok', response: {} })
    raw.ws.close()
  })

  it('ends a channel whose refreshed token is bad, with the message and no code', async () => {
    const { raw } = await joined('realtime:tok')
    raw.send('realtime:tok', 'access_token', { access_token: 'potato' })
    expect((await raw.next((m) => m.event === 'system')).payload).toEqual({ status: 'error', extension: 'system', message: 'The token provided is not a valid JWT', channel: 'tok' })
    await raw.next((m) => m.event === 'phx_close')
    const two = await joined('realtime:tok2')
    two.raw.send('realtime:tok2', 'access_token', { access_token: await jwt({ exp: Math.floor(Date.now() / 1000) - 5 }) })
    expect((await two.raw.next((m) => m.event === 'system')).payload.message).toMatch(/^Token has expired \d+ seconds ago$/)
    // the same token, a null one and an sb_ key change nothing
    const three = await joined('realtime:tok3')
    three.raw.send('realtime:tok3', 'access_token', { access_token: null })
    three.raw.send('realtime:tok3', 'access_token', { access_token: 'sb_publishable_x' })
    expect(await three.raw.quiet()).toEqual([])
    for (const r of [raw, two.raw, three.raw]) r.ws.close()
  })
})

describe('presence', () => {
  const track = async (topic = `realtime:p-${crypto.randomUUID()}`) => {
    const { raw } = await joined(topic, { presence: { key: 'me', enabled: true } })
    await raw.next((m) => m.event === 'presence_state')
    return { raw, topic }
  }
  it('answers what Realtime answers', async () => {
    const { raw, topic } = await track()
    raw.send(topic, 'presence', { type: 'presence', event: 'track', payload: 'not a map' }, 'a')
    expect((await raw.next((m) => m.ref === 'a')).payload).toEqual({ status: 'error', response: { reason: 'Presence track payload must be a map' } })
    raw.send(topic, 'presence', { type: 'presence', event: 'dance', payload: {} }, 'b')
    expect((await raw.next((m) => m.ref === 'b')).payload).toEqual({ status: 'error', response: {} })
    raw.send(topic, 'presence', { type: 'presence', payload: {} }, 'c')
    expect((await raw.next((m) => m.ref === 'c')).payload).toEqual({ status: 'ok', response: {} })
    raw.ws.close()
  })

  it('does nothing for the same payload twice, and links an update to what it replaces', async () => {
    const { raw, topic } = await track()
    raw.send(topic, 'presence', { type: 'presence', event: 'track', payload: { a: 1 } }, 't1')
    const first = await raw.next((m) => m.event === 'presence_diff')
    raw.send(topic, 'presence', { type: 'presence', event: 'track', payload: { a: 1 } }, 't2')
    expect((await raw.next((m) => m.ref === 't2')).payload.status).toBe('ok')
    expect(raw.got.filter((m) => m.event === 'presence_diff').length).toBe(1)
    raw.send(topic, 'presence', { type: 'presence', event: 'track', payload: { a: 2 } }, 't3')
    await raw.next((m) => m.event === 'presence_diff' && m !== first)
    const update = raw.got.filter((m) => m.event === 'presence_diff')[1].payload
    const ref = first.payload.joins.me.metas[0].phx_ref
    expect(update.leaves.me.metas[0].phx_ref).toBe(ref)
    expect(update.joins.me.metas[0]).toMatchObject({ a: 2, phx_ref_prev: ref })
    raw.ws.close()
  })

  it('sends no state at join unless asked, and sends it once a track enables presence', async () => {
    const topic = `realtime:q-${crypto.randomUUID()}`
    const other = await track(topic)
    other.raw.send(topic, 'presence', { type: 'presence', event: 'track', payload: { who: 'other' } })
    const { raw } = await joined(topic, { presence: { key: 'late' } })
    expect(raw.got.some((m) => m.event === 'presence_state')).toBe(false)
    raw.send(topic, 'presence', { type: 'presence', event: 'track', payload: { who: 'late' } }, 'k')
    const state = await raw.next((m) => m.event === 'presence_state')
    expect(Object.keys(state.payload).sort()).toEqual(['late', 'me'])
    other.raw.ws.close()
    raw.ws.close()
  })

  it('closes the channel for a track that is too large', async () => {
    const { raw, topic } = await track()
    raw.send(topic, 'presence', { type: 'presence', event: 'track', payload: { big: 'x'.repeat(3_100_000) } })
    expect((await raw.next((m) => m.event === 'system')).payload.message).toBe('Track message size exceeded')
    await raw.next((m) => m.event === 'phx_close')
    raw.ws.close()
  })
})

describe('http broadcast', () => {
  const post = async (path: string, body: string | Uint8Array, type = 'application/json', key = backend.anonKey) => {
    const r = await fetch(`${server.url}/realtime/v1/api/broadcast${path}`, { method: 'POST', headers: { apikey: key, 'content-type': type }, body })
    const text = await r.text()
    return [r.status, text ? JSON.parse(text) : null] as const
  }
  it('says what is wrong with a batch, message by message', async () => {
    expect(await post('', JSON.stringify({ messages: [{ topic: 't' }, { payload: { a: 1 } }, { topic: 't', payload: { a: 1 }, event: 'e' }] }))).toEqual([
      422,
      { errors: { messages: [{ payload: ["can't be blank"], event: ["can't be blank"] }, { topic: ["can't be blank"], event: ["can't be blank"] }, {}] } },
    ])
    expect(await post('', '{}')).toEqual([422, { errors: { messages: ["can't be blank"] } }])
    expect(await post('', JSON.stringify({ messages: [{ topic: 't', event: 'e', payload: 'text' }] }))).toEqual([422, { errors: { messages: [{ payload: ['is invalid'] }] } }])
    expect(await post('', JSON.stringify({ messages: [{ topic: 't', event: 'e', payload: { a: 'x'.repeat(3_100_000) } }] }))).toEqual([
      422,
      { errors: { messages: [{ payload: ['Payload size exceeds tenant limit'] }] } },
    ])
  })

  it('accepts a batch and drops the private messages it may not write, as Realtime does', async () => {
    const r = await post('', JSON.stringify({ messages: [{ topic: 'secret', event: 'e', payload: { a: 1 }, private: true }] }))
    expect(r[0]).toBe(202)
  })

  it('answers the single endpoint as Realtime does', async () => {
    expect(await post('/t/events/e', 'x', 'text/plain')).toEqual([415, { error: 'Unsupported Media Type. Use application/json or application/octet-stream' }])
    expect(await post('/t/events/e', '', 'application/json')).toEqual([202, null])
    expect(await post('/t/events/e?private=true', '{}')).toEqual([403, { message: 'Unauthorized' }])
    expect(await post('/t/events/e?persist=maybe', '{}')).toEqual([422, { message: 'persist ttl must be a positive integer of seconds from 1 to 259200' }])
    expect(await post('/t/events/e?persist[ttl]=0&private=true', '{}')).toEqual([422, { message: 'persist ttl must be a positive integer of seconds from 1 to 259200' }])
    expect(await post('/t/events/e?persist=true', '{}')).toEqual([422, { errors: { persist: ['can only be used on private channels'] } }])
    expect(await post('/t/events/e', JSON.stringify({ a: 'x'.repeat(3_100_000) }))).toEqual([422, { errors: { payload: ['Payload size exceeds tenant limit'] } }])
    expect(await post('/t/events/e', new Uint8Array(3_100_000), 'application/octet-stream')).toEqual([422, { errors: { payload: ['Payload size exceeds tenant limit'] } }])
  })
})
