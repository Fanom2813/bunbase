import { it, expect } from 'bun:test'
import { createBackend } from '../src/index.js'
import { testEngine } from './helpers.js'
it('serves an OpenAPI root and Preference-Applied', async () => {
  const b = await createBackend({ engine: await testEngine(), migrations: [{ name: '1', sql: 'create table oa (id serial primary key, v text not null); grant select on oa to anon; create table oa_secret (id int primary key); revoke all on oa_secret from anon, authenticated;' }] })
  const r = await b.fetch(new Request('http://x/rest/v1/', { headers: { apikey: b.serviceRoleKey } }))
  expect(r.headers.get('content-type')).toContain('application/openapi+json')
  const doc = (await r.json()) as any
  expect(doc.swagger).toBe('2.0'); expect(doc.definitions.oa.required).toEqual(['id', 'v']); expect(doc.paths['/oa'].get).toBeDefined()
  expect(doc.definitions.oa_secret).toBeDefined() // service_role sees everything
  expect(doc.definitions.oa.properties.id.default).toBeUndefined() // (a call isn't JSON, so PostgREST leaves it out)
  // for the secret key alone, as at Supabase's gateway
  for (const headers of [{ apikey: b.anonKey }, {}] as Record<string, string>[]) expect((await b.fetch(new Request('http://x/rest/v1/', { headers }))).status).toBe(403)
  // who the call acts as still decides what the description shows
  const a = (await (await b.fetch(new Request('http://x/rest/v1/', { headers: { apikey: b.serviceRoleKey, authorization: `Bearer ${b.anonKey}` } }))).json()) as any
  expect(a.definitions.oa).toBeDefined(); expect(a.definitions.oa_secret).toBeUndefined(); expect(a.paths['/oa_secret']).toBeUndefined()
  const p = await b.fetch(new Request('http://x/rest/v1/oa', { method: 'POST', headers: { apikey: b.serviceRoleKey, 'content-type': 'application/json', prefer: 'return=minimal, foo=bar' }, body: '{"v":"a"}' }))
  expect(p.status).toBe(201); expect(p.headers.get('preference-applied')).toBe('return=minimal')
  await b.close()
})
it('describes enums and lengths, also behind a domain', async () => {
  const b = await createBackend({
    engine: await testEngine(),
    migrations: [{
      name: '1',
      sql: `create type mood as enum ('sad', 'happy'); alter type mood add value 'ok' before 'happy'; create domain feeling as mood; create domain code as varchar(7);
            create table odd (id int primary key, a mood, b feeling, c code, d varchar(9), e varchar, f char(3), g bit(4), h text)`,
    }],
  })
  const doc = (await (await b.fetch(new Request('http://x/rest/v1/', { headers: { apikey: b.serviceRoleKey } }))).json()) as any
  const props = doc.definitions.odd.properties
  for (const c of ['a', 'b']) expect(props[c].enum).toEqual(['sad', 'ok', 'happy'])
  expect(['c', 'd', 'e', 'f', 'g', 'h'].map((c) => props[c].maxLength)).toEqual([7, 9, undefined, 3, 4, undefined])
  expect(props.h.enum).toBeUndefined()
  await b.close()
})
