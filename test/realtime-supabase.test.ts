import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { signJwt } from '../src/jwt.js'
import { serve, type RunningServer } from '../src/node/server.js'
import { parseFilter, passes } from '../src/realtime/filter.js'
import { testEngine } from './helpers.js'

/** Realtime as Supabase documents it, through its own client. */
const SECRET = 'realtime-test-secret-with-at-least-32-characters'
let backend: BunbaseBackend
let server: RunningServer
const clients: SupabaseClient[] = []
const ME = crypto.randomUUID()

beforeAll(async () => {
  backend = await createBackend({
    engine: await testEngine(),
    jwtSecret: SECRET,
    migrations: [{ name: '20240101000000_rt', sql: `
      create table t (id bigint primary key, name text, note text);
      create table whole (id int primary key, name text); alter table whole replica identity full;
      create table hidden (id int primary key, secret text); revoke all on hidden from anon, authenticated;
      create table part (id int primary key, open text, secret text);
      revoke all on part from anon, authenticated; grant select (id, open) on part to anon, authenticated;
      create table own (id int primary key, owner uuid, name text); alter table own replica identity full;
      alter table own enable row level security; create policy p on own for select using (owner = auth.uid());
      create table keyless (owner uuid, name text); alter table keyless enable row level security;
      create policy p on keyless for select using (owner = auth.uid());
      alter publication supabase_realtime add table t, own;
      create table members (who uuid, topic text, may text);
      grant select on members to authenticated;
      create policy hear on realtime.messages for select to authenticated using
        (exists (select from members where who = auth.uid() and topic = realtime.topic() and may = 'hear ' || extension));
      create policy say on realtime.messages for insert to authenticated with check
        (exists (select from members where who = auth.uid() and topic = realtime.topic() and may = 'say ' || extension));
      create function told() returns trigger language plpgsql security definer as $$
      begin perform realtime.broadcast_changes('news', TG_OP, TG_OP, TG_TABLE_NAME, TG_TABLE_SCHEMA, NEW, OLD); return null; end $$;
      create table news (id int primary key, title text);
      create trigger told after insert or update or delete on news for each row execute function told();` }],
  })
  server = await serve(backend, { port: 0 })
}, 60_000)
afterAll(async () => {
  await Promise.all(clients.map((c) => c.realtime.disconnect()))
  await server.close()
  await backend.close()
})

const token = (sub = ME, seconds = 600) =>
  signJwt({ role: 'authenticated', sub, exp: Math.floor(Date.now() / 1000) + seconds, jti: crypto.randomUUID() }, SECRET)
const client = async (jwt?: string, vsn?: '1.0.0' | '2.0.0') => {
  const c = createClient(server.url, backend.anonKey, { auth: { persistSession: false, autoRefreshToken: false }, realtime: vsn ? { vsn } : {} })
  if (jwt) await c.realtime.setAuth(jwt)
  clients.push(c)
  return c
}
const join = (ch: RealtimeChannel): Promise<string> =>
  new Promise((r) => {
    ch.subscribe((status, e) => r(e ? `${status}: ${e.message}` : status))
    setTimeout(() => r('no answer'), 4000)
  })
const until = async (ok: () => boolean, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end && !ok(); ) await Bun.sleep(10)
  await Bun.sleep(120) // and for what should not come
}
const allow = (...rows: [topic: string, may: string][]) =>
  backend.db.exec(rows.map(([topic, may]) => `insert into members values ('${ME}', '${topic}', '${may}');`).join('\n'))

/** What a subscriber gets while `sql` runs. */
const changes = async (opts: Record<string, unknown>, sql: string, expected = 1, jwt?: string) => {
  const got: any[] = []
  let system = ''
  const ch = (await client(jwt))
    .channel(`w-${crypto.randomUUID()}`)
    .on('postgres_changes' as any, { event: '*', schema: 'public', ...opts }, (p: any) => got.push(p))
    .on('system' as any, {}, (p: any) => (system ||= p.message))
  expect(await join(ch)).toBe('SUBSCRIBED')
  await until(() => system !== '')
  await backend.db.exec(sql)
  await until(() => got.length >= expected)
  await ch.unsubscribe()
  return { got, system }
}

