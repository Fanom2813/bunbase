import { it, expect } from 'bun:test'
import { createBackend } from '../src/index.js'
import { testEngine } from './helpers.js'

const SQL = `
create table channels (id int primary key, slug text);
create table messages (id int primary key, channel_id int references channels(id), body text);
insert into channels values (1, 'a'), (2, 'b');
insert into messages values (1, 1, 'hi'), (2, 1, 'yo'), (3, 2, 'hey');
create function get_messages(channels) returns setof messages language sql stable as $$ select * from messages where channel_id = $1.id order by id $$;
create function latest_message(channels) returns messages language sql stable as $$ select * from messages where channel_id = $1.id order by id desc limit 1 $$;
create function slug_upper(channels) returns text language sql stable as $$ select upper($1.slug) $$;
create function one_message(channels) returns setof messages language sql stable rows 1 as $$ select * from messages where channel_id = $1.id limit 1 $$;
create function missing_message(channels) returns messages language sql stable as $$ select * from messages where false $$;
`

it('embeds a function taking the parent row (computed relationship)', async () => {
  const b = await createBackend({ engine: await testEngine(), migrations: [{ name: '1', sql: SQL }] })
  const get = async (q: string) => (await b.fetch(new Request(`http://x/rest/v1/${q}`, { headers: { apikey: b.serviceRoleKey } }))).json() as Promise<any>
  const many = await get('channels?select=id,all:get_messages(id,body)&order=id')
  expect(many).toEqual([{ id: 1, all: [{ id: 1, body: 'hi' }, { id: 2, body: 'yo' }] }, { id: 2, all: [{ id: 3, body: 'hey' }] }])
  const one = await get('channels?select=id,last:latest_message(body)&order=id')
  expect(one).toEqual([{ id: 1, last: { body: 'yo' } }, { id: 2, last: { body: 'hey' } }])
  expect(await get('channels?select=id,o:one_message(id)&id=eq.2')).toEqual([{ id: 2, o: { id: 3 } }]) // ROWS 1 is a single object
  const none = await get('channels?select=id,m:missing_message(body)&id=eq.1')
  expect(none).toEqual([{ id: 1, m: { body: null } }]) // like PostgREST: a row of nulls
  const col = await get('channels?select=id,slug_upper&order=id')
  expect(col).toEqual([{ id: 1, slug_upper: 'A' }, { id: 2, slug_upper: 'B' }])
  expect(Object.keys((await get('channels?select=*&id=eq.1'))[0])).toEqual(['id', 'slug']) // * leaves computed columns out
  await b.close()
})

it('passes a table row to a function as a JSON object', async () => {
  const b = await createBackend({ engine: await testEngine(), migrations: [{ name: '1', sql: SQL + `create function msgs_of(channel_row channels) returns setof messages language sql stable as $$ select * from messages where channel_id = channel_row.id order by id $$;` }] })
  const r = await b.fetch(new Request('http://x/rest/v1/rpc/msgs_of', { method: 'POST', headers: { apikey: b.serviceRoleKey, 'content-type': 'application/json' }, body: JSON.stringify({ channel_row: { id: 1, slug: null } }) }))
  expect((await r.json() as any[]).map((m) => m.id)).toEqual([1, 2])
  await b.close()
})

it('embeds and aggregates on an rpc result', async () => {
  const b = await createBackend({ engine: await testEngine(), migrations: [{ name: '1', sql: SQL + `create function all_messages() returns setof messages language sql stable as $$ select * from messages $$;` }] })
  const rpc = async (q: string) => (await b.fetch(new Request(`http://x/rest/v1/rpc/all_messages?${q}`, { headers: { apikey: b.serviceRoleKey } }))).json() as Promise<any>
  expect(await rpc('select=id,channels(slug)&order=id')).toEqual([
    { id: 1, channels: { slug: 'a' } }, { id: 2, channels: { slug: 'a' } }, { id: 3, channels: { slug: 'b' } },
  ])
  expect(await rpc('select=channel_id,id.count()&order=channel_id')).toEqual([{ channel_id: 1, count: 2 }, { channel_id: 2, count: 1 }])
  await b.close()
})

