import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { createHmac } from 'node:crypto'
import { testEngine } from './helpers.js'

/** What clients of PostgREST v14 see beyond the everyday queries. */
const SECRET = 'a-secret-that-is-long-enough-for-hs256-tokens'
const MIGRATION = `
create table crud_probe (id int primary key, title text);
create table films (id int primary key, title text not null, year int);
create table people (id int primary key, name text not null);
create table roles (film_id int references films, person_id int references people, part text, primary key (film_id, person_id));
insert into films values (1, 'Solaris', 1972), (2, 'Stalker', 1979), (3, 'Mirror', null);
insert into people values (1, 'Natalya'), (2, 'Anatoly');
insert into roles values (1, 1, 'Hari'), (1, 2, 'Sartorius'), (2, 2, 'Writer');
create role auditor nologin; grant auditor to authenticator; grant usage on schema public to auditor; grant select on films to auditor;
create role stranger nologin;
create function request_probe() returns json language sql stable as $$
  select json_build_object(
    'role', current_user, 'method', current_setting('request.method'), 'path', current_setting('request.path'),
    'claim', current_setting('request.jwt.claims')::json->>'label',
    'header', current_setting('request.headers')::json->>'x-probe',
    'cookie', current_setting('request.cookies')::json->>'probe')
$$;
grant execute on function request_probe() to public;
create function whoami() returns text language sql stable as 'select current_user::text';
grant execute on function whoami() to public;
create function teapot() returns void language plpgsql as $$ begin
  raise sqlstate 'PGRST' using message = '{"code":"T","message":"short and stout"}', detail = '{"status":418,"headers":{"X-Tea":"yes"}}'; end $$;
`
let b: BunbaseBackend
beforeAll(async () => { b = await createBackend({ engine: await testEngine(), jwtSecret: SECRET, migrations: [{ name: '1', sql: MIGRATION + `alter role authenticator set pgrst.db_plan_enabled = 'true'` }] }) })
afterAll(() => b.close())
const call = async (path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
  const r = await b.fetch(new Request(`http://x/rest/v1/${path}`, { method: init.method, body: init.body === undefined ? undefined : JSON.stringify(init.body), headers: { apikey: b.serviceRoleKey, ...init.headers } }))
  const text = await r.text()
  return { status: r.status, headers: r.headers, text, json: () => JSON.parse(text) }
}
const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
function sign(claims: Record<string, unknown>, secret: string): string {
  const text = `${part({ alg: 'HS256', typ: 'JWT' })}.${part(claims)}`
  return `${text}.${createHmac('sha256', secret).update(text).digest('base64url')}`
}
const as = (claims: Record<string, unknown>, secret = SECRET) => ({ authorization: `Bearer ${sign(claims, secret)}` })
const now = () => Math.floor(Date.now() / 1000)

