/**
 * What stands in front of the services, as the API gateway does at Supabase: it answers CORS preflights, turns the
 * new-style API keys into the JWTs they stand for, checks keys where the service behind does not, and passes each request on.
 */
import type { AdminApi } from './admin/api.js'
import type { AuthHandler } from './auth/handler.js'
import type { InboxMailer } from './auth/inbox.js'
import type { Database } from './db/database.js'
import type { FunctionsHandler } from './functions/handler.js'
import { bearerToken, jsonResponse } from './http.js'
import { verifyJwt } from './jwt.js'
import type { LogBuffer } from './log-buffer.js'
import type { RealtimeEngine } from './realtime/engine.js'
import type { RestHandler } from './rest/handler.js'
import { toRestError } from './rest/postgrest/errors.js'
import { isNetworkExposed } from './security.js'
import type { StorageHandler } from './storage/handler.js'
import { S3_PATH, type S3Handler } from './storage/s3/handler.js'
import { VECTOR_PATH, type VectorBuckets } from './storage/vectors.js'
import type { BackendConfig, RequestContext } from './types.js'

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD',
  'access-control-allow-headers':
    'authorization, apikey, content-type, prefer, accept, accept-profile, content-profile, range, x-upsert, x-client-info, x-supabase-api-version, cache-control',
  'access-control-expose-headers': 'content-range, range-unit, content-profile, accept-ranges, etag, location, upload-offset, upload-length, upload-metadata, upload-expires, tus-resumable, tus-version, tus-extension, tus-max-size, x-sb-error-code',
  'access-control-max-age': '86400',
}

/** Response headers a browser may read from an S3 response (ETag for multipart uploads, x-amz-meta-*). */
const S3_EXPOSE_HEADERS =
  'etag, x-amz-request-id, x-amz-version-id, content-range, accept-ranges, content-length, content-disposition, last-modified, *'

/** Add the permissive CORS headers to a response, leaving any already-set header untouched. */
function withCors(res: Response): Response {
  const { headers } = res
  for (const name in CORS_HEADERS) {
    if (!headers.has(name)) headers.set(name, CORS_HEADERS[name])
  }
  return res
}

export interface Services {
  config: BackendConfig
  db: Database
  jwtSecret: string
  /** the JWT each new-style API key stands for */
  opaqueKeys: Map<string, string>
  log: (message: string) => void
  logs: LogBuffer
  inbox: InboxMailer | null
  rest: RestHandler
  auth: AuthHandler
  storage: StorageHandler
  s3: S3Handler
  vectors: VectorBuckets | null
  functions: FunctionsHandler
  admin: AdminApi
  realtime: RealtimeEngine
}