it('resolves overloads the way PostgREST does', async () => {
  const b = await createBackend({
    engine: await testEngine(),
    migrations: [{ name: '1', sql: `
      create function amb(a text) returns int language sql as 'select 1';
      create function amb(a int) returns text language sql as $$ select 'foo' $$;
      create function poly(bool) returns int language sql as 'select 1';
      create function poly(text) returns text language sql as $$ select 'foo' $$;
      create function dflt() returns int language sql as 'select 1';
      create function dflt(text default 'd') returns text language sql as $$ select 'foo' $$;
      create function whole_json(json) returns int language sql as 'select 1';` }],
  })
  const rpc = (fn: string, body?: unknown) =>
    b.fetch(new Request(`http://x/rest/v1/rpc/${fn}`, { method: 'POST', headers: { apikey: b.serviceRoleKey, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }))
  const amb = await rpc('amb', { a: 'x' })
  expect(amb.status).toBe(300)
  expect(await amb.json()).toMatchObject({ code: 'PGRST203', message: 'Could not choose the best candidate function between: public.amb(a => integer), public.amb(a => text)' })
  expect(await (await rpc('poly', { '': 'test' })).json()).toBe('foo') // only the text overload is exposed
  const none = await rpc('poly', { '': 1 })
  expect(none.status).toBe(200) // `poly(bool)` is not exposed; the text overload takes it
  const d = await rpc('dflt')
  expect(d.status).toBe(300)
  expect((await d.json()).message).toContain('public.dflt(), public.dflt( => text)')
  expect(await (await rpc('whole_json', { test: 'value' })).json()).toBe(1)
  const missing = await rpc('nope', { id: 1 })
  expect(missing.status).toBe(404)
  expect(await missing.json()).toMatchObject({ code: 'PGRST202', message: 'Could not find the function public.nope(id) in the schema cache' })
  await b.close()
})

it('aggregates inside an embed', async () => {
  const b = await createBackend({ engine: await testEngine(), migrations: [{ name: '1', sql: SQL }] })
  const r = await b.fetch(new Request('http://x/rest/v1/channels?select=slug,messages(id.count())&order=id', { headers: { apikey: b.serviceRoleKey } }))
  expect(await r.json()).toEqual([{ slug: 'a', messages: [{ count: 2 }] }, { slug: 'b', messages: [{ count: 1 }] }])
  await b.close()
})

it('follows a view back to its tables, honours tx=rollback and the like(any) filters', async () => {
  const b = await createBackend({
    engine: await testEngine(),
    allowTxOverride: true,
    migrations: [{ name: '1', sql: SQL + `create view msg_view as select id, channel_id, body from messages;
      create function get_ch(c int) returns channels language sql stable as $$ select * from channels where id = c $$;` }],
  })
  const get = async (q: string, headers: Record<string, string> = {}) => b.fetch(new Request(`http://x/rest/v1/${q}`, { headers: { apikey: b.serviceRoleKey, ...headers } }))
  // a view embeds the table its key points at, and the table embeds the view
  expect(await (await get('msg_view?select=id,channels(slug)&order=id')).json()).toEqual([
    { id: 1, channels: { slug: 'a' } }, { id: 2, channels: { slug: 'a' } }, { id: 3, channels: { slug: 'b' } },
  ])
  expect(((await (await get('channels?select=id,msg_view(id)&id=eq.1')).json()) as any)[0].msg_view.length).toBe(2)
  // Prefer: tx=rollback answers as if the write happened, and keeps nothing
  const post = await b.fetch(new Request('http://x/rest/v1/channels', { method: 'POST', headers: { apikey: b.serviceRoleKey, 'content-type': 'application/json', prefer: 'return=representation,tx=rollback' }, body: JSON.stringify({ id: 9, slug: 'z' }) }))
  expect(post.status).toBe(201)
  expect(await post.json()).toEqual([{ id: 9, slug: 'z' }])
  expect(await (await get('channels?id=eq.9')).json()).toEqual([])
  // like(any) / like(all)
  expect((await (await get('channels?slug=like(any).{a*,b*}&select=id&order=id')).json()) as any).toEqual([{ id: 1 }, { id: 2 }])
  expect((await (await get('channels?slug=like(all).{a*,*z}&select=id')).json()) as any).toEqual([])
  // a one-row function with nothing to return answers null
  expect(await (await get('rpc/get_ch?c=1&id=eq.99&select=id,slug')).json()).toBeNull()
  // nulls=stripped
  const stripped = await get('channels?select=id,slug&id=eq.1', { accept: 'application/vnd.pgrst.array+json;nulls=stripped' })
  expect(await stripped.json()).toEqual([{ id: 1, slug: 'a' }])
  await b.close()
})

it('spreads inside an aggregate embed, and an upsert says 200 when it only updated', async () => {
  const b = await createBackend({
    engine: await testEngine(),
    migrations: [{ name: '1', sql: SQL + `create table details (id int primary key references channels(id), info text);
      insert into details values (1, 'one');` }],
  })
  const get = async (q: string) => (await b.fetch(new Request(`http://x/rest/v1/${q}`, { headers: { apikey: b.serviceRoleKey } }))).json() as Promise<any>
  expect(await get('messages?select=id,channels(count(),...details(info))&order=id')).toEqual([
    { id: 1, channels: { count: 1, info: 'one' } }, { id: 2, channels: { count: 1, info: 'one' } }, { id: 3, channels: { count: 1, info: null } },
  ])
  const up = (rows: unknown) => b.fetch(new Request('http://x/rest/v1/channels?select=id,slug', { method: 'POST', headers: { apikey: b.serviceRoleKey, 'content-type': 'application/json', prefer: 'return=representation,resolution=merge-duplicates' }, body: JSON.stringify(rows) }))
  const updated = await up({ id: 1, slug: 'x' })
  expect(updated.status).toBe(200)
  expect(await updated.json()).toEqual([{ id: 1, slug: 'x' }])
  expect((await up([{ id: 1, slug: 'y' }, { id: 7, slug: 'n' }])).status).toBe(201)
  await b.close()
})

it('spreads every column with ...rel(*)', async () => {
  const b = await createBackend({ engine: await testEngine(), migrations: [{ name: '1', sql: SQL + `create table details (id int primary key references channels(id), info text); insert into details values (1, 'one');` }] })
  const r = await b.fetch(new Request('http://x/rest/v1/messages?select=id,...channels(id,slug)&id=eq.1', { headers: { apikey: b.serviceRoleKey } }))
  expect(r.status).toBe(200)
  const all = await b.fetch(new Request('http://x/rest/v1/channels?select=slug,...details(*)&id=eq.1', { headers: { apikey: b.serviceRoleKey } }))
  expect(await all.json()).toEqual([{ slug: 'a', id: 1, info: 'one' }])
  await b.close()
})

it('ignores Prefer: tx=rollback unless the operator allows it', async () => {
  const b = await createBackend({ engine: await testEngine(), migrations: [{ name: '1', sql: SQL }] })
  const r = await b.fetch(new Request('http://x/rest/v1/channels', { method: 'POST', headers: { apikey: b.serviceRoleKey, 'content-type': 'application/json', prefer: 'return=minimal,tx=rollback' }, body: JSON.stringify({ id: 9, slug: 'z' }) }))
  expect(r.status).toBe(201)
  expect(await (await b.fetch(new Request('http://x/rest/v1/channels?id=eq.9', { headers: { apikey: b.serviceRoleKey } }))).json()).toEqual([{ id: 9, slug: 'z' }])
  await b.close()
})