describe('database changes', () => {
  it('tells nothing of tables and columns the subscriber may not read', async () => {
    const hidden = await changes({ table: 'hidden' }, `insert into hidden values (1, 'top secret')`, 0)
    expect(hidden.got).toEqual([])
    // as Supabase: the join takes a table that is there, and what may be read is decided for each change (here nothing)
    expect(hidden.system).toContain('Subscribed to PostgreSQL')

    const { got } = await changes({ table: 'part' }, `insert into part values (1, 'open', 'top secret')`)
    expect(got.map((p) => p.new)).toEqual([{ id: 1, open: 'open' }])
    // a filter must not be a way to guess at them
    expect((await changes({ table: 'part', filter: 'secret=eq.guess' }, `insert into part values (2, 'open', 'guess')`, 0)).got).toEqual([])
  })

  it('stops when the right to read is taken away', async () => {
    const got: any[] = []
    const ch = (await client()).channel('taken').on('postgres_changes', { event: '*', schema: 'public', table: 'part' }, (p) => got.push(p))
    await join(ch)
    await backend.db.exec(`revoke select on part from anon`)
    await Bun.sleep(1100)
    await backend.db.exec(`insert into part values (3, 'x', 'y')`)
    await until(() => got.length > 0)
    await backend.db.exec(`grant select (id, open) on part to anon`)
    expect(got.map((p) => [p.new, p.errors])).toEqual([[{}, ['Error 401: Unauthorized']]])
  })

  it('checks a big integer key exactly, and a table without a key not at all', async () => {
    await backend.db.exec(`create table big (id bigint primary key, owner uuid); alter table big enable row level security;
      create policy p on big for select using (owner = auth.uid()); insert into big values (9007199254740992, '${ME}')`)
    // as a JavaScript number the next id is the row above, which I may see
    const { got } = await changes({ table: 'big' }, `insert into big values (9007199254740993, '${crypto.randomUUID()}')`, 0, await token())
    expect(got).toEqual([])
    const keyless = await changes({ table: 'keyless' }, `insert into keyless values ('${crypto.randomUUID()}', 'theirs')`, 1, await token())
    expect(keyless.got.map((p) => [p.new, p.errors])).toEqual([[{}, ['Error 400: Bad Request, no primary key']]])
  })

  it('gives the old key, or the whole old row with replica identity full', async () => {
    const t = await changes({ table: 't' }, `insert into t values (1, 'a', 'n'); update t set name = 'b' where id = 1; delete from t where id = 1`, 3)
    expect(t.got.map((p) => p.old)).toEqual([{}, { id: 1 }, { id: 1 }])
    const whole = await changes({ table: 'whole' }, `insert into whole values (1, 'a'); update whole set name = 'b' where id = 1; delete from whole where id = 1`, 3)
    expect(whole.got.map((p) => p.old)).toEqual([{}, { id: 1, name: 'a' }, { id: 1, name: 'b' }])
    // with policies, the key is all a deletion tells
    await backend.db.exec(`insert into own values (1, '${ME}', 'mine')`)
    expect((await changes({ table: 'own' }, `delete from own where id = 1`)).got.map((p) => p.old)).toEqual([{ id: 1 }])
  })

  it('sends rows of any size', async () => {
    const { got } = await changes({ table: 't' }, `insert into t values (20, repeat('é', 30000), 'n'), (21, repeat('x', 300000), 'n')`, 2)
    expect(got.map((p) => [p.new.name.length, p.errors])).toEqual([[30000, null], [300000, null]])
    const huge = await changes({ table: 't' }, `insert into t values (22, repeat('x', 1100000), 'small')`)
    expect(huge.got.map((p) => [p.new, p.errors])).toEqual([[{ id: 22, note: 'small' }, ['Error 413: Payload Too Large']]])
  })

  it('takes every filter, select, and tables of any name', async () => {
    const sql = (id: number) => `insert into t values (${id}, 'Doe, Jane', null)`
    for (const [i, filter] of ['name=match.^Doe', 'name=imatch.^doe,note=is.null', 'name=eq."Doe, Jane"', 'name=not.like.Smith%'].entries()) {
      expect([filter, (await changes({ table: 't', filter }, sql(30 + i))).got.length]).toEqual([filter, 1])
    }
    expect((await changes({ table: 't', filter: 'name=match.^Smith' }, sql(40), 0)).got).toEqual([])
    for (const filter of ['name=match.(', 'name=about.x', 'nonsense']) {
      expect((await changes({ table: 't', filter }, `select 1`, 0)).system).toContain('Unable to subscribe to changes with given parameters')
    }
    expect((await changes({ table: 't', select: ['note'] }, `insert into t values (41, 'x', 'n')`)).got.map((p) => p.new)).toEqual([{ id: 41, note: 'n' }])
    expect((await changes({ table: undefined }, `insert into t values (42, 'x', 'n'); insert into whole values (42, 'x')`, 2)).got.map((p) => p.table)).toEqual(['t', 'whole'])
  }, 30_000)
})

