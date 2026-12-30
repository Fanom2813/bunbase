/**
 * The program a function's own process runs. It is handed to `bun -e` as text (see process.ts), so that it also works
 * from a compiled bunbase: everything it needs has to be inside this one function.
 */

/** What a function's process tells the server. */
export type FromRunner = { ready: true } | { failed: string } | { idle: boolean } | { log: [level: string, message: string] }
/** What the server tells it. `stop` lets the requests under way finish. */
export type ToRunner = 'idle?' | 'stop'

/** Headers between the server and the process; neither the function nor the client sees them. */
export const CONTEXT = 'x-bunbase-context'
export const THREW = 'x-bunbase-threw'

export async function runner(contextHeader: string, threwHeader: string): Promise<void> {
  const [entry, unix] = process.argv.slice(-2)
  const say = (m: unknown): void => void process.send?.(m)
  const { inspect, format } = await import('node:util')
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    console[method] = (...args: unknown[]) => say({ log: [method === 'warn' ? 'warning' : method, format(...args)] })
  }

  // work that goes on after the answer
  let background = 0
  const waitUntil = (work: unknown): void => {
    background++
    Promise.resolve(work).catch((e) => console.error(e)).finally(() => background--)
  }
  ;(globalThis as any).EdgeRuntime = { waitUntil }

  let server: Bun.Server<unknown>
  const isIdle = () => background + server.pendingRequests + server.pendingWebSockets === 0
  process.on('disconnect', () => process.exit()) // the server is gone
  process.on('message', async (m) => {
    if (m === 'idle?') return say({ idle: isIdle() })
    void server.stop()
    for (let i = 0; i < 3000 && !isIdle(); i++) await Bun.sleep(50)
    process.exit()
  })

  try {
    const exported = (await import(entry)).default
    const plain = typeof exported === 'function'
    if (!plain && typeof exported?.fetch !== 'function') throw new Error('it has no `export default { fetch(req) { … } }`')
    server = Bun.serve({
      ...(plain ? {} : { websocket: exported.websocket }),
      unix,
      idleTimeout: 0,
      maxRequestBodySize: Number.MAX_SAFE_INTEGER,
      async fetch(req: Request, server: Bun.Server<unknown>) {
        const context = req.headers.get(contextHeader)
        req.headers.delete(contextHeader)
        try {
          const res = await (plain ? exported(req, { ...JSON.parse(context ?? '{}'), env: process.env }) : exported.fetch(req, server))
          if (res instanceof Response || req.headers.has('upgrade')) return res
          return new Response(null, { status: 500, headers: { [threwHeader]: 'no-response' } })
        } catch (e) {
          return new Response(e instanceof Error ? inspect(e) : String(e), { status: 500, headers: { [threwHeader]: 'error' } })
        }
      },
    } as Bun.Serve.Options<unknown>)
    say({ ready: true })
  } catch (e) {
    const text = e instanceof AggregateError ? e.errors.map(String).join('\n') : e instanceof Error && e.stack ? e.stack : String(e)
    say({ failed: text })
  }
}
