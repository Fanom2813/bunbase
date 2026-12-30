/** What a new Supabase project allows and refuses before anyone sets anything, and that older Bunbase projects keep what they had. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withProjectDefaults } from '../src/auth/settings.js'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import type { BackendConfig } from '../src/types.js'
import { testEngine } from './helpers.js'

const native = process.env.BUNBASE_TEST_ENGINE === 'native'
const caller = (b: () => BunbaseBackend) => async (method: string, path: string, key: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await b().fetch(new Request(`http://localhost:54321${path}`, {
    method, headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  }))
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const MIGRATION = `
  create table many (id int primary key, v int);
  insert into many select g, 0 from generate_series(1, 1200) g;
  create function timeout() returns text language sql as $$ select current_setting('statement_timeout') || ' ' || current_setting('lock_timeout') $$;
  create function own_timeout() returns text language sql set statement_timeout = '20s' as $$ select current_setting('statement_timeout') $$;
  create function slow() returns void language sql as $$ select pg_sleep(5) $$;
  create function enqueue(q text) returns bigint language sql as $$ select pgmq.send(q, '{"n":1}') $$;
  create function dequeue(q text) returns bigint language sql as $$ select count(*) from pgmq.read(q, 0, 10) $$;
  select pgmq.create('jobs');
`

describe('a new project', () => {
  let b: BunbaseBackend
  const call = caller(() => b)
  beforeAll(async () => { b = await createBackend({ engine: await testEngine(), migrations: [{ name: '1', sql: MIGRATION }], log: () => {} }) })
  afterAll(() => b.close())

  it('gives at most 1000 rows', async () => {
    expect((await call('GET', '/rest/v1/many?select=id', b.serviceRoleKey)).body).toHaveLength(1000)
  })

  it('refuses to change or delete a whole table by accident', async () => {
    expect(await call('DELETE', '/rest/v1/many', b.serviceRoleKey)).toEqual({ status: 400, body: { code: '21000', details: null, hint: null, message: 'DELETE requires a WHERE clause' } })
    expect((await call('PATCH', '/rest/v1/many', b.anonKey, { v: 1 })).body.message).toBe('UPDATE requires a WHERE clause')
    expect((await call('PATCH', '/rest/v1/many', b.anonKey, {})).status).toBe(204) // nothing to change
    expect((await call('PATCH', '/rest/v1/many?id=eq.1', b.anonKey, { v: 1 })).status).toBe(204)
    expect((await call('DELETE', '/rest/v1/many?id=gt.1100', b.anonKey)).status).toBe(204)
    expect((await b.db.query('select count(*)::int as n, sum(v)::int as v from many')).rows).toEqual([{ n: 1100, v: 1 }])
  })

  it('limits how long a query may take', async () => {
    const limit = async (key: string, f = 'timeout') => (await call('POST', `/rest/v1/rpc/${f}`, key, {})).body
    expect(await limit(b.anonKey)).toBe('3s 8s')
    expect(await limit(b.serviceRoleKey)).toBe('8s 8s')
    expect(await limit(b.anonKey, 'own_timeout')).toBe('20s')
    expect((await b.db.query(`select current_setting('statement_timeout') as t`)).rows).toEqual([{ t: '0' }]) // migrations have none
    // (the wasm engine has no clock to stop a query with)
    if (native) expect((await call('POST', '/rest/v1/rpc/slow', b.anonKey, {})).body.code).toBe('57014')
  }, 15_000)

  it('has anonymous sign-ins and query plans off', async () => {
    expect((await call('POST', '/auth/v1/signup', b.anonKey, {})).body.error_code).toBe('anonymous_provider_disabled')
    expect((await call('GET', '/rest/v1/many?limit=1', b.anonKey, undefined, { accept: 'application/vnd.pgrst.plan+json' })).status).toBe(406)
  })

  it('keeps users out of queues until a grant, and then to what policies allow', async () => {
    const as = (f: string, q: string, key = b.anonKey) => call('POST', `/rest/v1/rpc/${f}`, key, { q })
    expect((await as('enqueue', 'jobs')).body.message).toBe('permission denied for schema pgmq')
    expect((await as('enqueue', 'jobs', b.serviceRoleKey)).body).toBe(1)
    expect((await as('enqueue', 'made_by_server', b.serviceRoleKey)).body).toBe(1)
    await b.db.exec('grant usage on schema pgmq to anon; grant select, insert, update on pgmq.q_jobs to anon; alter table pgmq.q_jobs enable row level security')
    expect((await as('dequeue', 'jobs')).body).toBe(0)
    expect((await as('enqueue', 'jobs')).body.code).toBe('42501')
    expect((await as('enqueue', 'made_up')).body.code).toBe('42501')
    await b.db.exec('create policy all_of_it on pgmq.q_jobs to anon using (true) with check (true)')
    expect((await as('enqueue', 'jobs')).status).toBe(200)
    expect((await as('dequeue', 'jobs')).body).toBe(2)
  })

  it('lets no user empty the realtime messages', async () => {
    const can = (p: string) => `has_table_privilege('authenticated', 'realtime.messages', '${p}') as ${p}`
    expect((await b.db.query(`select ${['select', 'insert', 'update', 'delete', 'truncate'].map(can).join(', ')}`)).rows).toEqual([{ select: true, insert: true, update: true, delete: false, truncate: false }])
  })

  it('needs no setting on a role to be careful, as on a server where Bunbase may not change roles', async () => {
    await b.db.exec('alter role authenticator reset all')
    b.db.invalidateSchemaCache()
    expect((await call('DELETE', '/rest/v1/many', b.anonKey)).body.code).toBe('21000')
    expect((await call('GET', '/rest/v1/many?limit=1', b.anonKey, undefined, { accept: 'application/vnd.pgrst.plan+json' })).status).toBe(406)
    expect((await withProjectDefaults(b.db)).anonymousUsers).toBe(false)
    await b.db.exec(`alter role authenticator set statement_timeout = '8s'; alter role authenticator set lock_timeout = '8s'`)
  })

  it('changes its limits the way Supabase documents', async () => {
    await b.db.exec(`alter role anon set statement_timeout = '10s'; alter role authenticator set safeupdate.enabled = '0'; alter role authenticator set pgrst.db_plan_enabled = 'true'`)
    b.db.invalidateSchemaCache()
    expect((await call('POST', '/rest/v1/rpc/timeout', b.anonKey, {})).body).toBe('10s 8s')
    expect((await call('GET', '/rest/v1/many?limit=1', b.anonKey, undefined, { accept: 'application/vnd.pgrst.plan+json' })).status).toBe(200)
    expect((await call('DELETE', '/rest/v1/many', b.anonKey)).status).toBe(204)
  })
})

describe('what config.toml says', () => {
  it('goes before the defaults', async () => {
    const b = await createBackend({
      engine: await testEngine(), migrations: [{ name: '1', sql: MIGRATION }], maxRows: 1150, authSettings: { anonymousUsers: true }, autoExposeNewTables: false, log: () => {},
    } as BackendConfig)
    try {
      const call = caller(() => b)
      expect((await call('POST', '/auth/v1/signup', b.anonKey, {})).status).toBe(200)
      expect((await call('GET', '/rest/v1/many', b.anonKey)).body.code).toBe('42501') // auto_expose_new_tables = false
      await b.db.exec('grant select on many to anon')
      expect((await call('POST', '/rest/v1/rpc/timeout', b.anonKey, {})).status).toBe(200) // functions stay open, as on Supabase
      expect((await call('GET', '/rest/v1/many', b.anonKey)).body).toHaveLength(1150)
    } finally { await b.close() }
  }, 60_000)
})

/** What a project made before these defaults looks like. */
const OLD_PROJECT = `
  alter role anon reset statement_timeout; alter role authenticated reset statement_timeout;
  alter role authenticator reset all;
  drop table bunbase.supabase_defaults;
  grant usage on schema pgmq to anon, authenticated;
  grant all on realtime.messages to anon, authenticated;
  do $$ declare f regprocedure; begin
    for f in select oid from pg_proc where pronamespace = 'pgmq'::regnamespace loop execute format('alter function %s security definer', f); end loop;
  end $$;`