describe('replication ready', () => {
  it('says so when the client asks, and not when it does not', async () => {
    const seen = async (config: Record<string, unknown>) => {
      const got: any[] = []
      const ch = (await client(await token()))
        .channel(`r-${crypto.randomUUID()}`, { config } as any)
        .on('system' as any, {}, (p: any) => got.push(p))
      expect(await join(ch)).toBe('SUBSCRIBED')
      await until(() => got.length > 0)
      return got
    }
    const asked = await seen({ private: false, broadcast: { replication_ready: true } })
    expect(asked.map((p) => [p.status, p.extension, p.message])).toEqual([['ok', 'system', 'Replication connection established']])
    expect(await seen({ broadcast: { self: true } })).toEqual([])
  })
})

describe('filters', () => {
  const types = new Map([['n', 'int8'], ['f', 'numeric'], ['at', 'timestamptz'], ['day', 'date'], ['ok', 'bool'], ['s', 'text'], ['no', 'text'], ['u', 'uuid']])
  const row = { n: '9007199254740993', f: 1.5, at: '2024-05-01T12:00:00.123456+02:00', day: '2024-05-01', ok: true, s: 'a_b%c', no: null, u: 'abcdef00-0000-4000-8000-000000000000' }
  const test = (f: string) => passes(parseFilter(f), row, types, () => false)

  it('compares by type, as SQL does', () => {
    for (const f of [
      'n=eq.9007199254740993', 'n=gt.9007199254740992', 'f=eq.1.50', 'f=in.(1,1.5)', 'at=eq.2024-05-01T10:00:00.123456Z', 'at=gt.2024-05-01 10:00:00.123455',
      'at=lt.2024-05-02', 'day=gte.2024-05-01', 'ok=is.true', 'ok=eq.t', 's=like.a\\_b\\%_', 's=like.%b%c', 's=ilike.A%', 's=in.("a_b%c","x,y")', 's=neq.x',
      'no=is.null', 's=isdistinct.x', 'no=isdistinct.x', 's=not.is.null', 'u=eq.ABCDEF00-0000-4000-8000-000000000000',
    ]) expect([f, test(f)]).toEqual([f, true])
    for (const f of ['n=eq.9007199254740992', 's=like.a', 's=eq.x', 'no=eq.x', 'no=neq.x', 'no=not.eq.x', 'gone=is.null', 'f=gt.x', 'ok=is.false', 's=eq.a_b%c,f=gt.2']) {
      expect([f, test(f)]).toEqual([f, false])
    }
  })

  it('does not run away on a hostile pattern', () => {
    const start = performance.now()
    const long = { s: 'a'.repeat(20_000) }
    expect(passes(parseFilter(`s=like.${'%a'.repeat(100)}b`), long, types, () => false)).toBe(false)
    expect(performance.now() - start).toBeLessThan(1000)
  })
})

