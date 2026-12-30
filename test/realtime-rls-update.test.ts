import { createClient, type SupabaseClient, type RealtimeChannel } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { serve, type RunningServer } from '../src/node/server.js'
import { createBackend, type BunbaseBackend } from '../src/index.js'

const MIGRATION = `
create schema food;
grant usage on schema food to anon, authenticated, service_role;
create table food.orders (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null,
  state text default 'new'
);
grant all on food.orders to service_role;
grant select, insert, update on food.orders to authenticated;
alter table food.orders enable row level security;
create policy orders_own on food.orders for select to authenticated
  using (customer_id = (select auth.uid()));
alter publication supabase_realtime add table food.orders;
create policy "own order topic read" on realtime.messages for select to authenticated
  using (realtime.messages.extension = 'broadcast' and exists (
    select 1 from food.orders o where o.id::text = substr(realtime.topic(), 7) and o.customer_id = (select auth.uid())));
create policy "own order topic write" on realtime.messages for insert to authenticated
  with check (realtime.messages.extension = 'broadcast' and exists (
    select 1 from food.orders o where o.id::text = substr(realtime.topic(), 7) and o.customer_id = (select auth.uid())));
`

let backend: BunbaseBackend
let server: RunningServer
const opened: RealtimeChannel[] = []
const clients: SupabaseClient[] = []
const mk = (key: string): SupabaseClient => {
  const c = createClient(server.url, key, { auth: { persistSession: false, autoRefreshToken: false } })
  clients.push(c)
  return c
}
const signed = (id: string): string => {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const head = b64({ alg: 'HS256', typ: 'JWT' })
  const body = b64({ sub: id, role: 'authenticated', aud: 'authenticated', email: `${id}@t.test`, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 })
  const sig = new Bun.CryptoHasher('sha256', 'super-secret-jwt-token-with-at-least-32-characters-long').update(`${head}.${body}`).digest('base64url')
  return `${head}.${body}.${sig}`
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeAll(async () => {
  backend = await createBackend({ dbSchemas: ['public', 'food'], migrations: [{ name: '20240101000000_food', sql: MIGRATION }] })
  server = await serve(backend, { port: 0 })
})
afterAll(async () => {
  for (const ch of opened) await ch.unsubscribe().catch(() => {})
  for (const c of clients) c.realtime.disconnect()
  await server.close()
  await backend.close()
})

describe('realtime RLS on updates in a custom schema', () => {
  it("another customer does not hear an order's UPDATE; the owner does", async () => {
    const a = mk(backend.anonKey)
    const b = mk(backend.anonKey)
    const ua = (await a.auth.signUp({ email: `a-${Date.now()}@x.com`, password: 'password123' })).data
    const ub = (await b.auth.signUp({ email: `b-${Date.now()}@x.com`, password: 'password123' })).data
    const ra = mk(backend.anonKey)
    const rb = mk(backend.anonKey)
    ra.realtime.setAuth(signed(ua.user!.id))
    rb.realtime.setAuth(signed(ub.user!.id))
    const got: Record<string, any[]> = { a: [], b: [] }
    const sub = (c: SupabaseClient, who: string) =>
      new Promise<void>((res, rej) => {
        const ch = c.channel(`o-${who}`).on('postgres_changes', { event: '*', schema: 'food', table: 'orders' }, (p) => got[who].push(p))
        opened.push(ch)
        ch.subscribe((s) => (s === 'SUBSCRIBED' ? res() : s === 'CHANNEL_ERROR' || s === 'TIMED_OUT' ? rej(new Error(s)) : undefined))
      })
    await Promise.all([sub(ra, 'a'), sub(rb, 'b')])
    await wait(500)
    const admin = mk(backend.serviceRoleKey).schema('food')
    const ins = await admin.from('orders').insert({ customer_id: ua.user!.id }).select().single()
    const o = ins.data!
    await admin.from('orders').update({ state: 'preparing' }).eq('id', o.id)
    await wait(1500)
    expect(got.a.map((p) => p.eventType)).toEqual(['INSERT', 'UPDATE'])
    expect(got.b).toEqual([])
  })

  it('a private broadcast channel lets the policy decide who joins and hears', async () => {
    const mkUser = async (n: string) => {
      const c = mk(backend.anonKey)
      const d = (await c.auth.signUp({ email: `${n}-${Date.now()}@x.com`, password: 'password123' })).data
      const r = mk(backend.anonKey)
      r.realtime.setAuth(signed(d.user!.id))
      return { id: d.user!.id, r }
    }
    const a = await mkUser('pa')
    const b = await mkUser('pb')
    const admin = mk(backend.serviceRoleKey).schema('food')
    const o = (await admin.from('orders').insert({ customer_id: a.id }).select().single()).data!
    const heard: Record<string, any[]> = { a: [], b: [] }
    const join = (u: typeof a, who: string) =>
      new Promise<string>((res) => {
        const ch = u.r.channel(`order:${o.id}`, { config: { private: true, broadcast: { self: true } } }).on('broadcast', { event: 'pos' }, (m) => heard[who].push(m.payload))
        opened.push(ch)
        ch.subscribe((s, err) => {
          if (s === 'SUBSCRIBED' || s === 'CHANNEL_ERROR' || s === 'TIMED_OUT') { res(s) }
        })
      })
    const [sa, sb] = await Promise.all([join(a, 'a'), join(b, 'b')])
    expect(sa).toBe('SUBSCRIBED')
    expect(sb).toBe('CHANNEL_ERROR')
    await opened[opened.length - 2].send({ type: 'broadcast', event: 'pos', payload: { lat: 1 } })
    await wait(1000)
    expect(heard.a).toEqual([{ lat: 1 }])
    expect(heard.b).toEqual([])
  })

  it('a table joined with the anon key is heard once the real token is sent, and a missing table is refused', async () => {
    const c = mk(backend.anonKey)
    const u = (await c.auth.signUp({ email: `late-${Date.now()}@x.com`, password: 'password123' })).data
    const ws = new WebSocket(`${server.url.replace('http', 'ws')}/realtime/v1/websocket?apikey=${backend.anonKey}&vsn=1.0.0`)
    const frames: any[] = []
    ws.onmessage = (m) => frames.push(JSON.parse(String(m.data)))
    await new Promise((r) => (ws.onopen = r))
    const send = (topic: string, event: string, payload: object) => ws.send(JSON.stringify({ topic, event, payload, ref: String(frames.length + 1), join_ref: '1' }))
    const join = (topic: string, table: string) =>
      send(topic, 'phx_join', { config: { postgres_changes: [{ event: '*', schema: 'food', table }] }, access_token: backend.anonKey })
    join('realtime:late', 'orders')
    join('realtime:nothing', 'nope')
    await wait(800)
    // joined as anon: no refusal for a table that is there; one for a table that is not
    const says = (topic: string) => frames.filter((f) => f.topic === topic && f.event === 'system').map((f) => f.payload.status)
    expect(says('realtime:late')).toEqual(['ok'])
    expect(says('realtime:nothing')).toEqual(['error'])
    send('realtime:late', 'access_token', { access_token: signed(u.user!.id) })
    await wait(500)
    const admin = mk(backend.serviceRoleKey).schema('food')
    const o = (await admin.from('orders').insert({ customer_id: u.user!.id }).select().single()).data!
    await admin.from('orders').update({ state: 'late' }).eq('id', o.id)
    await wait(1500)
    const changes = frames.filter((f) => f.topic === 'realtime:late' && f.event === 'postgres_changes').map((f) => f.payload.data)
    expect(changes.map((d) => d.type)).toEqual(['INSERT', 'UPDATE'])
    expect(changes[1].record.state).toBe('late')
    expect(changes.every((d) => d.errors === null)).toBe(true)
    ws.close()
  })
})