describe('a project from before', () => {
  it('works as it did', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'defaults-upgrade-'))
    const start = async (): Promise<BunbaseBackend> => {
      const config = { migrations: [{ name: '1', sql: MIGRATION }], log: () => {} }
      if (!native) return createBackend({ ...config, dataDir: join(dir, 'pg') })
      const { createNativeEngine } = await import('../src/node/native/engine.js')
      return createBackend({ ...config, engine: await createNativeEngine({ dataDir: join(dir, 'pg') }) })
    }
    let b = await start()
    const call = caller(() => b)
    try {
      await b.db.exec(OLD_PROJECT)
      await b.close()
      b = await start()
      await b.close()
      b = await start() // and again: the second start must not take it for a new one
      expect((await call('GET', '/rest/v1/many?select=id', b.anonKey)).body).toHaveLength(1200)
      expect((await call('POST', '/rest/v1/rpc/timeout', b.anonKey, {})).body).toBe('0 0')
      expect((await call('POST', '/auth/v1/signup', b.anonKey, {})).status).toBe(200)
      expect((await call('POST', '/rest/v1/rpc/enqueue', b.anonKey, { q: 'jobs' })).body).toBe(1)
      expect((await call('DELETE', '/rest/v1/many', b.anonKey)).status).toBe(204)
      expect((await b.db.query(`select has_table_privilege('anon', 'realtime.messages', 'truncate') as t`)).rows).toEqual([{ t: false }])
    } finally {
      await b.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 90_000)
})
