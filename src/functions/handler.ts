/**
 * Edge Functions (/functions/v1/*) - supabase.functions.invoke() support.
 *
 * A "function" is any fetch handler: (Request) => Response | Promise<Response>. The core takes a name → handler map;
 * the CLI fills it from supabase/functions/<name>/index.ts, each run in a Bun process of its own.
 */
import type { RequestContext } from '../types.js'
import { jsonResponse } from '../http.js'
import type { LogBuffer } from '../log-buffer.js'
import { type FunctionLog, runWithConsole } from './console.js'
import { FunctionFailure, type FunctionProcess } from './process.js'
import { CONTEXT } from './runner.js'

/** An edge function: a fetch handler invoked with the resolved request context. */
export interface EdgeFunction {
  (req: Request, ctx: FunctionContext): Response | Promise<Response>
  /** false: served to a request without a valid JWT, too */
  verifyJwt?: boolean
  /** the process it runs in, when it has its own */
  process?: FunctionProcess
}

/** Second argument passed to every {@link EdgeFunction} invocation. */
export interface FunctionContext {
  /** verified request context (role + JWT claims) resolved by the router */
  auth: RequestContext
  /** keys/urls so the function can create its own supabase-js client, plus any secrets loaded from supabase/functions/.env */
  env: {
    SUPABASE_URL: string
    SUPABASE_ANON_KEY: string
    SUPABASE_SERVICE_ROLE_KEY: string
    [key: string]: string
  }
  /** where what it writes to the console goes, while Studio records it */
  log?: FunctionLog
}

/** Edge functions by name. One that comes from a folder also says when it is no longer needed. */
export type EdgeFunctions = Map<string, EdgeFunction> & { close?: () => void }

/** What the runtime says about a request it refuses or cannot serve: `sb-error-code` and a `{ code, message }` body. */
function failure(status: number, code: string, message: string, extra: Record<string, unknown> = {}): Response {
  return jsonResponse(status, { code, message, ...extra }, {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, x-client-info, apikey',
    'access-control-expose-headers': 'sb-error-code',
    'sb-error-code': code,
  })
}

const NOT_FOUND = (): Response => failure(404, 'NOT_FOUND', 'Requested function was not found')

/** Registry and dispatcher for edge functions, backing supabase.functions.invoke(). */
export class FunctionsHandler {
  constructor(
    private functions: EdgeFunctions,
    private env: FunctionContext['env'],
    private logs?: LogBuffer,
    /** Checks a bearer token's signature and expiry (HS256 with the project secret, or a registered signing key). */
    private verify?: (token: string) => Promise<Record<string, unknown> | null>
  ) {}

  /** Register (or replace) a function under `name`, served at /functions/v1/<name>. */
  register(name: string, fn: EdgeFunction): void {
    this.functions.set(name, fn)
  }

  /** Names of all registered functions. */
  list(): string[] {
    return [...this.functions.keys()]
  }

