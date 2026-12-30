import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { blockedNetTarget, guardedFetch } from '../src/net/service.js'

interface Captured {
  url: string
  method: string
  headers: Record<string, string>
  body: string | null
}
const received: Captured[] = []

// mock HTTP endpoint for pg_net delivery: records every request the worker sends
const netFetch: typeof fetch = async (input, init) => {
  received.push({
    url: input.toString(),
    method: (init?.method as string) ?? 'GET',
    headers: (init?.headers as Record<string, string>) ?? {},
    body: (init?.body as string) ?? null,
  })
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
}

let backend: BunbaseBackend
const wait = (ms = 900) => new Promise((r) => setTimeout(r, ms))

beforeAll(async () => {
  backend = await createBackend({ netFetch })
})
afterAll(async () => {
  await backend.close()
})

describe('pg_net emulation (net.http_*)', () => {
  it('net.http_post enqueues, the worker sends it, and records the response', async () => {
    received.length = 0
    const r = await backend.db.query(
      `select net.http_post('https://api.test/hook', '{"event":"ping"}'::jsonb, '{}'::jsonb, '{"X-Custom":"1"}'::jsonb) as id`
    )
    const reqId = (r.rows[0] as any).id
    expect(typeof reqId).toBe('number')

    await wait()

    // the worker performed the HTTP call with body + headers
    expect(received).toHaveLength(1)
    expect(received[0].url).toBe('https://api.test/hook')
    expect(received[0].method).toBe('POST')
    expect(received[0].headers['Content-Type']).toBe('application/json')
    expect(received[0].headers['X-Custom']).toBe('1')
    expect(JSON.parse(received[0].body!)).toEqual({ event: 'ping' })

    // the response was recorded and the queue drained
    const resp = await backend.db.query(`select status_code from net._http_response where id = $1`, [reqId])
    expect((resp.rows[0] as any).status_code).toBe(200)
    const q = await backend.db.query(`select count(*)::int as n from net.http_request_queue where id = $1`, [reqId])
    expect((q.rows[0] as any).n).toBe(0)
  })

  it('net.http_get folds params into the query string and sends no body', async () => {
    received.length = 0
    await backend.db.query(`select net.http_get('https://api.test/search', '{"q":"tin"}'::jsonb)`)
    await wait()
    expect(received).toHaveLength(1)
    expect(received[0].method).toBe('GET')
    expect(received[0].url).toBe('https://api.test/search?q=tin')
    expect(received[0].body).toBeNull()
  })

  it('a cron job can call net.http_post (the Supabase cron → HTTP pattern)', async () => {
    received.length = 0
    await backend.db.query(
      `select cron.schedule('ping-hook', '1 seconds', $$ select net.http_post('https://api.test/cron', '{"from":"cron"}'::jsonb) $$)`
    )
    await wait(3000)
    await backend.db.query(`select cron.unschedule('ping-hook')`)

    const hits = received.filter((c) => c.url === 'https://api.test/cron')
    expect(hits.length).toBeGreaterThanOrEqual(1)
    expect(JSON.parse(hits[0].body!)).toEqual({ from: 'cron' })
  }, 15000)

  it('blocks SSRF targets (metadata / loopback / private / scheme)', () => {
    expect(blockedNetTarget('http://169.254.169.254/latest/meta-data/')).toBeTruthy()
    // this machine and private networks are allowed, as with pg_net on Supabase
    for (const u of ['http://127.0.0.1:8080/', 'http://localhost/', 'http://10.0.0.5/', 'http://192.168.1.1/', 'http://[::1]/']) {
      expect(blockedNetTarget(u, true), u).toBeNull()
      expect(blockedNetTarget(u), u).toBeTruthy() // webhooks and redirect hops stay shut
    }
    expect(blockedNetTarget('http://[fe80::1]/')).toBeTruthy()
    expect(blockedNetTarget('http://[::ffff:169.254.169.254]/')).toBeTruthy()
    expect(blockedNetTarget('file:///etc/passwd')).toBeTruthy()
    // public destinations are allowed
    expect(blockedNetTarget('https://api.test/hook')).toBeNull()
    expect(blockedNetTarget('http://93.184.216.34/')).toBeNull()
  })

  it('does not fetch a blocked target and records the error', async () => {
    received.length = 0
    const reqRes = await backend.db.query<{ id: number }>(
      `select net.http_get('http://169.254.169.254/latest/meta-data/') as id`
    )
    const reqId = reqRes.rows[0].id
    await wait()
    expect(received.some((c) => c.url.includes('169.254.169.254'))).toBe(false)
    const resp = await backend.db.query<{ error_msg: string | null }>(
      `select error_msg from net._http_response where id = $1`,
      [reqId]
    )
    expect(resp.rows[0]?.error_msg).toMatch(/blocked/)
  })

  it('denies net.http_* and cron.schedule to the authenticated role', async () => {
    const ctx = { role: 'authenticated', claims: { role: 'authenticated', sub: 'u1' } }
    await expect(
      backend.db.withContext(ctx, (q) => q(`select net.http_post('http://169.254.169.254/', '{}'::jsonb)`))
    ).rejects.toThrow()
    await expect(
      backend.db.withContext(ctx, (q) => q(`select cron.schedule('evil', '1 seconds', 'select 1')`))
    ).rejects.toThrow()
  })
})