describe('messages without the database', () => {
  it('go from HTTP to subscribers, as JSON and as bytes', async () => {
    const got: any[] = []
    const ch = (await client()).channel('http/room 1').on('broadcast', { event: '*' }, (p) => got.push([p.event, p.payload]))
    await join(ch)
    const out = (await client()).channel('http/room 1')
    expect(await out.send({ type: 'broadcast', event: 'a', payload: { n: 1 } })).toBe('ok')
    expect(await out.httpSend('b/c', { n: 2 })).toEqual({ success: true })
    expect(await out.httpSend('bytes', new Uint8Array([1, 2, 255]))).toEqual({ success: true })
    await until(() => got.length === 3)
    expect(got.slice(0, 2)).toEqual([['a', { n: 1 }], ['b/c', { n: 2 }]])
    expect([...new Uint8Array(got[2][1])]).toEqual([1, 2, 255])

    const post = (path: string, body: string) =>
      fetch(`${server.url}/realtime/v1/api/broadcast${path}`, { method: 'POST', headers: { apikey: backend.anonKey, 'content-type': 'application/json' }, body }).then((r) => r.status)
    expect(await post('', 'nope')).toBe(400)
    expect(await post('', '{"messages":[{"topic":"x"}]}')).toBe(422)
    expect(await post('/t/events/e?persist=true', '1')).toBe(422)
    expect(await post('/t/events/e?private=true', '1')).toBe(403)
    expect(await post('/t/events/e', '1')).toBe(202)
    expect(await fetch(`${server.url}/realtime/v1/api/broadcast`, { method: 'POST', body: '{}' }).then((r) => r.status)).toBe(401)
  })

  it('go between clients of both protocols, and bad JSON goes nowhere', async () => {
    const got: Record<string, unknown[]> = { v1: [], v2: [] }
    const [one, two] = [await client(undefined, '1.0.0'), await client(undefined, '2.0.0')]
    const [a, b] = [one.channel('mix'), two.channel('mix')]
    a.on('broadcast', { event: '*' }, (p) => got.v1.push(p.payload))
    b.on('broadcast', { event: '*' }, (p) => got.v2.push(p.payload))
    await join(a)
    await join(b)
    await a.send({ type: 'broadcast', event: 'x', payload: { from: 'é1' } })
    await b.send({ type: 'broadcast', event: 'x', payload: { from: 'é2' } })
    const ws = new WebSocket(`${server.url.replace('http', 'ws')}/realtime/v1/websocket?apikey=${backend.anonKey}&vsn=2.0.0`)
    await new Promise((r) => (ws.onopen = r))
    ws.send(JSON.stringify(['1', '1', 'realtime:mix', 'phx_join', {}]))
    await Bun.sleep(100)
    const bytes = new TextEncoder()
    ws.send(new Uint8Array([3, 1, 1, 12, 1, 0, 1, ...bytes.encode('12realtime:mixx1},"event":"phx_close"')]))
    for (const bad of ['null', '[]', '{"topic":1}', '"x"', new Uint8Array([3, 255, 1, 1, 1, 1, 1, 0])]) ws.send(bad)
    await until(() => got.v1.length > 0 && got.v2.length > 0)
    ws.close()
    expect(got).toEqual({ v1: [{ from: 'é2' }], v2: [{ from: 'é1' }] })
  })
})

describe('messages from the database', () => {
  it('arrive whole whatever their size, each of them, in order', async () => {
    const got: any[] = []
    const ch = (await client()).channel('db').on('broadcast', { event: '*' }, (p) => got.push([p.event, p.payload]))
    await join(ch)
    await backend.db.exec(`select realtime.send('{"n":1}', 'same', 'db', false); select realtime.send('{"n":1}', 'same', 'db', false);
      select realtime.send(jsonb_build_object('s', repeat('é', 50000)), 'big', 'db', false); select realtime.send_binary('\\x0102ff', 'bytes', 'db', false)`)
    await until(() => got.length === 4)
    expect(got.map((g) => g[0])).toEqual(['same', 'same', 'big', 'bytes'])
    expect(got[2][1].s.length).toBe(50000)
    expect([...new Uint8Array(got[3][1])]).toEqual([1, 2, 255])
  })

  it('broadcast_changes tells of a row from a trigger', async () => {
    await allow(['news', 'hear broadcast'])
    const got: any[] = []
    const ch = (await client(await token())).channel('news', { config: { private: true } }).on('broadcast', { event: '*' }, (p) => got.push(p))
    expect(await join(ch)).toBe('SUBSCRIBED')
    await backend.db.exec(`insert into news values (1, 'a'); update news set title = 'b'; delete from news`)
    await until(() => got.length === 3)
    expect(got.map((p) => p.event)).toEqual(['INSERT', 'UPDATE', 'DELETE'])
    expect(got[1].payload).toEqual({ schema: 'public', table: 'news', operation: 'UPDATE', record: { id: 1, title: 'b' }, old_record: { id: 1, title: 'a' } })
  })
})

