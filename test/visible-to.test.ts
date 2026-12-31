import { afterAll, beforeAll, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { testEngine } from './helpers.js'

/** Who gets a live update is checked for many users at once; each must get their own answer. */
let backend: BunbaseBackend
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const user = (n: number) => ({ ctx: { role: 'authenticated', claims: { role: 'authenticated', sub: id(n) } }, n })
const anon = { ctx: { role: 'anon', claims: { role: 'anon' } }, n: -1 }

const seen = async (name: string, key: Record<string, unknown>, users: { ctx: { role: string; claims: any }; n: number }[]) => {
  const yes: number[] = []
  await backend.db.visibleTo([{ schema: 'public', name, key, users }], async (_, us) => void yes.push(...us.map((u) => u.n)), 4)
  return yes.sort((a, b) => a - b)
}

beforeAll(async () => {
  backend = await createBackend({
    engine: await testEngine(),
    migrations: [{ name: '20240101000000_v', sql: `
      create table own (id text primary key, owner uuid);
      create table open (id int, part text, primary key (id, part));
      create table tenants (user_id uuid primary key, tenant int);
      create table docs (id int primary key, tenant int);
      create table fussy (id int primary key);
      alter table own enable row level security; alter table open enable row level security;
      alter table docs enable row level security; alter table fussy enable row level security;
      create policy p on own for select using (owner = auth.uid());
      create policy p on open for select to authenticated using (true);
      -- looks the tenant up once and keeps it in a setting, for this transaction or for the session
      create function my_tenant() returns int language plpgsql volatile security definer as $$
      begin
        if coalesce(current_setting('app.tenant', true), '') = '' then
          perform set_config('app.tenant', (select tenant::text from tenants where user_id = auth.uid()), true);
          perform set_config('app.tenant2', current_setting('app.tenant'), false);
        end if;
        return coalesce(nullif(current_setting('app.tenant2', true), ''), current_setting('app.tenant'))::int;
      end $$;
      create policy p on docs for select using (tenant = my_tenant());
      create policy p on fussy for select using (case when auth.uid() = '${id(3)}' then 1 / (length(auth.uid()::text) - 36) = 1 else true end);
      grant select on own, open, docs, fussy to anon, authenticated;
      insert into own values ('a', '${id(7)}'), ('it''s; $1 \\', '${id(150)}');
      insert into open values (1, 'x'); insert into docs values (1, 1), (2, 2); insert into fussy values (1);
      insert into tenants select ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, n % 2 + 1 from generate_series(0, 249) n;` }],
  })
}, 60_000)
afterAll(() => backend.close())

const everyone = Array.from({ length: 250 }, (_, n) => user(n))
const all = everyone.map((u) => u.n)

it('gives each user their own answer, over several batches', async () => {
  expect(await seen('own', { id: 'a' }, [...everyone, anon])).toEqual([7])
  expect(await seen('own', { id: `it's; $1 \\` }, everyone)).toEqual([150])
  expect(await seen('own', { id: 'gone' }, everyone)).toEqual([])
})

it('does not hand one user what a policy stored for another', async () => {
  expect(await seen('docs', { id: 1 }, everyone)).toEqual(all.filter((n) => n % 2 === 0))
  expect(await seen('docs', { id: 2 }, everyone)).toEqual(all.filter((n) => n % 2 === 1))
  const left = await backend.db.query(`select current_user::text as who, coalesce(current_setting('app.tenant2', true), '') as t, coalesce(current_setting('request.jwt.claims', true), '') as c`)
  expect(left.rows).toEqual([{ who: 'postgres', t: '', c: '' }])
})

it('counts a policy that breaks as a no, for that user only', async () => {
  expect(await seen('fussy', { id: 1 }, everyone)).toEqual(all.filter((n) => n !== 3))
})

it('asks once per role when the policies are plainly true, until one is not', async () => {
  expect(await seen('open', { id: 1, part: 'x' }, [...everyone, anon])).toEqual(all)
  await backend.db.exec(`create policy only5 on open as restrictive for select using (auth.uid() = '${id(5)}')`)
  expect(await seen('open', { id: 1, part: 'x' }, [...everyone, anon])).toEqual([5])
  await backend.db.exec(`drop policy only5 on open; revoke select on open from authenticated`)
  expect(await seen('open', { id: 1, part: 'x' }, everyone)).toEqual([])
})

it('answers for many rows at once, each on its own and in their order', async () => {
  await backend.db.exec(`grant select on open to authenticated`)
  const rows = [
    { name: 'own', key: { id: 'a' }, users: everyone },
    { name: 'gone', key: { id: 1 }, users: everyone }, // dropped since: nobody, and the others still get theirs
    { name: 'open', key: { id: 1, part: 'x' }, users: [...everyone, anon] },
    { name: 'docs', key: { id: 2 }, users: everyone.slice(0, 120) },
    { name: 'fussy', key: { id: 1 }, users: [user(3), user(4)] },
    { name: 'own', key: { id: `it's; $1 \\` }, users: [user(150)] },
    { name: 'docs', key: { id: 1 }, users: [] },
  ].map((r) => ({ schema: 'public', ...r }))
  const got = rows.map((): number[] => [])
  const order: number[] = []
  let busy = false
  await backend.db.visibleTo(rows, async (i, us) => {
    expect(busy).toBe(false) // one batch at a time
    busy = true
    await new Promise((r) => setTimeout(r, 2))
    busy = false
    order.push(i)
    got[i].push(...us.map((u) => u.n))
  }, 4)
  expect(order).toEqual([...order].sort((a, b) => a - b))
  expect(got.map((g) => g.sort((a, b) => a - b))).toEqual([[7], [], all, all.slice(0, 120).filter((n) => n % 2 === 1), [4], [150], []])
})
