import { afterEach, describe, expect, it } from 'bun:test'
import { createClient } from '@supabase/supabase-js'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { loadProjectConfig } from '../src/node/load-config.js'
import { serve, type RunningServer } from '../src/node/server.js'
import type { RealtimeLimits } from '../src/realtime/engine.js'
import { testEngine } from './helpers.js'

/** What a project may set for Realtime, answered as Supabase Realtime does. */
let backend: BunbaseBackend
let server: RunningServer
const boot = async (realtime?: RealtimeLimits) => {
  backend = await createBackend({ engine: await testEngine(), log: () => {}, realtime, migrations: [{ name: '20260101000000_p', sql: 'create policy all_in on realtime.messages for all to anon using (true) with check (true);' }] })
  server = await serve(backend, { port: 0 })
}
afterEach(async () => {
  await server.close()
  await backend.close()
})
const url = () => `${server.url.replace('http', 'ws')}/realtime/v1/websocket?vsn=1.0.0&apikey=${backend.anonKey}`
async function open() {
  const ws = new WebSocket(url())
  const got: any[] = []
  ws.onmessage = (e) => got.push(JSON.parse(String(e.data)))
  await new Promise((r, f) => ((ws.onopen = r), (ws.onerror = f)))
  let n = 0
  const until = async (match: (m: any) => boolean) => {
    for (let i = 0; i < 300; i++) {
      const m = got.find(match)
      if (m) return m
      await Bun.sleep(10)
    }
    throw new Error(`no message; got ${JSON.stringify(got)}`)
  }
  const send = (topic: string, event: string, payload: unknown) => {
    const ref = String(++n)
    ws.send(JSON.stringify({ topic, event, payload, ref, join_ref: ref }))
    return until((m) => m.event === 'phx_reply' && m.ref === ref).then((m) => m.payload)
  }
  return { ws, got, until, send, join: (topic: string, config = {}) => send(`realtime:${topic}`, 'phx_join', { config }) }
}

describe('realtime settings', () => {
  it('private_only refuses public channels and broadcasts', async () => {
    await boot({ privateOnly: true })
    const a = await open()
    expect(await a.join('x')).toEqual({ status: 'error', response: { reason: 'PrivateOnly: This project only allows private channels' } })
    expect((await a.join('x', { private: true })).status).toBe('ok')
    const post = (messages: unknown) => fetch(`${server.url}/realtime/v1/api/broadcast`, { method: 'POST', headers: { apikey: backend.serviceRoleKey, 'content-type': 'application/json' }, body: JSON.stringify({ messages }) })
    const [open_, closed] = [{ topic: 'x', event: 'e', payload: {} }, { topic: 'x', event: 'e', payload: { n: 1 }, private: true }]
    const refused = await post([closed, open_])
    expect([refused.status, await refused.json()]).toEqual([403, { message: 'This project only allows private channels' }])
    expect((await post([closed])).status).toBe(202)
    expect((await a.until((m) => m.event === 'broadcast')).payload.payload).toEqual({ n: 1 })
    a.ws.close()
  })

  it('counts the channels of a socket, also those joined at once, and its users', async () => {
    await boot({ maxChannelsPerClient: 2, maxConcurrentUsers: 1 })
    const a = await open()
    const all = await Promise.all(['a', 'b', 'c', 'd'].map((t) => a.join(t, { private: true })))
    expect(all.filter((r) => r.status === 'ok')).toHaveLength(2)
    expect(all.find((r) => r.status === 'error').response.reason).toBe('ChannelRateLimitReached: Too many channels')
    // joining one again is not one more, and leaving makes room
    expect((await a.join('a')).status).toBe('ok')
    await a.send('realtime:a', 'phx_leave', {})
    expect((await a.join('e')).status).toBe('ok')
    const second = await fetch(url().replace('ws:', 'http:'), { headers: { upgrade: 'websocket', connection: 'upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } })
    expect([second.status, await second.json()]).toEqual([429, { error: 'Too many connected users' }])
    a.ws.close()
  })

  it('closes a channel that sends presence too often: five messages in 30 seconds unless set', async () => {
    await boot()
    const a = await open()
    await a.join('p', { presence: { enabled: true, key: 'me' } })
    for (let n = 0; n < 5; n++) expect((await a.send('realtime:p', 'presence', { type: 'presence', event: 'track', payload: { n } })).status).toBe('ok')
    a.ws.send(JSON.stringify({ topic: 'realtime:p', event: 'presence', payload: { type: 'presence', event: 'track', payload: { n: 6 } }, ref: '99', join_ref: '1' }))
    expect((await a.until((m) => m.event === 'system')).payload.message).toBe('Client presence rate limit exceeded')
    await a.until((m) => m.event === 'phx_close')
    a.ws.close()
  })

  it('reads them from config.toml, and supabase-js joins as before without any', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rt-limits-'))
    mkdirSync(join(dir, 'supabase'))
    writeFileSync(join(dir, 'supabase', 'config.toml'), '[realtime]\nprivate_only = true\nmax_channels_per_client = 7\nmax_concurrent_users = 8\nmax_client_presence_events_per_window = 9\nclient_presence_window_ms = 1000\n')
    expect(loadProjectConfig(dir).realtime).toEqual({ privateOnly: true, maxChannelsPerClient: 7, maxConcurrentUsers: 8, maxPresenceEventsPerWindow: 9, presenceWindowMs: 1000 })
    rmSync(dir, { recursive: true })
    await boot()
    const c = createClient(server.url, backend.anonKey)
    expect(await new Promise((r) => c.channel('room').subscribe(r))).toBe('SUBSCRIBED')
    await c.removeAllChannels()
  })
})