describe('SSRF guard: encodings + redirect re-validation', () => {
  it('rejects alternate numeric IP encodings that reach loopback', () => {
    expect(blockedNetTarget('http://2852039166/')).toBeTruthy() // 169.254.169.254 as a decimal int
    expect(blockedNetTarget('http://0xa9fea9fe/')).toBeTruthy() // 169.254.169.254 as hex
    expect(blockedNetTarget('http://2130706433/', true)).toBeNull() // 127.0.0.1: this machine is allowed for net.http_*
    expect(blockedNetTarget('http://169.254.169.254/')).toBeTruthy() // literal metadata still caught
    expect(blockedNetTarget('http://93.184.216.34/')).toBeNull() // literal public IP allowed
    expect(blockedNetTarget('https://api.example.com/')).toBeNull() // real DNS name allowed
    for (const u of ['http://[::ffff:169.254.169.254]/', 'http://[fe80::1]/', 'http://169.254.0.7/', 'http://100.100.100.200/', 'http://[fd00:ec2::254]/', 'http://[64:ff9b::a9fe:a9fe]/']) {
      expect(blockedNetTarget(u), u).toBeTruthy()
    }
    for (const u of ['http://fd-shop.example.com/', 'http://fc.example.com/', 'http://host.docker.internal/', 'http://[2606:4700::1111]/']) {
      expect(blockedNetTarget(u), u).toBeNull()
    }
  })

  it('guardedFetch throws on the initial blocked target without calling fetch', async () => {
    let calls = 0
    const fetchImpl: typeof fetch = async () => {
      calls++
      return new Response('x')
    }
    await expect(guardedFetch(fetchImpl, 'http://169.254.169.254/')).rejects.toThrow(/blocked/)
    expect(calls).toBe(0)
  })

  it('guardedFetch refuses a redirect into a private target', async () => {
    let calls = 0
    const fetchImpl: typeof fetch = async () => {
      calls++
      return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } })
    }
    await expect(guardedFetch(fetchImpl, 'http://93.184.216.34/start')).rejects.toThrow(/blocked/)
    expect(calls).toBe(1) // stopped before following into the metadata IP
  })

  it('with this machine allowed for the first address, a redirect from it still may not go to a private one', async () => {
    let calls = 0
    const fetchImpl: typeof fetch = async () => {
      calls++
      return new Response(null, { status: 302, headers: { location: 'http://10.0.0.5/' } })
    }
    await expect(guardedFetch(fetchImpl, 'http://127.0.0.1:54321/x', {}, true)).rejects.toThrow(/blocked/)
    expect(calls).toBe(1)
    await expect(guardedFetch(fetchImpl, 'http://127.0.0.1:54321/x')).rejects.toThrow(/blocked/) // webhooks: not even the first
    expect(calls).toBe(1)
  })

  it('guardedFetch follows a redirect to another public target', async () => {
    const responses = [
      new Response(null, { status: 302, headers: { location: 'http://93.184.216.34/b' } }),
      new Response('ok', { status: 200 }),
    ]
    let i = 0
    const fetchImpl: typeof fetch = async () => responses[i++]
    const res = await guardedFetch(fetchImpl, 'http://93.184.216.34/a')
    expect(res.status).toBe(200)
    expect(i).toBe(2)
  })
})
