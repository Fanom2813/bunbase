insert into public.products (name, category, price_cents, stock)
select (array['Mug','Lamp','Chair','Notebook','Backpack','Kettle'])[1 + i % 6] || ' ' || i,
       (array['kitchen','home','office'])[1 + i % 3],
       500 + (i * 37) % 9500, 1000000
from generate_series(1, 500) i;
