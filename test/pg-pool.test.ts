/** The pool must behave like a private connection per request: nothing carries over, nothing is shared. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { attachNativeEngine, createNativeEngine } from '../src/node/native/engine.js'
import { signJwt } from '../src/jwt.js'
import type { DbEngine } from '../src/db/engine.js'

const SUPPORTED =
  (process.platform === 'darwin' || process.platform === 'linux') && (process.arch === 'arm64' || process.arch === 'x64')

describe.skipIf(!SUPPORTED)('Postgres connection pool', () => {
  const root = mkdtempSync(join(tmpdir(), 'bunbase-test-pool-'))
  const dataDir = join(root, 'pgdata')
  let engine: DbEngine
  let backend: BunbaseBackend
  const uid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
  const as = <T>(n: number, fn: Parameters<typeof backend.db.withContext<T>>[1]) =>
    backend.db.withContext<T>({ role: 'authenticated', claims: { sub: uid(n), role: 'authenticated' } }, fn)
  /** Use every connection at once and report what each one sees. */
  const onAll = async (sql: string) =>
    (await Promise.all(Array.from({ length: 30 }, () => engine.query(`select pg_sleep(0.02), ${sql}`)))).map((r) => r.rows[0])

  beforeAll(async () => {
    engine = await createNativeEngine({ dataDir })
    backend = await createBackend({ engine, jwtSecret: 'x'.repeat(40), vaultKey: "it's a key" })
    await engine.exec(`
      create table notes (id int generated always as identity, owner uuid default auth.uid(), body text);
      alter table notes enable row level security;
      create policy own on notes using (owner = auth.uid()) with check (owner = auth.uid());
      grant all on notes to authenticated;
      create table stock (id int primary key, n int check (n >= 0));
      insert into stock values (1, 50);
    `)
  })
  afterAll(async () => {
    await backend?.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('runs transactions side by side', async () => {
    const started = performance.now()
    await Promise.all(Array.from({ length: 5 }, (_, i) => as(i, (q) => q('select pg_sleep(0.3)'))))
    expect(performance.now() - started).toBeLessThan(1000) // one after another: 1500 ms
  })

  it('keeps every user to their own rows under load', async () => {
    const seen = await Promise.all(
      Array.from({ length: 300 }, (_, i) => {
        const n = i % 25
        return as(n, async (q) => {
          await q('insert into notes (body) values ($1)', [`by ${n}`])
          const mine = await q<{ body: string; me: string; role: string }>(
            'select body, auth.uid()::text as me, current_user::text as role from notes'
          )
          return mine.rows.every((r) => r.body === `by ${n}` && r.me === uid(n) && r.role === 'authenticated')
        })
      })
    )
    expect(seen.every(Boolean)).toBe(true)
    for (const r of await onAll(`current_user::text as u, coalesce(current_setting('request.jwt.claims', true), '') as c`))
      expect(r).toMatchObject({ u: 'postgres', c: '' })
  })

  it('leaves nothing behind when a request fails', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 40 }, (_, i) =>
        as(i, async (q) => {
          await q(`insert into notes (body) values ('doomed')`)
          await q('select 1/0')
        })
      )
    )
    for (const r of results) expect(r).toMatchObject({ status: 'rejected', reason: { code: '22012' } })
    expect((await engine.query(`select 1 from notes where body = 'doomed'`)).rows).toEqual([])
    for (const r of await onAll('current_user::text as u')) expect(r.u).toBe('postgres')
  })

  it('wipes settings, roles, temp tables and open transactions left by scripts', async () => {
    const reset = { reset: true }
    await engine.exec(`set session_replication_role = 'replica'; create temp table leftover (i int)`)
    await engine.execMany!(`begin; set role anon; select 1`)
    await engine.query(`set search_path to ''`, undefined, reset)
    await engine.query('begin', undefined, reset)
    await engine.transaction((tx) => tx.exec(`set role anon; set search_path to ''`))
    await backend.db.withContext({ role: 'authenticated', claims: null }, (q) => q(`set statement_timeout = 1`), reset)
    for (const r of await onAll(`current_user::text as u, current_setting('session_replication_role') as rep,
        current_setting('search_path') as path, current_setting('statement_timeout') as t, to_regclass('pg_temp.leftover') as tmp`))
      expect(r).toMatchObject({ u: 'postgres', rep: 'origin', path: '"$user", public, extensions', t: '0', tmp: null })
    const open = await engine.query(`select 1 from pg_stat_activity where state like 'idle in transaction%'`)
    expect(open.rows).toEqual([])
  })

  it('gives the vault key to every connection, also after a wipe', async () => {
    await engine.exec('select 1')
    for (const r of await onAll(`current_setting('app.settings.vault_key') as k`)) expect(r.k).toBe("it's a key")
  })

  it('refuses queries sent after their transaction ended', async () => {
    let late!: () => Promise<unknown>
    await as(1, async (q) => {
      late = () => q('select current_user')
    })
    await expect(late()).rejects.toThrow('already ended')
  })

  it('does not oversell when 200 buyers race for 50 items', async () => {
    const sold = await Promise.all(
      Array.from({ length: 200 }, () =>
        engine.transaction((tx) => tx.query('update stock set n = n - 1 where id = 1 and n > 0 returning n'))
      )
    )
    expect(sold.filter((r) => r.rows.length === 1)).toHaveLength(50)
    expect((await engine.query('select n from stock')).rows).toEqual([{ n: 0 }])
  })

  it('adds the live-changes trigger once when many subscribe together', async () => {
    await Promise.all(Array.from({ length: 12 }, () => backend.db.ensureCdcTrigger('public', 'stock')))
    expect((await engine.query(`select 1 from pg_trigger where tgname = 'bunbase_cdc' and tgrelid = 'stock'::regclass`)).rows).toHaveLength(1)
  })

  it('delivers live changes in commit order, each user only their own, however long the checks take', async () => {
    await engine.exec(`
      create table feed (id int primary key, owner uuid);
      alter table feed enable row level security;
      -- early rows take longest to check, so a careless fan-out delivers them last
      create policy own on feed for select using (owner = auth.uid() and pg_sleep(0.06 / id) is not null);
      grant select on feed to authenticated;
    `)
    await backend.db.ensureCdcTrigger('public', 'feed')
    const secret = 'x'.repeat(40)
    const clients = await Promise.all(
      [1, 1, 2].map(async (n) => {
        const got: number[] = []
        let ready!: () => void
        const joined = new Promise<void>((r) => (ready = r))
        const conn = backend.realtime.connect({
          send: (d) => {
            const m = JSON.parse(String(d))
            if (m.event === 'postgres_changes') got.push(m.payload.data.record.id)
            if (m.event === 'system') ready()
          },
          close: () => {},
        })
        const access_token = await signJwt({ role: 'authenticated', sub: uid(n), exp: Math.floor(Date.now() / 1000) + 600 }, secret)
        conn.onMessage(JSON.stringify({
          topic: 'realtime:feed', event: 'phx_join', ref: '1',
          payload: { access_token, config: { postgres_changes: [{ event: '*', schema: 'public', table: 'feed' }] } },
        }))
        await joined
        return { got, conn }
      })
    )
    for (let id = 1; id <= 12; id++) await engine.query('insert into feed values ($1, $2)', [id, uid(id % 2 ? 1 : 2)])
    const until = Date.now() + 5000
    while (clients.some((c) => c.got.length < 6) && Date.now() < until) await Bun.sleep(20)
    await Bun.sleep(100) // anything delivered twice or to the wrong user would arrive now
    clients.forEach((c) => c.conn.onClose())
    expect(clients.map((c) => c.got)).toEqual([[1, 3, 5, 7, 9, 11], [1, 3, 5, 7, 9, 11], [2, 4, 6, 8, 10, 12]])
  })

  it('decodes values and reports errors as before', async () => {
    const { rows } = await engine.query(
      `select 9::int8 as i8, 9007199254740993 as big, '2026-01-02'::date as d, '\\x01'::bytea as b, '{1,2}'::int[] as ai,
              '{1,2}'::int8[] as ai8, 0.1::float4 as f, 1.10::numeric as n, $1::jsonb as j, $2::text[] as a, $3::text as nul`,
      [{ k: ['é'] }, ['a "b"', null], null]
    )
    expect(rows[0]).toEqual({
      i8: 9, big: '9007199254740993', d: '2026-01-02', b: '\\x01', ai: [1, 2], ai8: [1, 2],
      f: 0.1, n: '1.10', j: { k: ['é'] }, a: ['a "b"', null], nul: null,
    })
    await expect(engine.query('insert into stock values (1, 1)')).rejects.toMatchObject({ code: '23505', detail: expect.stringContaining('already exists') })
    await expect(engine.query('select 1; select 2')).rejects.toMatchObject({ code: '42601' })
    expect(await engine.execMany!(`select 1 as a; select 2 as b where false; insert into stock values (2, 1), (3, 1)`)).toEqual([
      { rows: [{ a: 1 }], affectedRows: 1 },
      { rows: [], affectedRows: 0 },
      { rows: [], affectedRows: 2 },
    ])
  })

  it('closes unused connections, and does not open them for a background check', async () => {
    const watcher = (await attachNativeEngine(dataDir))!
    const others = async () =>
      (await watcher.query<{ n: number }>(`select count(*)::int as n from pg_stat_activity
         where backend_type = 'client backend' and query not ilike 'listen%' and query not like '%count(*)::int as n from pg_stat_activity%'`)).rows[0].n
    const until = async (ok: (n: number) => boolean, ms: number) => {
      let n = await others()
      for (const end = Date.now() + ms; !ok(n) && Date.now() < end; n = await others()) await Bun.sleep(100)
      return n
    }
    try {
      await engine.query('select 1')
      expect(await others()).toBeGreaterThan(1)
      // the watcher's own second connection may count until it is closed too
      expect(await until((n) => n === 0, 9000)).toBe(0)
      await engine.query('select 1', undefined, { background: true })
      expect(await others()).toBe(1)
      expect(await until((n) => n === 0, 4000)).toBe(0)
      expect((await engine.query('select 1 as x')).rows).toEqual([{ x: 1 }])
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('recovers, notifications included, when Postgres drops every connection', async () => {
    const got: string[] = []
    const stop = await engine.listen('ping', (p) => got.push(p))
    const killer = (await attachNativeEngine(dataDir))!
    await killer.query(`select pg_terminate_backend(pid) from pg_stat_activity where backend_type = 'client backend' and pid <> pg_backend_pid()`)
    await killer.close()
    const until = Date.now() + 10_000
    while (got.length === 0 && Date.now() < until) {
      await engine.query(`select pg_notify('ping', 'back')`).catch(() => {})
      await Bun.sleep(100)
    }
    stop()
    expect(got[0]).toBe('back')
    expect(await Promise.all(Array.from({ length: 20 }, () => engine.query('select 1 as x')))).toHaveLength(20)
  })
})
