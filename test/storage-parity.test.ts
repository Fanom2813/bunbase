/** Storage parity with Supabase Storage: full mimetype, created_at ordering, bucket re-creation, lifecycle. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { ALL_FILES, createTestEnv, type TestEnv } from './helpers.js'

let env: TestEnv
const url = 'http://localhost:54321/storage/v1'
const svc = () => ({ apikey: env.backend.serviceRoleKey })
const text = (s: string) => new TextEncoder().encode(s)
beforeAll(async () => {
  env = await createTestEnv()
  await env.backend.db.exec(ALL_FILES)
})
afterAll(async () => env.close())

describe('storage parity', () => {
  it('keeps the full mimetype including charset', async () => {
    expect((await env.admin.storage.createBucket('mt', { public: true })).error).toBeNull()
    const f = env.admin.storage.from('mt')
    await f.upload('a.txt', new Blob(['hi'], { type: 'text/plain;charset=UTF-8' }))
    await f.upload('b.txt', text('hi'), { contentType: 'text/plain;charset=UTF-8' })
    for (const n of ['a.txt', 'b.txt']) {
      const res = await env.backend.fetch(new Request(`${url}/object/mt/${n}`, { headers: svc() }))
      expect(res.headers.get('content-type')?.toLowerCase()).toBe('text/plain;charset=utf-8')
      const info = await f.info(n)
      expect(info.data!.contentType?.toLowerCase()).toBe('text/plain;charset=utf-8')
    }
  })
})

describe('storage parity: ordering, listing, lifecycle', () => {
  it('orders list-v2 by created_at in insertion order even for back-to-back uploads', async () => {
    expect((await env.admin.storage.createBucket('ord')).error).toBeNull()
    const f = env.admin.storage.from('ord')
    const names = Array.from({ length: 12 }, (_, i) => `z${String(11 - i).padStart(2, '0')}.txt`)
    for (const n of names) await f.upload(n, text(n))
    for (const order of ['asc', 'desc'] as const) {
      const seen: string[] = []
      let cursor: string | undefined
      do {
        const page = await f.listV2({ limit: 5, sortBy: { column: 'created_at', order }, ...(cursor ? { cursor } : {}) })
        seen.push(...page.data!.objects.map((o) => o.name))
        cursor = page.data!.hasNext ? page.data!.nextCursor : undefined
      } while (cursor)
      expect(seen).toEqual(order === 'asc' ? names : [...names].reverse())
    }
  })

  it('lists with folders first, search as a prefix, paging and sorting in SQL', async () => {
    const f = env.admin.storage.from('ord')
    await f.upload('d/one.txt', text('1'))
    await f.upload('d/two.txt', text('2'))
    const top = await f.list('', { limit: 3, offset: 0, sortBy: { column: 'name', order: 'asc' } })
    expect(top.data!.map((o) => o.name)).toEqual(['d', 'z00.txt', 'z01.txt'])
    const searched = await f.list('d', { search: 'T' })
    expect(searched.data!.map((o) => o.name)).toEqual(['two.txt'])
    const desc = await f.list('', { limit: 2, offset: 1, sortBy: { column: 'name', order: 'desc' } })
    expect(desc.data!.map((o) => o.name)).toEqual(['z11.txt', 'z10.txt'])
  })

  it('recreating a deleted bucket starts empty', async () => {
    await env.admin.storage.createBucket('again')
    await env.admin.storage.from('again').upload('x.txt', text('x'))
    await env.admin.storage.emptyBucket('again')
    expect((await env.admin.storage.deleteBucket('again')).error).toBeNull()
    await env.admin.storage.createBucket('again')
    expect((await env.admin.storage.from('again').upload('x.txt', text('y'))).error).toBeNull()
  })

  it('stores, returns and deletes a bucket lifecycle configuration', async () => {
    const put = (body: unknown, headers = svc()) =>
      env.backend.fetch(new Request(`${url}/bucket/ord/lifecycle`, { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) }))
    expect(await (await env.backend.fetch(new Request(`${url}/bucket/ord/lifecycle`, { headers: svc() }))).json()).toMatchObject({ statusCode: '404' })
    expect((await put({ rules: [] })).status).toBe(400)
    const cfg = { rules: [{ id: 'r1', status: 'Enabled', filter: {}, noncurrentVersionExpiration: { noncurrentDays: 7 } }] }
    expect((await put(cfg)).status).toBe(200)
    const got = await env.backend.fetch(new Request(`${url}/bucket/ord/lifecycle`, { headers: svc() }))
    expect(await got.json()).toEqual(cfg)
    const inc = await env.backend.fetch(new Request(`${url}/bucket/ord?include=lifecycle`, { headers: svc() }))
    expect(((await inc.json()) as { lifecycle: unknown }).lifecycle).toEqual(cfg)
    const del = await env.backend.fetch(new Request(`${url}/bucket/ord/lifecycle`, { method: 'DELETE', headers: svc() }))
    expect(del.status).toBe(200)
    expect(await (await env.backend.fetch(new Request(`${url}/bucket/ord/lifecycle`, { headers: svc() }))).json()).toMatchObject({ statusCode: '404' })
  })
})

describe('content type normalization', () => {
  it('parses strictly and keeps well-formed parameters', async () => {
    const { normalizeContentType: n } = await import('../src/storage/multipart.js')
    expect(n('text/plain;charset=UTF-8')).toBe('text/plain;charset=UTF-8')
    expect(n('text/html; charset="utf-8"')).toBe('text/html; charset="utf-8"')
    expect(n('text/plain, text/html')).toBe('application/octet-stream')
    expect(n('image/png; foo')).toBe('application/octet-stream')
    expect(n('text/html\u0000')).toBe('application/octet-stream')
    expect(n('')).toBe('application/octet-stream')
  })

  it('a comma list or malformed parameter cannot smuggle active or disallowed types', async () => {
    expect((await env.admin.storage.createBucket('ct', { public: true, allowedMimeTypes: ['image/png', 'text/plain'] })).error).toBeNull()
    const put = (path: string, type: string) =>
      env.backend.fetch(new Request(`${url}/object/ct/${path}`, { method: 'POST', headers: { ...svc(), 'content-type': type }, body: 'x' }))
    const wrongType = { statusCode: '415', error: 'invalid_mime_type' }
    expect(await (await put('a', 'text/plain, text/html')).json()).toMatchObject(wrongType)
    expect(await (await put('b', 'image/png; foo')).json()).toMatchObject(wrongType)
    expect((await put('c', 'text/plain;charset=utf-8')).status).toBe(200)
    expect((await env.backend.fetch(new Request(`${url}/object/public/ct/c`))).headers.get('content-type')).toBe('text/plain;charset=utf-8')
    // active content stays forced to download, parameters or not
    expect((await env.admin.storage.createBucket('ct2', { public: true })).error).toBeNull()
    await env.backend.fetch(new Request(`${url}/object/ct2/h`, { method: 'POST', headers: { ...svc(), 'content-type': 'text/html;charset=utf-8' }, body: '<script>1</script>' }))
    expect((await env.backend.fetch(new Request(`${url}/object/public/ct2/h`))).headers.get('content-disposition')).toBe('attachment')
    // a form part's type is normalized the same way
    const form = new FormData()
    form.append('', new Blob(['x'], { type: 'text/plain, text/html' }), 'f')
    const res = await env.backend.fetch(new Request(`${url}/object/ct/d`, { method: 'POST', headers: svc(), body: form }))
    expect(await res.json()).toMatchObject(wrongType)
  })
})

describe('active content guard', () => {
  it('forces attachment for anything that is not an inert type, and sends CSP sandbox and nosniff', async () => {
    const { isRenderableActiveType: active } = await import('../src/storage/handler.js')
    const { normalizeContentType } = await import('../src/storage/multipart.js')
    for (const t of ['text/html', 'text/html;charset=utf-8', 'image/svg+xml', 'application/xhtml+xml', 'application/atom+xml', 'text/xsl', 'text/xml', 'application/xml',
      'multipart/mixed', 'text/javascript', 'application/javascript', 'application/ecmascript', 'text/css', 'unknown/unknown']) {
      expect(active(t)).toBe(true)
    }
    for (const t of ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp', 'image/x-icon', 'audio/mpeg', 'video/mp4',
      'text/plain', 'text/plain;charset=utf-8', 'application/pdf', 'application/json', 'application/octet-stream']) {
      expect(active(t)).toBe(false)
    }
    expect(normalizeContentType('text/plain, text/html')).toBe('application/octet-stream')
    expect((await env.admin.storage.createBucket('act', { public: true })).error).toBeNull()
    const f = env.admin.storage.from('act')
    await f.upload('a.txt', text('hi'), { contentType: 'text/plain' })
    await f.upload('b.xml', text('<a/>'), { contentType: 'application/foo+xml' })
    const a = await env.backend.fetch(new Request(`${url}/object/public/act/a.txt`))
    expect(a.headers.get('content-disposition')).toBeNull()
    expect(a.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'")
    expect(a.headers.get('x-content-type-options')).toBe('nosniff')
    const b = await env.backend.fetch(new Request(`${url}/object/public/act/b.xml`))
    expect(b.headers.get('content-disposition')).toBe('attachment')
  })
})

it('keeps an attachment disposition only when it is well formed', async () => {
  const { safeDisposition } = await import('../src/storage/handler.js')
  expect(safeDisposition('text/html', 'attachment; filename="a.html"')).toBe('attachment; filename="a.html"')
  expect(safeDisposition('text/html', 'attachment, inline')).toBe('attachment')
  expect(safeDisposition('text/html', 'attachmentx')).toBe('attachment')
  expect(safeDisposition('text/html', 'inline')).toBe('attachment')
  expect(safeDisposition('image/png', 'inline')).toBe('inline')
})

/** What supabase/storage's own acceptance suite checks (v1.112.8), over plain HTTP. */
describe('storage-api contract', () => {
  type Refusal = { statusCode: string; error: string; message: string; code: string }
  const call = (method: string, path: string, headers: Record<string, string> = svc(), body?: BodyInit) =>
    env.backend.fetch(new Request(path.startsWith('http') ? path : `${url}${path}`, { method, headers, body }))
  const refusal = async (res: Response): Promise<[number, Refusal]> => [res.status, (await res.json()) as Refusal]
  const as = (key: string) => ({ authorization: `Bearer ${key}` })
  const jsonBody = () => ({ ...svc(), 'content-type': 'application/json' })
  const b64 = (v: unknown) => btoa(typeof v === 'string' ? v : JSON.stringify(v))

  beforeAll(async () => {
    await env.admin.storage.createBucket('pub', { public: true })
    await env.admin.storage.createBucket('priv')
    await env.admin.storage.from('pub').upload('a.txt', text('public'), { contentType: 'text/plain', metadata: { by: 'ada' } })
    await env.admin.storage.from('priv').upload('a.txt', text('private'), { contentType: 'text/plain' })
  })

  it('answers status and version without a key', async () => {
    expect([(await call('GET', '/status', {})).status, await (await call('GET', '/version', {})).text()]).toEqual([200, '1.112.8'])
  })

  it('sends a refusal as HTTP 400 with the real status and code in the body', async () => {
    expect(await refusal(await call('GET', '/object/info/authenticated/pub/none'))).toEqual([400, { statusCode: '404', error: 'not_found', message: 'Object not found', code: 'NoSuchKey' }])
    expect(await refusal(await call('DELETE', '/bucket/pub'))).toMatchObject([400, { statusCode: '409', code: 'ResourceNotEmpty' }])
    expect(await refusal(await call('POST', '/bucket', jsonBody(), '{"name":"pub"}'))).toMatchObject([400, { statusCode: '409', error: 'Duplicate', code: 'BucketAlreadyExists' }])
    expect(await refusal(await call('GET', '/nowhere'))).toMatchObject([404, { statusCode: '404', message: 'Route GET:/nowhere not found' }])
    const head = await call('HEAD', '/object/public/pub/none', {})
    expect([head.status, await head.text()]).toEqual([400, ''])
  })

  it('says why a token is refused', async () => {
    const { signJwt } = await import('../src/index.js')
    const expired = await signJwt({ role: 'service_role', exp: 1 }, env.backend.jwtSecret)
    const forged = await signJwt({ role: 'service_role' }, 'another-secret-of-at-least-32-characters')
    const bad: [Record<string, string>, string][] = [
      [as('not-a-jwt'), 'Invalid Compact JWS'], [{}, 'Invalid Compact JWS'],
      [as(expired), '"exp" claim timestamp check failed'], [as(forged), 'signature verification failed'],
    ]
    for (const [headers, message] of bad) {
      expect(await refusal(await call('GET', '/bucket', headers))).toEqual([400, { statusCode: '403', error: 'Unauthorized', message, code: 'AccessDenied' }])
      // reading goes on as nobody: a public bucket answers, a private one does not exist
      expect((await call('GET', '/object/pub/a.txt', headers)).status).toBe(200)
      expect(await refusal(await call('GET', '/object/priv/a.txt', headers))).toMatchObject([400, { code: 'NoSuchBucket' }])
      expect((await call('GET', '/object/authenticated/pub/a.txt', headers)).status).toBe(400)
      expect((await call('POST', '/object/pub/new.txt', headers, 'x')).status).toBe(400)
      expect((await call('DELETE', '/object/pub/a.txt', headers)).status).toBe(400)
    }
  })

  it('gives the info of a public object to anyone, with its etag, and of a private one only to who may see it', async () => {
    const info = await call('GET', '/object/info/public/pub/a.txt', {})
    expect(await info.json()).toMatchObject({ name: 'a.txt', metadata: { by: 'ada' } })
    expect((await call('HEAD', '/object/info/pub/a.txt')).headers.get('etag')).toMatch(/^"[0-9a-f]{32}"$/)
    expect(await refusal(await call('GET', '/object/info/public/priv/a.txt', svc()))).toMatchObject([400, { code: 'NoSuchBucket' }])
    expect(await refusal(await call('GET', '/object/info/priv/a.txt', as(env.backend.anonKey)))).toMatchObject([400, { code: 'NoSuchKey' }])
  })

  it('names the file a ?download= saves as', async () => {
    const disposition = async (q: string) => (await call('GET', `/object/public/pub/a.txt?download=${q}`, {})).headers.get('content-disposition')
    expect(await disposition('')).toBe('attachment;')
    expect(await disposition('my%20caf%C3%A9.txt')).toBe(`attachment; filename="my caf_.txt"; filename*=UTF-8''my%20caf%C3%A9.txt`)
    expect(await disposition('a%0d%0ax%22.txt')).toBe(`attachment; filename=a__x_.txt; filename*=UTF-8''a%0D%0Ax%22.txt`)
  })

  it('searches buckets with wildcards taken literally, sorted and paged', async () => {
    for (const name of ['find_a', 'findXa', 'findb']) {
      await env.admin.storage.createBucket(name)
      await Bun.sleep(20) // so that created_at tells them apart
    }
    const names = async (q: string) => ((await (await call('GET', `/bucket?${q}`)).json()) as { name: string }[]).map((b) => b.name)
    expect(await names('search=find_')).toEqual(['find_a'])
    expect(await names('search=FINDx')).toEqual(['findXa'])
    expect(await names('search=find%25b')).toEqual([])
    expect(await names('search=find&sortColumn=created_at&sortOrder=desc&limit=1&offset=1')).toEqual(['findXa'])
    expect((await call('GET', '/bucket?sortColumn=owner;drop')).status).toBe(400)
  })

  it('takes only the names Supabase takes', async () => {
    const put = (key: string) => call('POST', `/object/pub/${encodeURIComponent(key)}`, svc(), 'x')
    for (const key of ['ü.txt', 'a[1].txt', 'a#b', 'a~b']) expect(await refusal(await put(key))).toMatchObject([400, { code: 'InvalidKey', message: `Invalid key: ${key}` }])
    expect((await put("a b/x!-_*'().,&$@=;:+?.txt")).status).toBe(200)
    for (const name of ['a/b', 'ü', '.bunbase-s3-staging', '..', 'x'.repeat(101)]) {
      expect(await refusal(await call('POST', '/bucket', jsonBody(), JSON.stringify({ name })))).toMatchObject([400, { code: 'InvalidBucketName' }])
    }
  })

  it('copies onto an existing object only with x-upsert, also onto itself', async () => {
    const f = env.admin.storage.from('priv')
    await f.upload('src.txt', text('source'), { contentType: 'text/plain', metadata: { from: 'src' } })
    await f.upload('dst.txt', text('destination'))
    const copy = (destinationKey: string, headers = {}, extra = {}) =>
      call('POST', '/object/copy', { ...jsonBody(), ...headers }, JSON.stringify({ bucketId: 'priv', sourceKey: 'src.txt', destinationKey, ...extra }))
    expect(await refusal(await copy('dst.txt'))).toMatchObject([400, { statusCode: '409', code: 'KeyAlreadyExists' }])
    expect(await (await f.download('dst.txt')).data!.text()).toBe('destination')
    const upsert = { 'x-upsert': 'true' }
    expect(await (await copy('dst.txt', upsert)).json()).toMatchObject({ Key: 'priv/dst.txt', name: 'dst.txt', bucket_id: 'priv', user_metadata: { from: 'src' } })
    expect(await (await f.download('dst.txt')).data!.text()).toBe('source')
    // without copyMetadata the custom metadata is the header's
    const own = { copyMetadata: false, metadata: { cacheControl: 'max-age=9' } }
    expect((await copy('src.txt', { ...upsert, 'x-metadata': b64({ to: 'self' }) }, own)).status).toBe(200)
    expect(await (await f.download('src.txt')).data!.text()).toBe('source')
    expect((await f.info('src.txt')).data).toMatchObject({ cacheControl: 'max-age=9', contentType: 'text/plain', metadata: { to: 'self' } })
    // an upsert is no way round the policies
    const anon = await copy('dst.txt', { apikey: env.backend.anonKey, ...upsert })
    expect(anon.status).toBe(400)
  })

  describe('resumable uploads', () => {
    const meta = (o: Record<string, string>) => Object.entries(o).map(([k, v]) => `${k} ${b64(v)}`).join(',')
    const start = (headers: Record<string, string>, objectName: string, length = 6, path = '', more = {}) =>
      call('POST', `/upload/resumable${path}`, { 'tus-resumable': '1.0.0', 'upload-length': String(length), 'upload-metadata': meta({ bucketName: 'priv', objectName, contentType: 'text/plain', ...more }), ...headers })
    const patch = (to: string, headers: Record<string, string>, offset: number, body: string) =>
      call('PATCH', to, { 'tus-resumable': '1.0.0', 'content-type': 'application/offset+octet-stream', 'upload-offset': String(offset), ...headers }, body)
    const at = (method: string, to: string, headers: Record<string, string>) => call(method, to, { 'tus-resumable': '1.0.0', ...headers })
    const user = async (email: string) => {
      const { data } = await env.supabase.auth.signUp({ email, password: 'password123' })
      await env.supabase.auth.signOut()
      return as(data.session!.access_token)
    }

    it('says what it can do on OPTIONS, without a key', async () => {
      const res = await call('OPTIONS', '/upload/resumable', { 'access-control-request-headers': 'x-any' })
      expect(res.headers.get('tus-version')).toBe('1.0.0')
      expect(res.headers.get('tus-extension')).toContain('creation-with-upload')
      expect(res.headers.get('access-control-allow-headers')).toBe('x-any')
    })

    it('stores the metadata and reports the finished object, also when asked again', async () => {
      const created = await start(svc(), 'tus/m.txt', 6, '', { cacheControl: '60', metadata: '{"by":"tus"}' })
      const to = created.headers.get('location')!
      expect((await at('HEAD', to, svc())).headers.get('upload-metadata')).toContain('bucketName ')
      expect((await patch(to, svc(), 0, 'abc')).headers.get('tus-complete')).toBeNull()
      const done = await patch(to, svc(), 3, 'def')
      expect([done.status, done.headers.get('tus-complete')]).toEqual([204, '1'])
      const info = (await env.admin.storage.from('priv').info('tus/m.txt')).data!
      expect(info).toMatchObject({ cacheControl: 'max-age=60', metadata: { by: 'tus' } })
      expect(done.headers.get('supabase-object-id')).toBe(info.id)
      expect(done.headers.get('supabase-object-version-id')).toBe(info.version)
      const again = await at('HEAD', to, svc())
      expect([again.status, again.headers.get('upload-offset'), again.headers.get('upload-length')]).toEqual([200, '6', '6'])
      expect((await at('HEAD', to, as(env.backend.anonKey))).status).toBe(404)
      expect((await at('DELETE', to, svc())).status).toBe(400)
      expect(await (await env.admin.storage.from('priv').download('tus/m.txt')).data!.text()).toBe('abcdef')
    })

    it('answers errors in plain text with their own status', async () => {
      const created = await start(svc(), 'tus/e.txt')
      const to = created.headers.get('location')!
      const conflict = await patch(to, svc(), 5, 'x')
      expect([conflict.status, await conflict.text()]).toEqual([409, 'Upload-Offset conflict\n'])
      const none = await start(svc(), 'x', 1, '', { bucketName: 'no-such' })
      expect([none.status, await none.text()]).toEqual([404, 'Bucket not found'])
      await env.admin.storage.createBucket('one-byte', { fileSizeLimit: 1 })
      const big = await start(svc(), 'x', 2, '', { bucketName: 'one-byte' })
      expect([big.status, await big.text()]).toEqual([413, 'Maximum size exceeded\n'])
      expect((await start(svc(), '../up.txt')).status).toBe(400)
      expect((await call('POST', '/upload/resumable', svc())).status).toBe(412)
    })

    it('shows, continues and cancels an upload only for who started it', async () => {
      const [ada, bob] = [await user('tus-ada@example.com'), await user('tus-bob@example.com')]
      const to = (await start(ada, 'tus/ada.txt')).headers.get('location')!
      for (const other of [bob, as(env.backend.anonKey)]) {
        for (const res of [await at('HEAD', to, other), await patch(to, other, 0, 'stolen'), await at('DELETE', to, other)]) expect(res.status).toBe(404)
      }
      expect((await patch(to, ada, 0, 'adaada')).status).toBe(204)
    })

    it('takes a signed upload token in place of a key, for its own object only', async () => {
      const token = async (path: string) => ({ 'x-signature': (await env.admin.storage.from('priv').createSignedUploadUrl(path)).data!.token })
      const mine = await token('tus/signed.txt')
      const created = await start(mine, 'tus/signed.txt', 6, '/sign')
      const to = created.headers.get('location')!
      expect([created.status, to]).toEqual([201, expect.stringContaining('/upload/resumable/sign/')])
      expect((await start(mine, 'tus/other.txt', 6, '/sign')).status).toBe(400)
      expect((await start({}, 'tus/signed.txt', 6, '/sign')).status).toBe(400)
      expect((await patch(to, await token('tus/other.txt'), 0, 'stolen')).status).toBe(400)
      expect((await patch(to, {}, 0, 'stolen')).status).toBe(400)
      expect((await patch(to, mine, 0, 'signed')).status).toBe(204)
      expect(await (await env.admin.storage.from('priv').download('tus/signed.txt')).data!.text()).toBe('signed')
    })
  })
})
