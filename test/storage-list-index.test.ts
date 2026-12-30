import { afterAll, beforeAll, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { signJwt } from '../src/jwt.js'
import { startsWith } from '../src/storage/objects.js'
import { testEngine } from './helpers.js'

/** Folders are found by an index on the lower-case name; what a listing shows must be what `ilike` alone would show. */
let backend: BunbaseBackend
const secret = 'x'.repeat(40)
const names = ['Dir/a.txt', 'dir/B.txt', 'DIR/sub/c', 'dir2/x', 'di/x', 'a_b/1', 'aXb/2', '100%/p', '100x/q', 'back\\slash/r', 'ÉCOLE/s', 'école/t', 'straße/u', 'STRASSE/v', 'İx/w', 'root.txt', '日本/z']
const list = async (path: string, body: object, token = backend.serviceRoleKey) => {
  const r = await backend.fetch(new Request(`http://x/storage/v1/object/${path}/b`, { method: 'POST', headers: { apikey: backend.anonKey, authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }))
  return (await r.json()) as any
}
beforeAll(async () => {
  backend = await createBackend({ engine: await testEngine(), jwtSecret: secret })
  await backend.db.query(`insert into storage.buckets (id, name) values ('b', 'b')`)
  for (const n of names) await backend.db.query(`insert into storage.objects (bucket_id, name, version) values ('b', $1, gen_random_uuid()::text)`, [n])
  await backend.db.exec(`create policy own on storage.objects for select to authenticated using (name like 'dir/%')`)
}, 60_000)
afterAll(() => backend.close())

it('lists what ilike finds, whatever the case or the characters', async () => {
  for (const prefix of ['dir', 'DIR', 'a_b', '100%', 'back\\slash', 'école', 'ÉCOLE', 'straße', 'STRASSE', 'i̇x', 'İx', '日本', 'none']) {
    const like = `${prefix.replace(/[\\%_]/g, '\\$&')}/%`
    const { rows } = await backend.db.query<{ n: number }>(`select count(distinct split_part(substr(name, $2::int), '/', 1))::int as n from storage.objects where bucket_id = 'b' and name ilike $1`, [like, prefix.length + 2])
    expect([prefix, (await list('list', { prefix })).length]).toEqual([prefix, rows[0].n])
  }
  expect((await list('list', { prefix: 'dir' })).map((o: any) => o.name)).toEqual(expect.arrayContaining(['sub', 'a.txt', 'B.txt']))
  expect((await list('list', { prefix: 'dir', search: 'b' })).map((o: any) => o.name)).toEqual(['B.txt'])
  expect(await list('list', {})).toHaveLength(new Set(names.map((n) => n.split('/')[0])).size)
})
it('minds the case in the second version of the listing', async () => {
  expect((await list('list-v2', { prefix: 'dir/' })).objects.map((o: any) => o.name)).toEqual(['dir/B.txt'])
})
it('still shows a user only what the policy lets them see', async () => {
  const token = await signJwt({ role: 'authenticated', sub: '00000000-0000-4000-8000-000000000001', exp: Math.floor(Date.now() / 1000) + 600 }, secret)
  expect((await list('list', { prefix: 'dir' }, token)).map((o: any) => o.name)).toEqual(['B.txt'])
  expect(await list('list', { prefix: 'dir2' }, token)).toEqual([])
})
it('can use the index for a user under a policy, too', async () => {
  const plan = await backend.db.withContext({ role: 'authenticated', claims: null }, async (q) => {
    await q('set local enable_seqscan = off', [])
    return q(`explain select id from storage.objects o where bucket_id = 'b' and archived_at is null and ${startsWith('storage.fold_case(o.name)', "storage.fold_case('Dir/')")}`, [])
  })
  expect(plan.rows.map((r) => Object.values(r as object)[0]).join('\n')).toMatch(/Index Cond: .*fold_case\(name\).* >= 'dir\/'/)
})

it('lists awkward names, times and metadata exactly', async () => {
  const b = await createBackend({ engine: await testEngine() })
  try {
    const name = 'a "x" é\\ \u0001\u0002\n日本.txt'
    await b.db.query(`insert into storage.buckets (id, name) values ('odd', 'odd')`)
    await b.db.query(
      `insert into storage.objects (bucket_id, name, owner, metadata, created_at, updated_at, last_accessed_at) values
         ('odd', $1, null, $2::jsonb, '2026-01-02 03:04:05.6+00', '2026-01-02 03:04:05+00', null),
         ('odd', 'dir/z.bin', '00000000-0000-4000-8000-000000000001', null, '2026-01-02 03:04:05.123999+03', '2026-01-02 03:04:05+00', '2026-01-02 03:04:05+00')`,
      [name, JSON.stringify({ k: 'a\u0001b"\u0002', size: 5 })]
    )
    const list = async (body: object) => {
      const headers = { apikey: b.serviceRoleKey, authorization: `Bearer ${b.serviceRoleKey}`, 'content-type': 'application/json' }
      const r = await b.fetch(new Request('http://x/storage/v1/object/list/odd', { method: 'POST', headers, body: JSON.stringify(body) }))
      return ((await r.json()) as Record<string, unknown>[]).map(({ id, ...rest }) => ({ ...rest, hasId: id !== null }))
    }
    expect(await list({})).toEqual([
      { name: 'dir', hasId: false, updated_at: null, created_at: null, last_accessed_at: null, metadata: null },
      { name, bucket_id: 'odd', owner: '', hasId: true, updated_at: '2026-01-02T03:04:05.000Z', created_at: '2026-01-02T03:04:05.600Z', last_accessed_at: null, metadata: { k: 'a\u0001b"\u0002', size: 5 } },
    ])
    expect(await list({ prefix: 'dir' })).toEqual([
      { name: 'z.bin', bucket_id: 'odd', owner: '00000000-0000-4000-8000-000000000001', hasId: true, updated_at: '2026-01-02T03:04:05.000Z', created_at: '2026-01-02T00:04:05.123Z', last_accessed_at: '2026-01-02T03:04:05.000Z', metadata: {} },
    ])
    expect(await list({ prefix: 'nothing' })).toEqual([])
  } finally {
    await b.close()
  }
})
