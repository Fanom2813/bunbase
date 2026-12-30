import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { serve, type RunningServer } from '../src/node/server.js'
import { createBackend, type BunbaseBackend } from '../src/index.js'

/**
 * Phase 2 realtime: broadcast-from-database (realtime.send) and private-channel
 * authorization via RLS on realtime.messages. The policies below grant
 * authenticated users read+write on topic "room"; anon gets nothing.
 */
const MIGRATION = `
create policy rt_read on realtime.messages for select to authenticated
  using (realtime.topic() = 'room');
create policy rt_write on realtime.messages for insert to authenticated
  with check (realtime.topic() = 'room');
`

let backend: BunbaseBackend
let server: RunningServer
const opened: RealtimeChannel[] = []
const clients: SupabaseClient[] = []

function mkClient(): SupabaseClient {
  const c = createClient(server.url, backend.anonKey, { auth: { persistSession: false, autoRefreshToken: false } })
  clients.push(c)
  return c
}

/** Subscribe and resolve with the terminal channel status. */
function waitStatus(ch: RealtimeChannel): Promise<string> {
  opened.push(ch)
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve('TIMED_OUT'), 6000)
    ch.subscribe((s) => {
      if (['SUBSCRIBED', 'CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'].includes(s)) {
        clearTimeout(t)
        resolve(s)
      }
    })
  })
}

function waitFor<T>(setup: (resolve: (v: T) => void) => void, ms = 5000): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('event timeout')), ms)
    setup((v) => {
      clearTimeout(t)
      resolve(v)
    })
  })
}

beforeAll(async () => {
  backend = await createBackend({ migrations: [{ name: '20240101000000_rt2', sql: MIGRATION }] })
  server = await serve(backend, { port: 0 })
})

afterAll(async () => {
  for (const ch of opened) await ch.unsubscribe().catch(() => {})
  for (const c of clients) c.realtime.disconnect()
  await server.close()
  await backend.close()
})

