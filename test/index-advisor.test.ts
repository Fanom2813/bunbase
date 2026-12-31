import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { testEngine } from './helpers.js'

/** Supabase's index_advisor, the way Studio's Query Performance page uses it. */
const engine = await testEngine()
const available = !!engine && (await engine.query(`select 1 from pg_available_extensions where name = 'index_advisor'`)).rows.length > 0
let backend: BunbaseBackend
beforeAll(async () => {
  if (!available) return
  backend = await createBackend({
    engine,
    migrations: [{ name: '20260101000000_shop', sql: `
      create table orders (id bigint primary key generated always as identity, customer int, note text);
      insert into orders (customer, note) select g % 2000, repeat('x', 40) from generate_series(1, 20000) g;
      alter table orders enable row level security;
      create policy open on orders for select to anon using (true);` }],
    log: () => {},
  })
  await backend.db.exec('analyze orders')
}, 60_000)
afterAll(() => (available ? backend.close() : engine?.close()))

describe.skipIf(!available)('index advisor', () => {
  // what Studio's "Enable" button and its page send
  const advise = async (query: string) =>
    (await backend.db.query<{ errors: string[]; index_statements: string[]; total_cost_before: number; total_cost_after: number }>(
      `select * from extensions.index_advisor($1)`, [query])).rows[0]

  it('can be switched on, and suggests the index a slow query lacks', async () => {
    await backend.db.exec('create extension hypopg with schema extensions; create extension index_advisor with schema extensions')
    const found = await advise('select * from public.orders where customer = $1')
    expect(found.errors).toEqual([])
    expect(found.index_statements).toEqual(['CREATE INDEX ON public.orders USING btree (customer)'])
    expect(Number(found.total_cost_after)).toBeLessThan(Number(found.total_cost_before) / 5)
    // nothing was really created
    expect((await backend.db.query(`select 1 from pg_indexes where tablename = 'orders'`)).rows).toHaveLength(1)
  })

  it('takes the queries of the data API as the statistics hold them', async () => {
    const db = createClient('http://localhost', backend.anonKey, { global: { fetch: (i, init) => backend.fetch(new Request(i, init)) } })
    expect((await db.from('orders').select('id,note').eq('customer', 7)).data).toHaveLength(10)
    const seen = (await backend.db.query<{ query: string }>(`select query from extensions.pg_stat_statements where query like '%"public"."orders"."customer" = %'`)).rows
    expect(seen.length).toBeGreaterThan(0)
    // Studio offers advice only for these
    expect(seen[0].query.trim().toLowerCase()).toMatch(/^(select|with pgrst_source)/)
    const found = await advise(seen[0].query)
    expect(found.errors).toEqual([])
    expect(found.index_statements).toEqual(['CREATE INDEX ON public.orders USING btree (customer)'])
  })

  it('has nothing to add once the index is there', async () => {
    await backend.db.exec('create index on orders (customer)')
    expect((await advise('select * from public.orders where customer = $1')).index_statements).toEqual([])
  })
})
