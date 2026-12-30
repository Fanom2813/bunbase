import { describe, expect, test } from 'bun:test'
import { createBackend } from '../src/index.js'
import { testEngine } from './helpers.js'

describe('the rest of a Supabase database', () => {
  test('roles, schemas and GoTrue/Storage bookkeeping exist', async () => {
    const b = await createBackend({ engine: await testEngine(), jwtSecret: 'x'.repeat(40) } as any)
    const q = async (s: string) => (await b.db.query(s)).rows as any[]
    const roles = (await q(`select rolname from pg_roles`)).map((r) => r.rolname)
    for (const r of ['pgbouncer', 'supabase_functions_admin', 'supabase_read_only_user', 'supabase_replication_admin']) expect(roles).toContain(r)
    const schemas = (await q(`select nspname from pg_namespace`)).map((r) => r.nspname)
    for (const s of ['graphql', 'graphql_public', 'supabase_functions', 'net', 'vault', 'cron']) expect(schemas).toContain(s)
    expect((await q(`select to_regclass('auth.instances') i, to_regclass('auth.schema_migrations') m, to_regclass('storage.migrations') s`))[0].i).toBeTruthy()
    await b.close?.()
  })

  test('a database webhook trigger queues an http request and records the hook', async () => {
    const b = await createBackend({ engine: await testEngine(), jwtSecret: 'x'.repeat(40) } as any)
    await b.db.exec(`create table public.todos (id int primary key, title text);
      create trigger hook after insert on public.todos for each row
        execute function supabase_functions.http_request('http://127.0.0.1:9/hook', 'POST', '{"Content-Type":"application/json"}', '{}', '1000');
      insert into public.todos values (1, 'a');`)
    const hooks = (await b.db.query(`select hook_name, request_id from supabase_functions.hooks`)).rows as any[]
    expect(hooks.length).toBe(1)
    expect(hooks[0].hook_name).toBe('hook')
    expect(hooks[0].request_id).toBeTruthy()
    await b.close?.()
  })

  test('storage SQL helpers run', async () => {
    const b = await createBackend({ engine: await testEngine(), jwtSecret: 'x'.repeat(40) } as any)
    await b.db.exec(`insert into storage.buckets (id, name) values ('b', 'b');
      insert into storage.objects (bucket_id, name, metadata) values ('b', 'a/x.txt', '{"size": 5}'), ('b', 'y.txt', '{"size": 7}')`)
    const size = (await b.db.query(`select * from storage.get_size_by_bucket()`)).rows as any[]
    expect(Number(size[0].size)).toBe(12)
    const found = (await b.db.query(`select name from storage.search('', 'b')`)).rows as any[]
    expect(found.map((r) => r.name).sort()).toEqual(['a', 'y.txt'])
    await b.close?.()
  })
})
