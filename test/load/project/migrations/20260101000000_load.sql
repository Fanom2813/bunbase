create table notes (id bigint primary key generated always as identity, user_id uuid not null default auth.uid(), title text, body text, done boolean default false, created_at timestamptz default now());
create index on notes (user_id, id);
alter table notes enable row level security;
create policy own on notes for all to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
grant all on notes to authenticated, service_role;
create function my_count() returns bigint language sql stable as $$ select count(*) from (select 1 from notes order by id limit 200) q $$;
insert into storage.buckets (id, name, public) values ('pub', 'pub', true);
alter publication supabase_realtime add table notes;