describe('realtime phase 2', () => {
  it('delivers a broadcast sent from the database (realtime.send)', async () => {
    const c = mkClient()
    const ch = c.channel('news')
    const got = waitFor<any>((resolve) => ch.on('broadcast', { event: 'ping' }, (m) => resolve(m)))
    expect(await waitStatus(ch)).toBe('SUBSCRIBED')

    await backend.db.query(`select realtime.send('{"hi":"from-db"}'::jsonb, 'ping', 'news', false)`)
    const msg = await got
    expect(msg.event).toBe('ping')
    expect(msg.payload.hi).toBe('from-db')
  })

  it('authorizes an authenticated user on a private channel', async () => {
    const c = mkClient()
    const { error } = await c.auth.signUp({ email: `rt-${Date.now()}@example.com`, password: 'password123' })
    expect(error).toBeNull()
    const ch = c.channel('room', { config: { private: true } })
    expect(await waitStatus(ch)).toBe('SUBSCRIBED')
  })

  it('delivers a db broadcast to the authorized private subscriber', async () => {
    const c = mkClient()
    await c.auth.signUp({ email: `rt2-${Date.now()}@example.com`, password: 'password123' })
    const ch = c.channel('room', { config: { private: true } })
    const got = waitFor<any>((resolve) => ch.on('broadcast', { event: 'evt' }, (m) => resolve(m)))
    expect(await waitStatus(ch)).toBe('SUBSCRIBED')

    await backend.db.query(`select realtime.send('{"secret":42}'::jsonb, 'evt', 'room', true)`)
    const msg = await got
    expect(msg.payload.secret).toBe(42)
  })

  it('rejects an unauthorized (anon) user on a private channel', async () => {
    const c = mkClient() // no sign-in → anon token
    const ch = c.channel('room', { config: { private: true } })
    expect(await waitStatus(ch)).toBe('CHANNEL_ERROR')
  })

  it('keeps a private channel apart from a public one with the same name', async () => {
    const email = `priv-${crypto.randomUUID()}@example.com`
    const member = mkClient()
    await member.auth.signUp({ email, password: 'password123' })
    await member.realtime.setAuth((await member.auth.getSession()).data.session!.access_token)
    const inside = member.channel('room', { config: { private: true, broadcast: { self: true }, presence: { key: 'member' } } })
    const outside = mkClient().channel('room') // public: anyone may join
    const heard = { inside: [] as string[], outside: [] as string[] }
    let outsidePresence: string[] = []
    inside.on('broadcast', { event: '*' }, (m) => heard.inside.push(m.event))
    outside.on('broadcast', { event: '*' }, (m) => heard.outside.push(m.event))
    outside.on('presence', { event: 'sync' }, () => (outsidePresence = Object.keys(outside.presenceState())))
    expect(await waitStatus(inside)).toBe('SUBSCRIBED')
    expect(await waitStatus(outside)).toBe('SUBSCRIBED')

    await inside.track({ here: true })
    await inside.send({ type: 'broadcast', event: 'secret', payload: {} })
    await outside.send({ type: 'broadcast', event: 'forged', payload: {} })
    await backend.db.query(`select realtime.send('{}'::jsonb, 'db-secret', 'room')`) // private unless told otherwise
    await backend.db.query(`select realtime.send('{}'::jsonb, 'db-public', 'room', false)`)
    await new Promise((r) => setTimeout(r, 400))

    expect(heard.inside.sort()).toEqual(['db-secret', 'secret'])
    expect(heard.outside).toEqual(['db-public'])
    expect(outsidePresence).not.toContain('member')
  })

  it('broadcasts across serializer versions in order, and stops after leaving', async () => {
    const join = async (vsn: string, self = false) => {
      const got: any[] = []
      const ws = new WebSocket(`${server.url.replace('http', 'ws')}/realtime/v1/websocket?apikey=${backend.anonKey}&vsn=${vsn}`)
      const send = (event: string, payload: unknown, ref = '1') =>
        ws.send(JSON.stringify(vsn === '2.0.0' ? ['1', ref, 'realtime:mix', event, payload] : { topic: 'realtime:mix', event, payload, ref }))
      await new Promise<void>((r) => (ws.onopen = () => r()))
      const joined = new Promise<void>((r) => {
        ws.onmessage = (e) => {
          const m = JSON.parse(String(e.data))
          const [event, payload] = Array.isArray(m) ? [m[3], m[4]] : [m.event, m.payload]
          if (event === 'phx_reply') r()
          if (event === 'broadcast') got.push(payload.payload.n)
        }
      })
      send('phx_join', { config: { broadcast: { self } } })
      await joined
      return { ws, got, send }
    }
    const [v1, v2, echo] = [await join('1.0.0'), await join('2.0.0'), await join('2.0.0', true)]
    const numbers = Array.from({ length: 200 }, (_, n) => n)
    for (const n of numbers) echo.send('broadcast', { type: 'broadcast', event: 'x', payload: { n } })
    v1.send('broadcast', { type: 'broadcast', event: 'x', payload: { n: 'from v1' } })
    await new Promise((r) => setTimeout(r, 300))
    expect(v1.got).toEqual(numbers) // not its own
    for (const c of [v2, echo]) {
      expect(c.got.filter((n) => n !== 'from v1')).toEqual(numbers)
      expect(c.got.filter((n) => n === 'from v1')).toHaveLength(1)
    }

    v2.send('phx_leave', {}, '2')
    await new Promise((r) => setTimeout(r, 50))
    v1.send('broadcast', { type: 'broadcast', event: 'x', payload: { n: 'late' } })
    await new Promise((r) => setTimeout(r, 100))
    expect(v2.got).not.toContain('late')
    expect(echo.got).toContain('late')
    for (const c of [v1, v2, echo]) c.ws.close()
  })
})