describe('PostgREST v14 behaviour', () => {
  it('keeps quoted request settings isolated across concurrent calls', async () => {
    await Promise.all(["Ada's", 'a\\b', 'hello'].map(async label => {
      const headers = { ...as({ role: 'auditor', label }), 'x-probe': label, cookie: 'probe=' + label }
      const r = await call('rpc/request_probe', { headers })
      expect(r.status).toBe(200)
      expect(r.json()).toEqual({ role: 'auditor', method: 'GET', path: '/rpc/request_probe', claim: label, header: label, cookie: label })
    }))
  })

  it('keeps write location, exact totals, minimal updates and returned deletes consistent', async () => {
    const json = { 'content-type': 'application/json' }
    const post = await call('crud_probe', {
      method: 'POST', headers: { ...json, prefer: 'return=headers-only' }, body: { id: 1, title: "O'Brien ✓" },
    })
    expect([post.status, post.text, post.headers.get('location')]).toEqual([201, '', '/crud_probe?id=eq.1'])
    const row = 'crud_probe?id=eq.1'
    const get = await call(row, { headers: { prefer: 'count=exact' } })
    expect(get.json()).toEqual([{ id: 1, title: "O'Brien ✓" }])
    expect(get.headers.get('content-range')).toBe('0-0/1')
    expect(get.headers.get('content-location')).toBe('/crud_probe?id=eq.1')
    const patch = await call(row, { method: 'PATCH', headers: { ...json, prefer: 'return=minimal,count=exact' }, body: { title: 'changed' } })
    expect([patch.status, patch.text, patch.headers.get('content-range')]).toEqual([204, '', '0-0/1'])
    const gone = await call(row, { method: 'DELETE', headers: { prefer: 'return=representation' } })
    expect(gone.json()).toEqual([{ id: 1, title: 'changed' }])
    expect((await call(row)).json()).toEqual([])
  })

  it('preserves counts with and without a page body', async () => {
    const path = 'films?select=id&order=id&limit=1'
    for (const method of ['GET', 'HEAD']) {
      const counted = await call(path, { method, headers: { prefer: 'count=exact' } })
      expect([counted.status, counted.headers.get('content-range')]).toEqual([206, '0-0/3'])
      if (method === 'HEAD') expect(counted.text).toBe('')
      else expect(counted.json()).toEqual([{ id: 1 }])
      const page = await call(path, { method })
      expect([page.status, page.headers.get('content-range')]).toEqual([200, '0-0/*'])
    }
  })

  it('embeds through a junction, spreads and aggregates', async () => {
    expect((await call('films?select=title,people(name)&id=eq.1&people.order=name')).json()).toEqual([{ title: 'Solaris', people: [{ name: 'Anatoly' }, { name: 'Natalya' }] }])
    expect((await call('roles?select=part,...films(title)&part=eq.Writer')).json()).toEqual([{ part: 'Writer', title: 'Stalker' }])
    expect((await call('films?select=n:id.count(),year.max()')).json()).toEqual([{ n: 3, max: 1979 }])
  })

  it('leaves out nulls and gives a query plan when asked', async () => {
    expect((await call('films?id=eq.3', { headers: { accept: 'application/vnd.pgrst.array+json;nulls=stripped' } })).json()).toEqual([{ id: 3, title: 'Mirror' }])
    expect((await call('films', { headers: { accept: 'application/vnd.pgrst.plan+json' } })).json()[0].Plan).toBeDefined()
  })

  it('says what may be done with a table', async () => {
    const asked = await call('films', { method: 'OPTIONS', headers: { origin: 'http://a.test', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-client-info, apikey' } })
    expect([asked.status, asked.headers.get('access-control-allow-headers')]).toEqual([200, 'Authorization, x-client-info, apikey, Accept, Accept-Language, Content-Language'])
    const r = await call('films', { method: 'OPTIONS' })
    expect([r.status, r.headers.get('allow')]).toEqual([200, 'OPTIONS,GET,HEAD,POST,PUT,PATCH,DELETE'])
  })

  it('explains a wrong token as PostgREST does', async () => {
    const expired = await call('films', { headers: as({ role: 'anon', exp: now() - 60 }) })
    expect([expired.status, expired.json().code, expired.json().message]).toEqual([401, 'PGRST303', 'JWT expired'])
    const forged = await call('films', { headers: as({ role: 'service_role' }, 'some-other-secret-of-the-same-sort-of-length') })
    expect([forged.status, forged.json().code]).toEqual([401, 'PGRST301'])
    const empty = await call('films', { headers: { authorization: 'Bearer ' } })
    expect([empty.status, empty.json().message]).toEqual([401, 'Empty JWT is sent in Authorization header'])
  })

  it('takes on only roles granted to authenticator', async () => {
    expect((await call('rpc/whoami', { headers: as({ role: 'auditor' }) })).json()).toBe('auditor')
    for (const role of ['stranger', 'postgres', 'supabase_admin', 'authenticator']) {
      const r = await call('rpc/whoami', { headers: as({ role }) })
      expect([role, r.status, r.json().code]).toEqual([role, 403, '42501'])
    }
    const none = await call('rpc/whoami', { headers: as({ role: 'nobody"; reset role; --' }) })
    expect([none.status, none.json().code]).toEqual([401, '22023'])
  })

  it('lets SQL choose the status and headers of an error', async () => {
    const r = await call('rpc/teapot', { method: 'POST' })
    expect([r.status, r.headers.get('x-tea'), r.json().message]).toEqual([418, 'yes', 'short and stout'])
  })

  it('treats names and values as names and values', async () => {
    for (const evil of [`'; drop table roles; --`, `\\'; drop table roles; --`, `"; drop table roles; --`, '$$;$1', `%27`, 'a\0b', '"a\0b"']) {
      const v = encodeURIComponent(evil)
      const found = await call(`films?title=eq.${v}`)
      if (evil.includes('\0')) expect([found.status, found.json().code]).toEqual([400, '22021'])
      else expect(found.json()).toEqual([])
      expect((await call(`films?${v}=eq.1`)).status).toBeGreaterThanOrEqual(400)
      expect((await call(`films?select=${v}`)).status).toBeLessThan(500) // (PostgREST reads no further than the first character that can't be in a name)
      expect((await call(`films?order=${v}`)).status).toBeGreaterThanOrEqual(400)
      expect((await call(`films?select=id::${v}`)).status).toBeGreaterThanOrEqual(400)
      if (!evil.includes('\0')) expect((await call('films', { headers: { 'accept-profile': evil } })).status).toBe(406)
    }
    expect((await call('roles?select=part')).json()).toHaveLength(3)
  })

  it('sees settings made for authenticator', async () => {
    await b.db.exec(`alter role authenticator set pgrst.db_max_rows = '2'; notify pgrst, 'reload config'`)
    for (let i = 0; i < 40 && (await call('films')).json().length !== 2; i++) await Bun.sleep(25)
    expect((await call('films')).json()).toHaveLength(2)
    await b.db.exec(`alter role authenticator reset pgrst.db_max_rows; notify pgrst, 'reload config'`)
  })
})