describe('private channels', () => {
  it('need their own permission to hear, to say, and for presence', async () => {
    await allow(['quiet', 'hear broadcast'], ['loud', 'hear broadcast'], ['loud', 'say broadcast'], ['loud', 'hear presence'], ['loud', 'say presence'])
    const jwt = await token()
    const open = async (topic: string, key: string) => {
      const c = await client(jwt)
      const heard: string[] = []
      const ch = c.channel(topic, { config: { private: true, broadcast: { ack: true }, presence: { key } } }).on('broadcast', { event: '*' }, (p) => heard.push(p.event)).on('presence', { event: 'sync' }, () => {})
      return { ch, heard, status: await join(ch) }
    }
    expect((await open('closed', 'x')).status).toContain('You do not have permissions to read from this Channel topic')
    const [q1, q2, l1, l2] = [await open('quiet', 'a'), await open('quiet', 'b'), await open('loud', 'a'), await open('loud', 'b')]
    expect(await q1.ch.send({ type: 'broadcast', event: 'e', payload: {} })).toBe('error')
    expect(await q1.ch.track({ here: 1 })).toBe('error')
    expect(await l1.ch.send({ type: 'broadcast', event: 'e', payload: {} })).toBe('ok')
    expect(await l1.ch.track({ here: 1 })).toBe('ok')
    await until(() => l2.heard.length > 0)
    expect([q2.heard, l2.heard]).toEqual([[], ['e']])
    expect([Object.keys(q2.ch.presenceState()), Object.keys(l2.ch.presenceState())]).toEqual([[], ['a']])
    // the same over HTTP
    expect(await (await client(jwt)).channel('loud', { config: { private: true } }).httpSend('h', {})).toEqual({ success: true })
    expect(await (await client(jwt)).channel('quiet', { config: { private: true } }).httpSend('h', {}).catch((e) => e.message)).toContain('Unauthorized')
  })

  it('are not reached by another spelling of their name', async () => {
    await allow(['vault', 'hear broadcast'], ['realtime:vault', 'hear broadcast'], ['realtime:vault', 'say broadcast'])
    const jwt = await token()
    const heard: string[] = []
    const listen = async (topic: string) =>
      join((await client(jwt)).channel(topic, { config: { private: true } }).on('broadcast', { event: '*' }, (p) => heard.push(`${topic} ${p.event}`)))
    expect([await listen('vault'), await listen('realtime:vault')]).toEqual(['SUBSCRIBED', 'SUBSCRIBED'])
    const send = (topic: string) =>
      fetch(`${server.url}/realtime/v1/api/broadcast`, {
        method: 'POST',
        headers: { apikey: backend.anonKey, authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ topic, event: 'http', payload: {}, private: true }] }),
      }).then((r) => r.status)
    expect([await send('vault'), await send('realtime:vault')]).toEqual([202, 202]) // a batch is taken whole, and what may not be written is left out
    await backend.db.exec(`select realtime.send('{}', 'sql', 'realtime:vault')`)
    await until(() => heard.length >= 2)
    expect(heard).toEqual(['realtime:vault http', 'realtime:vault sql'])
  })

  it('close when the token runs out, or a new one may not listen; a good new one keeps them', async () => {
    await allow(['timed', 'hear broadcast'])
    const start = async (jwt: string) => {
      const c = await client(jwt)
      const heard: string[] = []
      let status = ''
      const ch = c.channel('timed', { config: { private: true } }).on('broadcast', { event: '*' }, (p) => heard.push(p.event))
      await new Promise<void>((r) => ch.subscribe((s) => ((status = s), r())))
      return { c, heard, status: () => status }
    }
    const late = await start(await token(ME, 2))
    const renewed = await start(await token(ME, 2))
    const other = await start(await token())
    expect([late.status(), renewed.status(), other.status()]).toEqual(['SUBSCRIBED', 'SUBSCRIBED', 'SUBSCRIBED'])
    await renewed.c.realtime.setAuth(await token())
    await other.c.realtime.setAuth(await token(crypto.randomUUID())) // someone who may not
    await until(() => late.status() === 'CLOSED')
    expect([late.status(), renewed.status(), other.status()]).toEqual(['CLOSED', 'SUBSCRIBED', 'CLOSED'])
    await backend.db.exec(`select realtime.send('{}', 'now', 'timed')`)
    await until(() => renewed.heard.length > 0)
    expect([late.heard, renewed.heard, other.heard]).toEqual([[], ['now'], []])
  }, 15_000)

  it('refuse a token that is not valid', async () => {
    const [a, b] = [await client(await token(ME, -60)), await client(`${(await token()).slice(0, -4)}AAAA`)]
    expect(await join(a.channel('any'))).toContain('Token has expired')
    expect(await join(b.channel('any'))).toContain('Failed to validate JWT signature')
  })

  it('replay what was stored', async () => {
    await allow(['past', 'hear broadcast'], ['past', 'say broadcast'], ['past', 'say persistence'])
    const jwt = await token()
    const since = Date.now() - 1000
    for (let n = 1; n <= 4; n++) await backend.db.exec(`select realtime.send('{"n":${n}}', 'old', 'past')`)
    const post = (query: string, body: string, topic = 'past') =>
      fetch(`${server.url}/realtime/v1/api/broadcast/${topic}/events/http?private=true${query}`, {
        method: 'POST', headers: { apikey: backend.anonKey, authorization: `Bearer ${jwt}`, 'content-type': 'application/json' }, body,
      }).then((r) => r.status)
    expect([await post('', '{"n":"not kept"}'), await post('&persist=true', '{"n":5}'), await post('&persist[ttl]=1', '{"n":"short"}'), await post('&persist[ttl]=0', '1')]).toEqual([202, 202, 202, 422])
    await Bun.sleep(1100)
    const got: any[] = []
    const ch = (await client(jwt)).channel('past', { config: { private: true, broadcast: { replay: { since, limit: 3 } } } }).on('broadcast', { event: '*' }, (p) => got.push(p))
    expect(await join(ch)).toBe('SUBSCRIBED')
    await until(() => got.length === 3)
    expect(got.map((p) => p.payload.n)).toEqual([3, 4, 5])
    expect(got.every((p) => p.meta.replayed === true && p.meta.id)).toBe(true)
    const wrong = (await client(jwt)).channel('past', { config: { private: true, broadcast: { replay: { since, limit: 500 } } } })
    expect(await join(wrong)).toBe('SUBSCRIBED') // a limit past the most is cut to it, not refused
  }, 15_000)
})

it('keeps someone present until their last tab is closed', async () => {
  const open = async () => {
    const c = await client()
    const ch = c.channel('tabs', { config: { presence: { key: 'user-1' } } }).on('presence', { event: 'sync' }, () => {})
    await join(ch)
    return { c, ch }
  }
  // asks as a newcomer: realtime-js 2.110 itself mixes up the tabs of someone it has watched
  const tabs = async () => {
    const { ch } = await open()
    await Bun.sleep(100)
    const seen = (ch.presenceState()['user-1'] ?? []).map((m: any) => m.tab).sort()
    await ch.unsubscribe()
    return seen
  }
  const [tab1, tab2] = [await open(), await open()]
  await tab1.ch.track({ tab: 1 })
  await tab2.ch.track({ tab: 2 })
  expect(await tabs()).toEqual([1, 2])
  await tab1.ch.unsubscribe()
  expect(await tabs()).toEqual([2])
  tab2.c.realtime.disconnect()
  await Bun.sleep(100)
  expect(await tabs()).toEqual([])
})
