/** Many users read at once over shared connections: each sees only their own rows, also while tables change. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync } from 'node:fs'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { signJwt } from '../src/jwt.js'
import { createNativeEngine } from '../src/node/native/engine.js'
import type { DbEngine } from '../src/db/engine.js'

const SUPPORTED =
  (process.platform === 'darwin' || process.platform === 'linux') && (process.arch === 'arm64' || process.arch === 'x64')

describe.skipIf(!SUPPORTED)('user separation on the connection pool', () => {
  let engine: DbEngine
  let backend: BunbaseBackend
  const secret = 'x'.repeat(40)
  const uid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
  const get = async (path: string, token = backend.serviceRoleKey, headers: Record<string, string> = {}) => {
    const r = await backend.fetch(
      new Request(`http://x/rest/v1/${path}`, { headers: { apikey: backend.anonKey, authorization: `Bearer ${token}`, ...headers } })
    )
    return { status: r.status, body: await r.json() }
  }

  beforeAll(async () => {
    engine = await createNativeEngine({ dataDir: join(mkdtempSync(join(tmpdir(), 'tb-')), 'pg') })
    backend = await createBackend({ engine, jwtSecret: secret })
    await engine.exec(`
      create table notes (id int primary key, owner uuid, body text);
      alter table notes enable row level security;
      create policy own on notes using (owner = auth.uid());
      insert into notes select g, ('00000000-0000-0000-0000-' || lpad((g % 20)::text, 12, '0'))::uuid, 'n' || (g % 20) from generate_series(1, 400) g;
      create table shifting (id int primary key, val int, extra text);
      insert into shifting values (1, 10, 'e');
      grant all on all tables in schema public to anon, authenticated, service_role;
    `)
    backend.db.invalidateSchemaCache()
  })
  afterAll(() => backend?.close())

  it('never answers one user with the rows of another', async () => {
    const tokens = await Promise.all(
      Array.from({ length: 20 }, (_, n) => signJwt({ role: 'authenticated', sub: uid(n), exp: Math.floor(Date.now() / 1000) + 600 }, secret))
    )
    const bad = await Promise.all(
      Array.from({ length: 1500 }, async (_, i) => {
        if (i % 7 === 0) return (await get('notes?select=body&id=gt.0', backend.anonKey)).body.length !== 0
        if (i % 11 === 0) return (await get('notes?select=body&id=gt.0')).body.length !== 400
        const { body } = await get('notes?select=body&id=gt.0', tokens[i % 20])
        return body.length !== 20 || body.some((r: { body: string }) => r.body !== `n${i % 20}`)
      })
    )
    expect(bad.filter(Boolean)).toHaveLength(0)
    // The union contains exactly one note per user, spanning both branches.
    const filtered = 'notes?select=id,body&or=(id.eq.1,and(id.gt.1,id.lt.21))'
    await Promise.all(tokens.map(async (token, user) => {
      const r = await get(filtered, token)
      expect(r.status).toBe(200)
      expect(r.body).toEqual([{ id: user || 20, body: 'n' + user }])
    }))
    expect((await get(filtered, backend.anonKey)).body).toEqual([])
    expect((await get(filtered)).body).toHaveLength(20)
    await engine.exec('revoke select on notes from authenticated')
    expect((await get(filtered, tokens[1])).body.code).toBe('42501')
    expect((await get('notes?select=body&id=gt.0', tokens[1])).body.code).toBe('42501')
    await engine.exec(`grant select on notes to authenticated; drop policy own on notes; create policy none on notes using (false)`)
    expect((await get('notes?select=body&id=gt.0', tokens[1])).body).toEqual([])
  })

  it('keeps concurrent inserts, updates and deletes inside each owner policy', async () => {
    await engine.exec(`
      create table drafts (id int primary key, owner uuid default auth.uid(), title text);
      alter table drafts enable row level security;
      create policy own on drafts using (owner = auth.uid()) with check (owner = auth.uid());
      grant select, insert, update, delete on drafts to authenticated;
    `)
    backend.db.invalidateSchemaCache()
    const tokens = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      signJwt({ role: 'authenticated', sub: uid(i), exp: Math.floor(Date.now() / 1000) + 600 }, secret)
    ))
    const write = async (token: string, method: string, id: number, data?: object) => {
      const path = method === 'POST' ? 'drafts' : 'drafts?id=eq.' + id
      const r = await backend.fetch(new Request('http://x/rest/v1/' + path, {
        method, headers: { apikey: backend.anonKey, authorization: 'Bearer ' + token, 'content-type': 'application/json', prefer: 'return=representation' },
        body: data && JSON.stringify(data),
      }))
      return { status: r.status, body: await r.json() }
    }
    await Promise.all(tokens.map(async (token, id) => {
      const created = await write(token, 'POST', id, { id, title: 'draft' })
      expect(created).toEqual({ status: 201, body: [{ id, owner: uid(id), title: 'draft' }] })
    }))
    await Promise.all(tokens.map(async (token, id) => {
      const other = (id + 1) % tokens.length
      expect(await write(token, 'PATCH', other, { title: 'changed' })).toEqual({ status: 200, body: [] })
      expect(await write(token, 'DELETE', other)).toEqual({ status: 200, body: [] })
      const denied = await write(token, 'PATCH', id, { owner: uid(other) })
      expect([denied.status, denied.body.code]).toEqual([403, '42501'])
      expect((await get('drafts', token)).body).toEqual([{ id, owner: uid(id), title: 'draft' }])
    }))
    await Promise.all(tokens.map(async (token, id) => {
      const expected = { status: 200, body: [{ id, owner: uid(id), title: 'final' }] }
      expect(await write(token, 'PATCH', id, { title: 'final' })).toEqual(expected)
      expect(await write(token, 'DELETE', id)).toEqual(expected)
    }))
    expect((await get('drafts')).body).toEqual([])
  })

  it('applies child row policies and column grants to plain and aliased embeds for every caller', async () => {
    await engine.exec(`
      create table folders (id int primary key);
      create table entries (id int primary key, folder_id int references folders, owner uuid, title text, private_text text);
      insert into folders values (1);
      insert into entries values (1, 1, '${uid(1)}', 'first', 'hidden'), (2, 1, '${uid(2)}', 'second', 'hidden');
      alter table entries enable row level security;
      create policy own on entries for select using (owner = auth.uid());
      grant select on folders to anon, authenticated;
      revoke all on entries from public, anon, authenticated;
      grant select (id, folder_id, title) on entries to anon, authenticated;
    `)
    backend.db.invalidateSchemaCache()
    const tokens = [backend.anonKey, ...await Promise.all([1, 2].map(n =>
      signJwt({ role: 'authenticated', sub: uid(n), exp: Math.floor(Date.now() / 1000) + 600 }, secret)
    ))]
    const path = 'folders?select=id,items:entries(label:title)'
    const plain = 'folders?select=id,entries(title)'
    await Promise.all(Array.from({ length: 90 }, async (_, i) => {
      const user = i % tokens.length
      const r = await get(path, tokens[user])
      expect(r.status).toBe(200)
      const title = user === 1 ? 'first' : 'second'
      expect(r.body).toEqual([{ id: 1, items: user ? [{ label: title }] : [] }])
      const direct = await get(plain, tokens[user])
      expect(direct.status).toBe(200)
      expect(direct.body).toEqual([{ id: 1, entries: user ? [{ title }] : [] }])
    }))
    const denied = await get('folders?select=id,items:entries(label:private_text)', tokens[1])
    expect(denied.body.code).toBe('42501')
    expect((await get('folders?select=id,entries(private_text)', tokens[1])).body.code).toBe('42501')
    await engine.exec('revoke select (title) on entries from authenticated')
    expect((await get(path, tokens[1])).body.code).toBe('42501')
    expect((await get(plain, tokens[1])).body.code).toBe('42501')
  })

  it("does not keep one user's id when a policy's function is wrongly marked immutable", async () => {
    await engine.exec(`
      create function me() returns uuid language sql immutable as $$ select nullif(current_setting('request.jwt.claims', true)::json->>'sub', '')::uuid $$;
      create function me_plpgsql() returns uuid language plpgsql immutable as $$ begin return (current_setting('request.jwt.claims', true)::json->>'sub')::uuid; end $$;
      create table diary (id int primary key, owner uuid); create table diary2 (id int primary key, owner uuid);
      insert into diary select g, ('00000000-0000-0000-0000-' || lpad(g::text, 12, '0'))::uuid from generate_series(1, 5) g;
      insert into diary2 select * from diary;
      alter table diary enable row level security; alter table diary2 enable row level security;
      create policy own on diary using (owner = me()); create policy own on diary2 using (owner = me_plpgsql());
      grant select on diary, diary2 to authenticated;
    `)
    backend.db.invalidateSchemaCache()
    const tokens = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => signJwt({ role: 'authenticated', sub: uid(n), exp: Math.floor(Date.now() / 1000) + 600 }, secret))
    )
    // Prepared statements leaked here twice, and differently with and without a filter.
    for (const read of ['diary?select=id&id=gt.0', 'diary2?select=id&id=gt.0', 'diary?select=id', 'diary2?select=id']) {
      const wrong: unknown[] = []
      for (let n = 0; n < 5; n++)
        await Promise.all(
          Array.from({ length: 100 }, async () => {
            const { body } = await get(read, tokens[n])
            if (!Bun.deepEquals(body, [{ id: n + 1 }])) wrong.push({ read, user: n + 1, body })
          })
        )
      expect(wrong.slice(0, 2)).toEqual([])
    }
  })

  it('keeps working while the table changes under load', async () => {
    let stop = false
    const failures: unknown[] = []
    const readers = Array.from({ length: 24 }, async () => {
      while (!stop) {
        const r = await get('shifting?select=id,val&val=eq.10')
        if (r.status !== 200 || r.body[0]?.id !== 1) failures.push(r)
      }
    })
    for (const change of [
      'alter column val type text', 'alter column val type int using val::int', 'add column more int', 'alter column val type numeric', 'drop column more',
    ]) {
      await Bun.sleep(60)
      await engine.exec(`alter table shifting ${change}`)
    }
    await Bun.sleep(60)
    stop = true
    await Promise.all(readers)
    expect(failures).toEqual([])
    expect((await get('shifting?select=*&id=eq.1')).body).toEqual([{ id: 1, val: 10, extra: 'e' }])
    await engine.exec('alter table shifting add column fresh int default 7')
    backend.db.invalidateSchemaCache()
    expect((await get('shifting?select=*&id=eq.1')).body).toEqual([{ id: 1, val: 10, extra: 'e', fresh: 7 }])
  })

  it('opens no more connections than the pool size', async () => {
    await Promise.all(Array.from({ length: 100 }, (_, i) => Promise.all([get(`shifting?id=eq.${i}`), engine.query('select 1')])))
    const { rows } = await engine.query(`select count(*)::int as n from pg_stat_activity where backend_type = 'client backend'`)
    expect(rows[0].n).toBeLessThanOrEqual(11) // 10, and the one that listens for changes
  })
})
