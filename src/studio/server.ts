/**
 * Serves Supabase Studio on its own port, as `supabase start` does: the prebuilt
 * pages from the pack, and their API from the backend in this process.
 */
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { safeEqualBytes } from '../crypto.js'
import type { BunbaseBackend } from '../index.js'
import { StudioApi, type StudioApiOptions } from './api.js'
import { LOGO_SVG } from './logo.js'
import type { StudioPack } from './pack.js'
import { openStudio } from './release.js'

export interface StudioOptions extends StudioApiOptions {
  port: number
  host?: string
  /** the backend's own port, and its public URL when one is configured */
  apiPort: number
  apiUrl?: string
  /** ask for the key on this computer too; by default only when `apiUrl` is a public address */
  login?: boolean
  log?: (msg: string) => void
  /** where the pages come from; the release this version is pinned to by default */
  pages?: () => Promise<StudioPack>
}

export interface RunningStudio {
  url: string
  port: number
  close: () => Promise<void>
  /** what answers its calls */
  api: StudioApi
}

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  xml: 'application/xml',
  wasm: 'application/wasm',
  webmanifest: 'application/manifest+json',
}

export const SECURITY = {
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
}

export const isLoopback = (host: string) => /^(localhost|127(\.\d{1,3}){3}|\[?::1\]?)$/i.test(host)
const FORWARDED = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'forwarded', 'via']

/** Whether the browser runs on this computer, as far as the request shows. */
function isFromHere(req: Request, url: URL, address: string | undefined): boolean {
  const from = address?.replace(/^::ffff:/, '')
  return !!from && isLoopback(from) && isLoopback(url.hostname) && !FORWARDED.some((h) => req.headers.has(h))
}

const gzipAsync = promisify(gzip)

/** A JSON answer made smaller for the network. A schema listing is hundreds of KB, and shrinks to a tenth. */
async function compressJson(req: Request, res: Response): Promise<Response> {
  if (!/\bgzip\b/.test(req.headers.get('accept-encoding') ?? '') || !res.headers.get('content-type')?.startsWith('application/json')) return res
  if (!res.body || res.headers.has('content-encoding')) return res
  const body = await res.bytes()
  const headers = new Headers(res.headers)
  headers.append('vary', 'accept-encoding')
  if (body.length < 1400) return new Response(body, { status: res.status, headers }) // fits one packet as it is
  headers.set('content-encoding', 'gzip')
  headers.delete('content-length')
  // level 1, on zlib's own thread: nearly as small, and the server goes on answering
  return new Response(await gzipAsync(body, { level: 1 }), { status: res.status, headers })
}

/**
 * Whether the visitor may use Studio, which can do anything to the database. On this
 * computer no login is needed. All three signs must agree: the connection comes from
 * here, the address in the browser is this computer (else a web page could point its
 * own name at 127.0.0.1), and no proxy passed it on. Anyone else gives the
 * service_role key as the password.
 *
 * A proxy on this computer can hide all three (nginx does by default), so a deployed
 * server sets `login`, and then everyone gives the key.
 */
export function isAllowed(req: Request, url: URL, address: string | undefined, key: string, login = false): boolean {
  if (!login && isFromHere(req, url, address)) return true
  const [scheme, value = ''] = (req.headers.get('authorization') ?? '').split(' ')
  let given = ''
  if (/^basic$/i.test(scheme)) {
    const pair = Buffer.from(value, 'base64').toString()
    given = pair.slice(pair.indexOf(':') + 1)
  } else if (/^bearer$/i.test(scheme)) given = value // for a coding assistant using /api/mcp
  return safeEqualBytes(Buffer.from(given), Buffer.from(key))
}

/**
 * An API call from a page of another site, which the browser would send with this
 * visitor's login. Reads count too, as some run SQL; only the pages may be linked to.
 */
export function isCrossOrigin(req: Request): boolean {
  if (/^(GET|HEAD|OPTIONS)$/.test(req.method) && !new URL(req.url).pathname.startsWith('/api/')) return false
  const site = req.headers.get('sec-fetch-site')
  if (site) return site !== 'same-origin' && site !== 'none'
  const origin = req.headers.get('origin')
  if (!origin) return false
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host')
  return URL.parse(origin)?.host !== host
}

function page(title: string, text: string, status: number): Response {
  const safe = (s: string) => s.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`)
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="3"><title>Bunbase</title>
<style>body{font:16px system-ui;display:grid;place-content:center;min-height:90vh;text-align:center;color-scheme:light dark}p{opacity:.7;max-width:36rem}</style>
<div>${LOGO_SVG}</div><h1>${safe(title)}</h1><p>${safe(text)}</p>`,
    { status, headers: { 'content-type': TYPES.html, 'cache-control': 'no-store', 'retry-after': '3' } }
  )
}

/**
 * Studio's pages, opened on the first visit.
 * @param inject put at the start of the page's head
 */