/** The whole backend as one fetch handler. */
export function createGateway({ config, db, jwtSecret, opaqueKeys, log, logs, inbox, rest, auth, storage, s3, vectors, functions, admin, realtime }: Services): (req: Request, url?: URL) => Promise<Response> {
  async function resolveContext(req: Request, url: URL, path: string): Promise<RequestContext | Response> {
    const authz = req.headers.get('authorization')
    const bearer = authz?.slice(0, 7).toLowerCase() === 'bearer ' ? authz.slice(7) : null
    const emptyBearer = bearer === null && authz?.trim().toLowerCase() === 'bearer'
    if (rest.postgrest && path.startsWith('/rest/v1')) {
      const key = req.headers.get('apikey') ?? url.searchParams.get('apikey')
      if (bearer === null && !key && !emptyBearer) return rest.postgrest.anonymous()
      if (bearer !== null || emptyBearer || (await verifyJwt(key!, jwtSecret))) {
        // PostgREST checks the token itself: its errors, and any role the project granted to `authenticator`
        return rest.postgrest.context(emptyBearer ? '' : (bearer ?? key!), jwtSecret).catch((e) => withCors(toRestError(e, false).toResponse(req.method === 'HEAD')))
      }
    }
    const token = bearer ?? req.headers.get('apikey') ?? url.searchParams.get('apikey')
    if (!token) {
      // As behind the Supabase CLI's local gateway, which passes a keyless call on and lets each service answer: REST
      // serves it as `anon` (the anon key is public, so that gives away nothing).
      if (path.startsWith('/rest/v1')) return { role: 'anon', claims: null }
      const body = { message: 'No API key found in request', hint: 'No `apikey` request header or url param was found.' }
      return withCors(jsonResponse(401, body))
    }
    const claims = await verifyJwt(token, jwtSecret)
    if (!claims) return withCors(jsonResponse(401, { message: 'Invalid API key' }))
    const role = typeof claims.role === 'string' ? claims.role : 'anon'
    if (!['anon', 'authenticated', 'service_role'].includes(role)) {
      return withCors(jsonResponse(401, { message: `Invalid role: ${role}` }))
    }
    return { role, claims }
  }

  /**
   * What the gateway in front of Supabase does with a new-style API key: the services behind it only know JWTs, so it puts
   * the one the key stands for in its place. A user's own token stays. Edge Functions get it in a header of its own, which
   * a client can't set.
   */
  function withJwt(req: Request, url: URL): Request | Response {
    const refused = (message: string) => withCors(new Response(message, { status: 401, headers: { 'content-type': 'text/plain' } }))
    const isFunction = url.pathname.startsWith('/functions/v1')
    const bearer = bearerToken(req)
    const opaque = bearer?.startsWith('sb_') ? bearer : undefined
    const apikey = req.headers.get('apikey') || (isFunction ? null : url.searchParams.get('apikey'))
    const key = apikey || opaque
    const spoofed = isFunction && req.headers.has('sb-api-key')
    if (isFunction && opaque && apikey && apikey !== opaque) return refused('Conflicting API keys')
    if (!key?.startsWith('sb_') && !opaque && !spoofed) return req
    const jwt = key?.startsWith('sb_') ? opaqueKeys.get(key) : key
    if (key?.startsWith('sb_') && !jwt) return refused('Invalid API key')
    const headers = new Headers(req.headers)
    if (isFunction) {
      headers.delete('sb-api-key')
      if (key?.startsWith('sb_')) headers.set('sb-api-key', jwt!)
    } else {
      headers.set('apikey', jwt!)
      if (opaque || !bearer) headers.set('authorization', `Bearer ${jwt}`)
    }
    return new Request(req, { headers })
  }

  async function handle(sent: Request, url: URL): Promise<Response> {
    const path = url.pathname
    const req = withJwt(sent, url)
    if (req instanceof Response) return req

    // (a resumable upload asks what the server can do with an OPTIONS of its own)
    // and an OPTIONS on a table that is no preflight asks what may be done with it
    const isRest = path.startsWith('/rest/v1')
    const inboxPath = path === '/inbox' || path.startsWith('/inbox/')
    if (req.method === 'OPTIONS' && !inboxPath && !path.startsWith('/storage/v1/upload/resumable') && (!isRest || req.headers.has('access-control-request-method'))) {
      // Allow the headers the browser asks for, as Supabase's gateway does: S3 and resumable
      // upload clients send too many to list. Logins are tokens, never cookies, so this gives nothing away.
      const requested = req.headers.get('access-control-request-headers')
      // (PostgREST answers for itself)
      if (isRest) {
        const headers = ['Authorization', ...(requested ?? '').split(',').map((h) => h.trim()).filter(Boolean), 'Accept', 'Accept-Language', 'Content-Language'].join(', ')
        return new Response(null, { status: 200, headers: { ...CORS_HEADERS, 'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS, HEAD', 'access-control-allow-headers': headers, 'content-length': '0' } })
      }
      if (requested) {
        return new Response(null, { status: 204, headers: { ...CORS_HEADERS, 'access-control-allow-headers': requested } })
      }
      return new Response(null, { status: 204, headers: CORS_HEADERS })
    }
    if (isRest) {
      const ctx = await resolveContext(req, url, path)
      if (ctx instanceof Response) return ctx
      if ((path === '/rest/v1' || path === '/rest/v1/') && ctx.role !== 'service_role') {
        // As at Supabase's gateway: the list of all tables, columns and functions is for the secret key alone.
        const key = req.headers.get('apikey') ?? url.searchParams.get('apikey')
        if ((key ? await verifyJwt(key, jwtSecret) : null)?.role !== 'service_role') {
          return withCors(jsonResponse(403, { message: 'You cannot consume this service', hint: 'The API description needs the service_role (secret) key.' }))
        }
      }
      return withCors(await rest.handle(req, ctx, url))
    }
    if (path === '/' || path === '/health') {
      try {
        await db.query('select 1')
        return withCors(jsonResponse(200, { name: 'bunbase', status: 'healthy' }))
      } catch (err: any) {
        log(`health check database query failed: ${err?.message ?? String(err)}`)
        return withCors(jsonResponse(503, { name: 'bunbase', status: 'unhealthy' }))
      }
    }

    // Local email inbox: only with the default mailer, and only on a loopback
    // bind. It is unauthenticated and shows every message in full, so on a
    // network-exposed host it would hand anyone who asks the reset link and OTP
    // for any address they care to name. Same line enforceRedirectAllowList
    // draws, for the same reason. Capture still happens either way, so
    // `backend.inbox` keeps working in tests.
    // No CORS headers: the page it serves reads it from the same origin, and a wildcard would let any website open
    // in the browser read the messages. A request from another origin, or to a name that is not a loopback name
    // (DNS rebinding), is refused.
    if (inbox && !isNetworkExposed(config.host) && inboxPath) {
      const origin = req.headers.get('origin')
      const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      if (!loopback || (origin && origin !== url.origin)) return new Response('Forbidden', { status: 403 })
      return inbox.serve(req, url)
    }

    // has a token of its own, no apikey
    if (path === '/bunbase/v1/functions' && config.deployFunctions) return config.deployFunctions(req)

    if ((path === '/mcp' || path.startsWith('/bunbase/v1/')) && config.remoteAccess) return config.remoteAccess(req, url)

    // S3 protocol: authenticated by AWS Signature V4, not an apikey
    if (path === S3_PATH || path.startsWith(`${S3_PATH}/`)) {
      const res = await s3.handle(req, url)
      res.headers.set('access-control-expose-headers', S3_EXPOSE_HEADERS)
      return withCors(storage.cdn?.never(res) ?? res)
    }

    if (vectors && path.startsWith(`${VECTOR_PATH}/`)) return withCors(await vectors.fetch(req, url))

    // Storage checks the caller itself: public and signed URLs need no key, and its refusals are its own
    if (path.startsWith('/storage/v1/')) return withCors(await storage.fetch(req, url))
    if (config.authEnabled === false && path.startsWith('/auth/v1')) {
      return withCors(jsonResponse(404, { message: 'Auth service is disabled' }))
    }
    if (
      (path === '/auth/v1/verify' || path === '/auth/v1/authorize' || path === '/auth/v1/callback' || path === '/auth/v1/.well-known/jwks.json') &&
      (req.method === 'GET' || req.method === 'POST')
    ) {
      // email-link clicks, OAuth provider redirects and the public key set arrive without an apikey
      return withCors(await auth.handle(req, url))
    }
    if (/^\/auth\/v1\/sso(\/[^/]+)?\/saml\/(acs|metadata)$/.test(path)) {
      // the IdP posts here, and IdP admins fetch the metadata: neither carries an apikey
      return withCors(await auth.handle(req, url))
    }
    // The OAuth server's own callers (other apps, browsers mid-flow) hold no apikey; each route checks its own credentials.
    // Discovery also lives at the root, where RFC 8414 clients look: /.well-known/<doc>/auth/v1.
    const wellKnown = /^\/\.well-known\/(oauth-authorization-server|openid-configuration)\/auth\/v1$/.exec(path)
    if (wellKnown && req.method === 'GET' && config.authEnabled !== false) {
      return withCors(await auth.handle(req, new URL(`/auth/v1/.well-known/${wellKnown[1]}`, url)))
    }
    if (path.startsWith('/auth/v1/oauth/') || path.startsWith('/auth/v1/.well-known/')) {
      return withCors(await auth.handle(req, url))
    }
    if (path.startsWith('/auth/v1/')) {
      // GoTrue itself needs no key: the gateway in front of it only filters. So a key that is present must be valid,
      // and what a call may do is decided by its bearer token alone.
      const apikey = req.headers.get('apikey') ?? url.searchParams.get('apikey')
      if (apikey && !(await verifyJwt(apikey, jwtSecret))) {
        return withCors(jsonResponse(401, { message: 'Invalid API key' }))
      }
      return withCors(await auth.handle(req, url))
    }

    // The gateway checks no key in front of Edge Functions: the runtime verifies the token itself, per function.
    if (path.startsWith('/functions/v1')) return withCors(await functions.handle(req, { role: 'anon', claims: null }, url))

    const ctx = await resolveContext(req, url, path)
    if (ctx instanceof Response) return ctx

    if (path.startsWith('/admin/v1')) return withCors(await admin.handle(req, ctx, url))
    if (path.startsWith('/realtime/v1')) return withCors(await realtime.handle(req, ctx, url))
    return withCors(jsonResponse(404, { message: `Unknown endpoint: ${path}` }))
  }

  // Last-resort guard: the fetch contract is Request → Response, so an
  // unexpected throw from any handler must become a 500, never a rejected fetch
  // (in-process/browser callers have no HTTP layer to convert a rejection).
  const safeHandle = async (req: Request, url: URL): Promise<Response> => {
    try {
      return await handle(req, url)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      log(`[error] unhandled: ${msg}`)
      return withCors(jsonResponse(500, { message: 'Internal Server Error' }))
    }
  }

  // request logging (health checks would only be noise)
  const loggedFetch = async (req: Request, parsed?: unknown): Promise<Response> => {
    // (used as a plain `fetch`, the second argument is something else)
    const url = parsed instanceof URL ? parsed : new URL(req.url)
    const { events } = logs
    const start = events?.watched ? performance.now() : 0
    const res = await safeHandle(req, url)
    const p = url.pathname
    if (p !== '/health' && p !== '/') {
      const level = res.status >= 500 ? 'error' : res.status >= 400 ? 'warn' : 'info'
      logs.push(`${req.method} ${p} → ${res.status}`, level)
      if (events?.watched) events.request(req, url, res, performance.now() - start)
    }
    return res
  }

  return loggedFetch
}
