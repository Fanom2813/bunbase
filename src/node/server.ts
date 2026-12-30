/**
 * HTTP and WebSocket server on `Bun.serve`: forwards requests to the backend's
 * fetch handler and connects /realtime/v1 sockets to the realtime engine.
 */
import type { FunctionsHandler } from '../functions/handler.js'
import type { RealtimeEngine, RealtimeHub } from '../realtime/engine.js'

/** The slice of a backend that the server needs. */
export interface ServableBackend {
  /** HTTP request handler; the server forwards every non-upgrade request here */
  fetch: (req: Request, url: URL) => Promise<Response>
  /** edge functions, for the WebSockets they take */
  functions?: Pick<FunctionsHandler, 'connect'>
  /** realtime engine the server hands accepted websocket connections to */
  realtime: RealtimeEngine
}

/** Options for {@link serve}. */
export interface ServeOptions {
  /** Port to bind (0 picks a free one). Defaults to 54321. */
  port?: number
  /** Host to bind. Defaults to 127.0.0.1 (loopback only). */
  host?: string
}

/** A running server plus its resolved address and a shutdown hook. */
export interface RunningServer {
  server: Bun.Server<WsData>
  /** The actually-bound port (may differ from the requested one when 0 is passed). */
  port: number
  url: string
  close: () => Promise<void>
}

/**
 * First free port at or after `startPort` (scanning up to `maxTries`), or null
 * if none. Used so `start` skips a port that's already in use instead of
 * crashing with EADDRINUSE.
 */
export async function findAvailablePort(startPort: number, host = '127.0.0.1', maxTries = 20): Promise<number | null> {
  for (let port = startPort; port < startPort + maxTries; port++) {
    try {
      Bun.listen({ hostname: host, port, socket: { data() {} } }).stop(true)
      return port
    } catch {
      // in use: try the next one
    }
  }
  return null
}

/** Per-connection state Bun carries through the websocket lifecycle callbacks. */
interface WsData {
  /** set for a socket of an edge function: the connection to its process */
  upstream?: { socket: WebSocket; waiting: (string | ArrayBuffer)[] }
  vsn: string
  apikey?: string
  /** Realtime session, created on `open` and driven by `message`/`close`. */
  session?: { onMessage: (data: string | Uint8Array) => void; onClose: () => void }
}

/**
 * Serve a backend over HTTP and WebSockets.
 *
 * @throws if the port is already in use (EADDRINUSE) or binding otherwise fails.
 */
export async function serve(backend: ServableBackend, opts: ServeOptions = {}): Promise<RunningServer> {
  const host = opts.host ?? '127.0.0.1'
  const port = opts.port ?? 54321
  let server: Bun.Server<WsData>
  try {
    server = listen(backend, host, port)
  } catch (e) {
    if ((e as { code?: string }).code !== 'EADDRINUSE') throw e
    throw new Error(`port ${port} is already in use — pass --port <n> to choose another`)
  }
  return {
    server,
    port: server.port!,
    url: `http://${host}:${server.port}`,
    close: () => server.stop(true),
  }
}

const MAX_BODY = 128 * 1024 * 1024

/** Requests whose body goes to storage as it arrives. Everything else is read into memory. */
function isUpload(method: string, path: string): boolean {
  try {
    path = decodeURIComponent(path) // as the router does: `/object/%6cist/x` is a list
  } catch {
    return false
  }
  if (/^\/storage\/v1\/(upload\/resumable|s3)(\/|$)/.test(path)) return true
  if (method === 'PUT' && path.startsWith('/storage/v1/object/upload/sign/')) return true
  return (method === 'POST' || method === 'PUT') && /^\/storage\/v1\/object\/(?!(list|move|copy|sign|info|upload)(\/|$))/.test(path)
}

/** Whether the body is over {@link MAX_BODY}, or of unknown size. */
function hasLargeBody(req: Request): boolean {
  if (req.method === 'GET' || req.method === 'HEAD') return false // Bun gives these no body
  const declared = req.headers.get('content-length')
  return declared !== null ? !(Number(declared) <= MAX_BODY) : req.headers.has('transfer-encoding')
}

/** The request, failing once its body passes {@link MAX_BODY}. */
function withBodyLimit(req: Request): Request {
  let size = 0
  const body = req.body?.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, out) {
        if ((size += chunk.length) > MAX_BODY) throw new Error('request body too large')
        out.enqueue(chunk)
      },
    })
  )
  return new Request(req.url, { method: req.method, headers: req.headers, body, signal: req.signal })
}

/** Codes 1005 and 1006 say that there was none, or no goodbye: they can't be sent. */
const closeCode = (code: number): number => (code === 1000 || (code >= 3000 && code < 5000) ? code : 1000)