export function studioPages(from: (() => Promise<StudioPack>) | undefined, log: (m: string) => void, inject = ''): (req: Request, url: URL) => Promise<Response> {
  let pack: StudioPack | undefined
  let failed = ''
  let retryAt = 0
  let loading: Promise<void> | undefined
  const load = (): Promise<void> =>
    (loading ??= (from ?? (() => openStudio(log)))()
      .then(
        (p) => {
          pack = p
          failed = ''
        },
        (e) => {
          failed = e instanceof Error ? e.message : String(e)
          retryAt = Date.now() + 30_000
          log(`Studio's pages are not available: ${failed}`)
        }
      )
      .finally(() => (loading = undefined)))

  return async (req: Request, url: URL): Promise<Response> => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', { status: 405 })
    if (!pack) {
      if (failed && Date.now() < retryAt) return page('Studio could not be downloaded', `${failed}. It is tried again shortly. The API is not affected.`, 503)
      // at once when they came with Bunbase; a source checkout downloads them on the first visit
      await Promise.race([load(), Bun.sleep(2000)])
    }
    if (!pack) {
      return page('Getting Studio ready', 'Its pages are being downloaded. This happens once, and takes about a minute.', 503)
    }
    let path: string
    try {
      path = decodeURIComponent(url.pathname).slice(1)
    } catch {
      return new Response('Bad request', { status: 400 })
    }
    const file = path && pack.has(path) ? path : undefined
    // the pages are one app that reads the address itself; only a missing file is a 404
    if (!file && (path.startsWith('assets/') || path.startsWith('_') || /\.[a-z0-9]{2,5}$/i.test(path.split('/').at(-1)!))) {
      return new Response('Not found', { status: 404 })
    }
    const name = file ?? '_shell.html'
    const { body, encoding } = await pack.read(name, !(inject && name === '_shell.html') && /\bbr\b/.test(req.headers.get('accept-encoding') ?? ''))
    const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
    const headers: Record<string, string> = { vary: 'accept-encoding' }
    let content = body
    // names under assets/ change with their content
    if (name.startsWith('assets/')) headers['cache-control'] = 'public, max-age=31536000, immutable'
    else {
      // The others are asked for on every visit (the SQL editor alone is 850 KB): the browser
      // says which one it has, and gets it again only when it is another.
      content = body instanceof Blob ? await body.bytes() : body
      if (name === '_shell.html' && inject) content = Buffer.from(Buffer.from(content as Uint8Array).toString().replace('<head>', () => `<head>${inject}`))
      headers['cache-control'] = 'no-cache'
      headers.etag = `"${Bun.hash(content).toString(36)}${encoding ? `-${encoding}` : ''}"`
      // a proxy that compresses marks the tag as weak (W/)
      const known = req.headers.get('if-none-match')?.split(',').map((t) => t.trim().replace(/^W\//, ''))
      if (known?.includes(headers.etag)) return new Response(null, { status: 304, headers })
    }
    headers['content-type'] = TYPES[ext] ?? (Bun.file(name).type || 'application/octet-stream')
    if (encoding) headers['content-encoding'] = encoding
    return new Response(content as BodyInit, { headers })
  }
}

export function startStudio(backend: BunbaseBackend, opts: StudioOptions): RunningStudio {
  if (backend.db.engine.minimalBootstrap) throw new Error('Studio needs a full PostgreSQL: start with --engine native or wasm')
  const api = new StudioApi(backend, opts)
  const log = opts.log ?? (() => {})
  const hostname = opts.host ?? '127.0.0.1'
  const login = opts.login ?? (opts.apiUrl !== undefined && !isLoopback(new URL(opts.apiUrl).hostname))

  const servePage = studioPages(opts.pages, log)

  const respond = async (req: Request, server: Bun.Server<undefined>): Promise<Response> => {
    const url = new URL(req.url)
    const address = server.requestIP(req)?.address
    if (!isAllowed(req, url, address, backend.serviceRoleKey, login)) {
      return new Response('Sign in with any user name and the service_role key as the password.', {
        status: 401,
        headers: { 'www-authenticate': 'Basic realm="Bunbase Studio", charset="UTF-8"' },
      })
    }
    if (isCrossOrigin(req)) return Response.json({ message: 'Cross-origin request refused' }, { status: 403 })
    if (url.pathname.startsWith('/api/')) {
      const protocol = req.headers.get('x-forwarded-proto') === 'https' ? 'https' : 'http'
      const res = await api.handle(req, url, opts.apiUrl ?? `${protocol}://${url.hostname}:${opts.apiPort}`)
      if (!res.headers.has('cache-control')) res.headers.set('cache-control', 'no-store')
      return !login && isFromHere(req, url, address) ? res : compressJson(req, res)
    }
    return servePage(req, url)
  }

  const server = Bun.serve({
    port: opts.port,
    hostname,
    idleTimeout: 255,
    async fetch(req, server) {
      const res = await respond(req, server)
      for (const [name, value] of Object.entries(SECURITY)) res.headers.set(name, value)
      return res
    },
    error(e) {
      log(`studio: ${e.message}`)
      return new Response('Internal Server Error', { status: 500 })
    },
  })
  return { url: `http://${hostname}:${server.port}`, port: server.port!, api, close: () => server.stop(true) }
}