  /**
   * The runtime's own check, when the function asks for it (`verify_jwt`, on unless config.toml turns it off): there
   * must be a bearer token, it must be a JWT, and its signature and expiry must hold. Nothing else is looked at, not
   * even a role: the gateway in front of the runtime does not check keys, so a token signed by the project passes.
   */
  private async refuse(req: Request): Promise<{ response: Response } | { claims: Record<string, unknown> | null; token: string }> {
    const header = req.headers.get('authorization')
    const keyed = req.headers.get('sb-api-key') ?? req.headers.get('apikey')
    if (!header && !keyed) return { response: unauthorized('UNAUTHORIZED_NO_AUTH_HEADER', 'Missing authorization header') }
    const malformed = { response: unauthorized('UNAUTHORIZED_INVALID_JWT_FORMAT', 'Invalid JWT format') }
    let token: string | null = keyed
    if (header) {
      // A header that is there must be a bearer token. Only a new-style opaque key (no dots) hands over to the key header.
      const parts = header.trim().split(/\s+/)
      if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') return malformed
      token = /^sb_(publishable|secret)_[\w-]+$/.test(parts[1]) ? keyed : parts[1]
    }
    if (!token) return malformed
    let alg: unknown
    try {
      alg = JSON.parse(atob(token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'))).alg
    } catch {
      return malformed
    }
    if (typeof alg !== 'string' || !alg) return malformed
    if (alg !== 'HS256' && alg !== 'ES256' && alg !== 'RS256') {
      return { response: unauthorized('UNAUTHORIZED_UNSUPPORTED_TOKEN_ALGORITHM', `Unsupported JWT algorithm ${alg}`) }
    }
    const claims = (await this.verify?.(token)) ?? null
    if (this.verify && !claims) {
      return { response: unauthorized(alg === 'HS256' ? 'UNAUTHORIZED_LEGACY_JWT' : 'UNAUTHORIZED_ASYMMETRIC_JWT', 'Invalid JWT') }
    }
    return { claims, token }
  }

  /** Which function a request is for, and what it is handed: or the answer, when it may not call it. */
  private async admit(req: Request, ctx: RequestContext, url: URL): Promise<Response | { name: string; fn: EdgeFunction; forward: Request; ctx: FunctionContext }> {
    const name = url.pathname.replace(/^\/functions\/v1\/?/, '').split('/')[0]
    let auth = ctx
    let verified: string | undefined
    const fn = name && name !== 'main' ? this.functions.get(name) : undefined
    if (req.method !== 'OPTIONS' && fn?.verifyJwt !== false) {
      const checked = await this.refuse(req)
      if ('response' in checked) return checked.response
      verified = checked.token
      const role = checked.claims?.role
      auth = { role: typeof role === 'string' && ['anon', 'authenticated', 'service_role'].includes(role) ? role : 'anon', claims: checked.claims as RequestContext['claims'] }
    }
    if (!fn || name === '_internal') return NOT_FOUND()
    // The gateway strips its /functions/v1 prefix: the function sees /<name>/..., which is what a router such as Hono's basePath('/<name>') expects.
    const forward = new Request(`${url.origin}${url.pathname.slice('/functions/v1'.length) || '/'}${url.search}`, req)
    forward.headers.delete('sb-api-key') // (between the gateway and this check only)
    // What the function reads as Authorization is what was verified, never a header the check passed over
    if (verified && req.headers.get('authorization') !== `Bearer ${verified}`) forward.headers.set('authorization', `Bearer ${verified}`)
    const events = this.logs?.events
    return { name, fn, forward, ctx: { auth, env: this.env, log: events && ((level, message) => events.function(name, level, message)) } }
  }

  /** Dispatch a /functions/v1/<name> request to its handler. Errors are the runtime's: `{ code, message }` and `sb-error-code`. */
  async handle(req: Request, given: RequestContext, url: URL): Promise<Response> {
    const admitted = await this.admit(req, given, url)
    if (admitted instanceof Response) return admitted
    const { name, fn, forward, ctx } = admitted
    try {
      const run = () => Promise.resolve(fn(forward, ctx))
      const res = await (ctx.log && !fn.process ? runWithConsole(ctx.log, run) : run())
      if (!(res instanceof Response)) {
        ctx.log?.('error', 'the function did not return a Response')
        return failure(500, 'EDGE_FUNCTION_ERROR', 'Function exited due to an error (please check logs)')
      }
      return res.status < 500 ? res : withErrorCode(res)
    } catch (e) {
      return this.failed(name, ctx, e)
    }
  }

  /**
   * A WebSocket for a function: the socket of the function's process it has to be connected to, or the answer when it is
   * refused.
   */
  async connect(req: Request, url: URL): Promise<Response | { unix: string; path: string; headers: Record<string, string> }> {
    // (an OPTIONS request is let in without a token, but a handshake is always a GET)
    if (req.method !== 'GET') return failure(400, 'BAD_REQUEST', 'A WebSocket starts with a GET request')
    const admitted = await this.admit(req, { role: 'anon', claims: null }, url)
    if (admitted instanceof Response) return admitted
    const { name, fn, forward, ctx } = admitted
    if (!fn.process) return failure(400, 'BAD_REQUEST', 'This function does not take WebSockets')
    const at = new URL(forward.url)
    const headers = Object.fromEntries([...forward.headers].filter(([k]) => !/^(connection|upgrade|host|content-length|sec-websocket-.*)$/.test(k)))
    headers[CONTEXT] = JSON.stringify({ auth: ctx.auth }) // never one the client sent
    try {
      return { unix: await fn.process.socket(ctx), path: at.pathname + at.search, headers }
    } catch (e) {
      return this.failed(name, ctx, e)
    }
  }

  private failed(name: string, ctx: FunctionContext, e: unknown): Response {
    const message = e instanceof Error ? e.message : String(e)
    if (e instanceof FunctionFailure) {
      ctx.log?.('error', message)
      return failure(e.status, e.code, message)
    }
    if (message.startsWith('failed to load function')) {
      console.warn(`  warning: ${message}`)
      ctx.log?.('error', message)
      return failure(503, 'BOOT_ERROR', 'Function failed to start (please check logs)')
    }
    if (this.functions.get(name)?.process) console.error(`[functions/${name}] ${message}`)
    ctx.log?.('error', e instanceof Error && !this.functions.get(name)?.process ? (e.stack ?? message) : message)
    return failure(500, 'EDGE_FUNCTION_ERROR', 'Internal Server Error')
  }

  /** Put the secrets in `now` in place of those in `before`, for the next call of each function. */
  setSecrets(now: Record<string, string>, before: Record<string, string>): void {
    for (const k in before) if (this.env[k] === before[k]) delete this.env[k]
    Object.assign(this.env, now)
  }

  /** Take these names out of what the functions see. */
  forget(names: string[]): void {
    for (const name of names) delete this.env[name]
  }

  /** Stop the processes of functions that have their own. */
  close(): void {
    this.functions.close?.()
  }
}

function unauthorized(code: string, message: string): Response {
  // `msg` is kept, as the runtime keeps it, for old clients
  const res = failure(401, code, message, { msg: message })
  // the older relay marked what it refused itself this way, and functions-js turns it into a FunctionsRelayError
  res.headers.set('x-relay-error', 'true')
  return res
}

/** A 5xx a function sent itself is marked as the function's, so clients can tell it from the platform's. */
function withErrorCode(res: Response): Response {
  try {
    res.headers.set('sb-error-code', 'EDGE_FUNCTION_ERROR')
    const exposed = (res.headers.get('access-control-expose-headers') ?? '').split(',').map((h) => h.trim()).filter(Boolean)
    if (!exposed.some((h) => h.toLowerCase() === 'sb-error-code')) exposed.push('sb-error-code')
    res.headers.set('access-control-expose-headers', exposed.join(', '))
  } catch {
    // headers of a response from fetch() cannot be changed: the code is only a hint
  }
  return res
}