/** Join a client's WebSocket with one to the function's process, once the function has taken it. */
async function connectFunction(functions: Pick<FunctionsHandler, 'connect'>, req: Request, url: URL, server: Bun.Server<WsData>): Promise<Response | undefined> {
  const to = await functions.connect(req, url)
  if (to instanceof Response) return to
  const protocols = req.headers.get('sec-websocket-protocol')?.split(',').map((p) => p.trim())
  const socket = new (WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket)(`ws+unix://${to.unix}:${to.path}`, { headers: to.headers, protocols })
  socket.binaryType = 'arraybuffer'
  const waiting: (string | ArrayBuffer)[] = []
  socket.onmessage = (e) => void waiting.push(e.data)
  const taken = await new Promise<boolean>((done) => {
    socket.onopen = () => done(true)
    socket.onerror = socket.onclose = () => done(false)
  })
  if (!taken) return new Response('the function did not take the WebSocket', { status: 502 })
  const headers = socket.protocol ? { 'sec-websocket-protocol': socket.protocol } : undefined
  if (server.upgrade(req, { data: { vsn: '', upstream: { socket, waiting } }, headers })) return undefined
  socket.close()
  return new Response('upgrade failed', { status: 400 })
}

function listen(backend: ServableBackend, hostname: string, port: number): Bun.Server<WsData> {
  // never compressed: the messages are short
  const hub: RealtimeHub = {
    publish: (room, data) => void server.publish(room, data, false),
    listeners: (room) => server.subscriberCount(room),
  }
  const server: Bun.Server<WsData> = Bun.serve({
    port,
    hostname,
    // Bun drops a request that stays silent this long, 10 s by default: too
    // short for a slow query or edge function. 255 is the highest it takes.
    idleTimeout: 255,
    // Bun refuses bodies over 128 MB by default. Uploads have their own limits
    // and are never held in memory; everything else keeps 128 MB.
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    async fetch(req, server) {
      const url = new URL(req.url)
      if (url.pathname.startsWith('/realtime/v1') && req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        // as Realtime: a key in the header wins over one in the URL, and a key it refuses fails the handshake with 401
        const apikey = req.headers.get('x-api-key') ?? url.searchParams.get('apikey') ?? undefined
        const refused = await backend.realtime.authorizeConnect(apikey)
        if (refused) return refused
        const ok = server.upgrade(req, { data: { vsn: url.searchParams.get('vsn') ?? '1.0.0', apikey } })
        return ok ? undefined : new Response('upgrade failed', { status: 400 })
      }
      // The client's address, for the auth rate limits. The header is ours alone:
      // one sent by the client would let it dodge the limiter with a new
      // address on every request. Looked up only where it is read.
      if (/^\/(auth|functions)\/v1/.test(url.pathname)) {
        req.headers.set('x-bunbase-remote-addr', server.requestIP(req)?.address ?? 'unknown')
      } else {
        req.headers.delete('x-bunbase-remote-addr')
      }
      if (req.method === 'GET' && url.pathname.startsWith('/functions/v1/') && req.headers.get('upgrade')?.toLowerCase() === 'websocket' && backend.functions) {
        return connectFunction(backend.functions, req, url, server)
      }
      return backend.fetch(hasLargeBody(req) && !isUpload(req.method, url.pathname) ? withBodyLimit(req) : req, url)
    },
    websocket: {
      data: {} as WsData,
      open(ws) {
        const { upstream } = ws.data
        if (upstream) {
          const { socket, waiting } = upstream
          for (const m of waiting) ws.send(m)
          socket.onmessage = (e) => void ws.send(e.data)
          socket.onclose = (e) => ws.close(closeCode(e.code), e.reason)
          if (socket.readyState !== WebSocket.OPEN) ws.close()
          return
        }
        ws.data.session = backend.realtime.connect(
          {
            send: (data) => void ws.send(data),
            close: (code, reason) => ws.close(code, reason),
            pubsub: {
              hub,
              subscribe: (room) => ws.subscribe(room),
              unsubscribe: (room) => ws.unsubscribe(room),
              publish: (room, data) => void ws.publish(room, data),
            },
          },
          { vsn: ws.data.vsn, apikey: ws.data.apikey }
        )
      },
      message(ws, message) {
        if (ws.data.upstream) return ws.data.upstream.socket.send(message)
        ws.data.session?.onMessage(typeof message === 'string' ? message : new Uint8Array(message))
      },
      close(ws, code, reason) {
        ws.data.upstream?.socket.close(closeCode(code), reason)
        ws.data.session?.onClose()
      },
    },
  })
  return server
}
