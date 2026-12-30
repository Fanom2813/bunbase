/**
 * Migrations written for a Supabase database run unchanged: the roles it has exist here too, and a call with no API
 * key is an `anon` one (what the Supabase CLI's local gateway does), while a key that is present must be valid.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { testEngine } from './helpers.js'

let backend: BunbaseBackend

beforeAll(async () => {
  backend = await createBackend({
    engine: await testEngine(),
    jwtSecret: 'super-secret-jwt-token-with-at-least-32-characters-long',
    migrations: [
      {
        name: '0001_roles',
        sql: `
          alter role authenticator set pgrst.db_plan_enabled to 'true';
          create table notes (id serial primary key, body text);
          grant select on notes to anon;
          create function public.hook(event jsonb) returns jsonb language sql as 'select event';
          grant execute on function public.hook to supabase_auth_admin;
          grant usage on schema public to supabase_storage_admin;
        `,
      },
    ],
    seedSql: `insert into notes (body) values ('hello');`,
  })
})
afterAll(async () => backend.close())

const get = (headers: Record<string, string> = {}) =>
  backend.fetch(new Request('http://localhost:54321/rest/v1/notes?select=body', { headers }))

describe('Supabase roles and key-less calls', () => {
  it('applies a migration that names authenticator and the supabase_* roles', async () => {
    const roles = await backend.db.query(
      `select rolname from pg_roles where rolname in ('authenticator','supabase_auth_admin','supabase_storage_admin','supabase_admin','dashboard_user') order by 1`
    )
    expect(roles.rows.map((r: any) => r.rolname)).toEqual(['authenticator', 'dashboard_user', 'supabase_admin', 'supabase_auth_admin', 'supabase_storage_admin'])
  })

  it('serves a call with no API key as anon', async () => {
    const res = await get()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([{ body: 'hello' }])
  })

  it('answers a key-less Storage call the way Storage does', async () => {
    const res = await backend.fetch(new Request('http://localhost:54321/storage/v1/bucket'))
    expect(res.status).toBe(400) // Storage puts the real status in the body
    expect(await res.json()).toMatchObject({ statusCode: '403', message: 'Invalid Compact JWS' })
  })

  it('still refuses an API key that is present but invalid', async () => {
    expect((await get({ apikey: 'not-a-jwt' })).status).toBe(401)
  })
})
