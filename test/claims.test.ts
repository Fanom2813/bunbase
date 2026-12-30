/** `auth.uid()` and `auth.role()` read values that a request sets beside its claims: they must always say what the claims say. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { claimSettings, installClaimFunctions } from '../src/db/claims.js'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { signJwt } from '../src/jwt.js'

const A = '00000000-0000-4000-8000-00000000000a'
const B = '00000000-0000-4000-8000-00000000000b'
const secret = 'x'.repeat(40)

describe('claims beside the token', () => {
  let backend: BunbaseBackend
  const rpc = async (name: string, claims?: Record<string, unknown>) => {
    const token = claims ? await signJwt({ role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 600, ...claims }, secret) : backend.anonKey
    const r = await backend.fetch(new Request(`http://x/rest/v1/rpc/${name}`, { method: 'POST', headers: { apikey: backend.anonKey, authorization: `Bearer ${token}` } }))
    return { status: r.status, body: await r.json() }
  }
  const source = async (name: string) => (await backend.db.query<{ s: string }>(`select prosrc as s from pg_proc where oid = 'auth.${name}()'::regprocedure`)).rows[0].s

  beforeAll(async () => {
    backend = await createBackend({ jwtSecret: secret })
    await backend.db.exec(`
      create function who() returns json language sql stable as $$ select json_build_object('uid', auth.uid(), 'role', auth.role(), 'marked', current_setting('bunbase.claims', true) = current_setting('request.jwt.claims', true)) $$;
      create function act_as_b() returns json language plpgsql as $$ begin
        perform set_config('request.jwt.claims', '{"sub":"${B}","role":"other"}', true);
        return json_build_object('uid', auth.uid(), 'role', auth.role());
      end $$;
      create function signed_out() returns json language plpgsql as $$ begin
        perform set_config('request.jwt.claims', '', true);
        return json_build_object('uid', auth.uid(), 'role', auth.role());
      end $$;
      create function legacy() returns uuid language plpgsql as $$ begin
        perform set_config('request.jwt.claim.sub', '${B}', true);
        return auth.uid();
      end $$;`)
    backend.db.invalidateSchemaCache()
  })
  afterAll(() => backend?.close())

  it('gives the caller, by the short way', async () => {
    expect((await rpc('who', { sub: A })).body).toEqual({ uid: A, role: 'authenticated', marked: true })
    expect((await rpc('who')).body).toEqual({ uid: null, role: 'anon', marked: true })
    expect((await rpc('who', { sub: B })).body.uid).toBe(B)
    const own = await backend.db.queryAs<{ uid: string; role: string }>({ role: 'authenticated', claims: { sub: A, role: 'authenticated' } }, 'select auth.uid() as uid, auth.role() as role')
    expect(own.rows).toEqual([{ uid: A, role: 'authenticated' }])
  })
  it('follows claims changed on the way', async () => {
    expect((await rpc('act_as_b', { sub: A })).body).toEqual({ uid: B, role: 'other' })
    expect((await rpc('signed_out', { sub: A })).body).toEqual({ uid: null, role: null })
    expect((await rpc('legacy', { sub: A })).body).toBe(B)
  })
  it('leaves nothing for the next statement', async () => {
    await rpc('who', { sub: A })
    expect((await backend.db.query('select auth.uid() as uid, auth.role() as role')).rows).toEqual([{ uid: null, role: null }])
  })
  it('leaves odd claims to the parser', async () => {
    for (const sub of ['', 5, { a: 1 }, 'a\0b', '\ud800']) expect(claimSettings('{}', { sub, role: 'r' })).not.toContain('bunbase.')
    // as before: an id that is no uuid is an error, not nobody
    for (const sub of ['', 'x']) expect((await rpc('who', { sub })).body.code).toBe('22P02')
    expect((await rpc('who', { sub: `'; select 1; --\\'` })).body.code).toBe('22P02')
  })
  it('replaces GoTrue\'s own text only', async () => {
    expect(await source('uid')).toContain('bunbase.sub')
    expect(await source('role')).toContain('bunbase.role')
    await backend.db.exec(`create or replace function auth.uid() returns uuid language sql stable as $$ select '${B}'::uuid $$`)
    await installClaimFunctions(backend.db.engine)
    expect(await source('uid')).not.toContain('bunbase')
  })
})
