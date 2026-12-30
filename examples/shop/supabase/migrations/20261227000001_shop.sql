-- Simple shop: public catalogue with live stock, private orders, atomic checkout.
create table public.products (
  id bigint generated always as identity primary key,
  name text not null,
  category text not null,
  price_cents int not null check (price_cents >= 0),
  stock int not null check (stock >= 0),
  updated_at timestamptz not null default now()
);
create index products_category_idx on public.products (category, id);

create table public.orders (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid(),
  total_cents int not null default 0,
  created_at timestamptz not null default now()
);
create index orders_user_idx on public.orders (user_id, id desc);

create table public.order_items (
  order_id bigint not null references public.orders on delete cascade,
  product_id bigint not null references public.products,
  qty int not null check (qty > 0),
  price_cents int not null,
  primary key (order_id, product_id)
);

alter table public.products enable row level security;
alter table public.orders enable row level security;
alter table public.order_items enable row level security;

create policy "anyone can browse" on public.products for select using (true);
create policy "own orders" on public.orders for select using (user_id = auth.uid());
create policy "own order items" on public.order_items for select
  using (exists (select 1 from public.orders o where o.id = order_id and o.user_id = auth.uid()));

-- items: [{"product_id": 1, "qty": 2}, ...]. Orders are only ever written here.
create function public.place_order(items jsonb) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  new_id bigint;
  it record;
  price int;
  total int := 0;
begin
  if auth.uid() is null then raise exception 'sign in to check out'; end if;
  insert into public.orders default values returning id into new_id;
  -- fixed lock order avoids deadlocks between overlapping carts
  for it in
    select (e->>'product_id')::bigint as product_id, sum((e->>'qty')::int)::int as qty
    from jsonb_array_elements(items) e group by 1 order by 1
  loop
    if it.qty <= 0 then raise exception 'bad quantity'; end if;
    update public.products p set stock = p.stock - it.qty, updated_at = clock_timestamp()
      where p.id = it.product_id and p.stock >= it.qty
      returning p.price_cents into price;
    if not found then raise exception 'product % is out of stock', it.product_id; end if;
    insert into public.order_items values (new_id, it.product_id, it.qty, price);
    total := total + price * it.qty;
  end loop;
  if total = 0 then raise exception 'cart is empty'; end if;
  update public.orders set total_cents = total where id = new_id;
  return new_id;
end $$;
revoke execute on function public.place_order(jsonb) from public, anon;
grant execute on function public.place_order(jsonb) to authenticated;
