import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { testEngine } from './helpers.js'

/** pgvector the way Supabase's guides use it: a table of embeddings, an index, and a function to search them. */
const SQL = `
create extension if not exists vector with schema extensions;
create table documents (id bigint primary key generated always as identity, content text, owner uuid default auth.uid(), embedding extensions.vector(3));
create index on documents using hnsw (embedding extensions.vector_cosine_ops);
alter table documents enable row level security;
create policy open on documents for all to anon using (content <> 'hidden') with check (true);
create function match_documents (query_embedding extensions.vector(3), match_threshold float, match_count int)
returns table (id bigint, content text, similarity float) language sql stable set search_path = '' as $$
  select d.id, d.content, 1 - (d.embedding operator(extensions.<=>) query_embedding) from public.documents d
  where 1 - (d.embedding operator(extensions.<=>) query_embedding) > match_threshold
  order by d.embedding operator(extensions.<=>) query_embedding limit match_count $$;`

const engine = await testEngine()
// (your own PostgreSQL, BUNBASE_PG_DIR, may lack it)
const available = !engine || (await engine.query(`select 1 from pg_available_extensions where name = 'vector'`)).rows.length > 0
let backend: BunbaseBackend
beforeAll(async () => {
  if (available) backend = await createBackend({ engine, migrations: [{ name: '20260101000000_vec', sql: SQL }], log: () => {} })
}, 60_000)
afterAll(() => (available ? backend.close() : engine?.close()))

describe.skipIf(!available)('vectors', () => {
  it('stores embeddings, and finds the nearest ones the caller may see', async () => {
    const db = createClient('http://localhost', backend.anonKey, { global: { fetch: (i, init) => backend.fetch(new Request(i, init)) } })
    const rows = [['cat', [1, 0, 0]], ['kitten', [0.9, 0.1, 0]], ['car', [0, 0, 1]], ['hidden', [1, 0, 0]]].map(([content, embedding]) => ({ content, embedding }))
    expect((await db.from('documents').insert(rows)).error).toBeNull()
    const { data, error } = await db.rpc('match_documents', { query_embedding: [1, 0, 0], match_threshold: 0.5, match_count: 5 })
    expect(error).toBeNull()
    expect(data.map((d: { content: string }) => d.content)).toEqual(['cat', 'kitten'])
    expect((await db.from('documents').select('embedding').eq('content', 'car')).data).toEqual([{ embedding: '[0,0,1]' }])
    expect((await db.from('documents').insert({ content: 'x', embedding: [1, 2] })).error?.message).toContain('expected 3 dimensions')
  })
})
