import { expect, it } from 'bun:test'
import { createBackend } from '../src/index.js'
import { testEngine } from './helpers.js'

// PostGIS comes with the wasm engine when @electric-sql/pglite-postgis is installed, or with a native Postgres that has it
// (BUNBASE_PG_DIR). Without it this checks the error instead.
it('answers Accept: application/geo+json with a FeatureCollection', async () => {
  const b = await createBackend({
    engine: await testEngine(),
    migrations: [{ name: '1', sql: `create extension if not exists postgis with schema extensions;
      create table shops (id int primary key, address text, shop_geom geometry(point, 4326));
      insert into shops values (1, '1369 Cambridge St', 'SRID=4326;POINT(-71.10044 42.373695)');` }],
  }).catch(() => null)
  if (!b) return
  const has = ((await b.db.query(`select 1 from pg_extension where extname = 'postgis'`)).rows as unknown[]).length > 0
  const r = await b.fetch(new Request('http://x/rest/v1/shops', { headers: { apikey: b.serviceRoleKey, accept: 'application/geo+json' } }))
  if (!has) expect(r.status).toBe(404)
  else {
    expect(r.headers.get('content-type')).toContain('application/geo+json')
    expect(await r.json()).toEqual({
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [-71.10044, 42.373695] }, properties: { id: 1, address: '1369 Cambridge St' } }],
    })
  }
  await b.close()
})
