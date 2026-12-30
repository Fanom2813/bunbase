/**
 * One edge function in a Bun process of its own: started by its first request, stopped when it has been idle for a
 * while. So a function that crashes, never ends or uses much memory does not take the server with it, and it sees its
 * own environment, not the server's.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { denoNotes } from './deno-notes.js'
import type { EdgeFunction, FunctionContext } from './handler.js'
import { CONTEXT, type FromRunner, runner, THREW, type ToRunner } from './runner.js'

/** In milliseconds. */
export const LIMITS = {
  /** Longest a function may take to start. The first start may have to install packages. */
  start: 120_000,
  /** Longest it may take to begin its answer, as on Supabase. */
  answer: 150_000,
  /** Stopped after this long without work. */
  idle: 30_000,
  /** A process that does not say within this time whether it is idle is stuck. */
  stuck: 5_000,
}

/** The parts of the server's environment a function gets: what Bun needs to run and to install packages. */
const PASSED_ON = ['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'TZ', 'SystemRoot', 'BUN_INSTALL', 'BUN_INSTALL_CACHE_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'NPM_CONFIG_REGISTRY']

/** {@link PASSED_ON} as this server has them. */
export function baseEnv(): Record<string, string> {
  return Object.fromEntries(PASSED_ON.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]!]])))
}

/**
 * Names that change what Bun or the system loads (BUN_OPTIONS, LD_PRELOAD, PATH, …). Whoever may write to the project's files
 * may set them; the secrets API may not, since its key is no permission to run code on the server.
 */
export const steersRuntime = (name: string): boolean =>
  /^(BUN|NODE|NPM|LD|DYLD|XDG|GIT|SSL|MALLOC)_|_PROXY$|^(COMSPEC|SHELL|IFS|ENV|BASH_ENV)$/i.test(name) || PASSED_ON.some((k) => k.toLowerCase() === name.toLowerCase())

/** Answers with this status and code instead of the function's. */
export class FunctionFailure extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

/** {@link denoNotes} as they are shown. */
const forBun = (notes: string[]): string => `Functions run on Bun, and this one was written for Deno. What to change:\n${notes.map((n) => `    ${n}`).join('\n')}`

interface Running {
  proc: Bun.Subprocess
  socket: string
  /** resolves to whether it has nothing left to do; null when it does not answer */
  isIdle: () => Promise<boolean | null>
  tell: (m: ToRunner) => void
}

/** Most function processes kept at once; each takes about 5 MB. A new one first stops the one used longest ago that has nothing to do. */
const MAX_LIVE = 8
const live = new Set<FunctionProcess>()
/** Processes that exist, also those told to stop that are finishing what they have. A start waits while there are this many. */
const HARD_LIMIT = MAX_LIVE * 2
let alive = 0

export class FunctionProcess {
  /** requests under way */
  private active = 0
  private used = 0
  /** held a WebSocket, whose end we do not see */
  private pinned = false
  private running?: Promise<Running>
  private env?: string
  private idle?: Timer
  private log?: FunctionContext['log']

  constructor(private name: string, private entry: string) {}

  readonly handler: EdgeFunction = async (req, ctx) => {
    this.active++
    try {
      return await this.answer(req, ctx)
    } finally {
      this.active--
      this.used = performance.now()
    }
  }

  private async answer(...[req, ctx]: Parameters<EdgeFunction>): Promise<Response> {
    const running = await this.start(ctx)
    const headers = new Headers(req.headers)
    headers.set(CONTEXT, JSON.stringify({ auth: ctx.auth }))
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), LIMITS.answer)
    let res: Response
    try {
      res = await fetch(req.url, {
        unix: running.socket,
        method: req.method,
        headers,
        body: req.body,
        redirect: 'manual',
        decompress: false,
        timeout: false,
        signal: AbortSignal.any([req.signal, timeout.signal]),
      } as BunFetchRequestInit)
    } catch (e) {
      if (timeout.signal.aborted) {
        void this.stopIfStuck(running)
        throw new FunctionFailure(504, 'IDLE_TIMEOUT', 'Request idle timeout limit (150s) reached')
      }
      if (req.signal.aborted) throw e
      throw new FunctionFailure(500, 'WORKER_ERROR', 'Function exited due to an error (please check logs)')
    } finally {
      clearTimeout(timer)
      this.touch()
    }
    const threw = res.headers.get(THREW)
    if (threw === 'no-response') return undefined as unknown as Response
    if (threw) throw new Error(await res.text())
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers })
  }

  /** Where a WebSocket for this function has to go. */
  async socket(ctx: FunctionContext): Promise<string> {
    this.pinned = true
    const { socket } = await this.start(ctx)
    this.touch()
    return socket
  }

  /** Stop it once the requests under way are done. The next one starts it anew. */
  stop(now = false): void {
    clearTimeout(this.idle)
    live.delete(this)
    this.pinned = false
    const running = this.running
    this.running = undefined
    void running?.then((r) => (now ? r.proc.kill('SIGKILL') : r.tell('stop')), () => {})
  }

  private start(ctx: FunctionContext): Promise<Running> {
    this.log = ctx.log
    const env = JSON.stringify(ctx.env)
    if (this.running && env !== this.env) this.stop() // a secret was changed
    if (this.running) return this.running
    this.env = env
    this.makeRoom()
    live.add(this)
    const notes = denoNotes(this.entry)
    const running = this.spawn(ctx).then(
      async (r) => {
        // it starts, but would fail (or catch the error and hide it) once it gets to that line
        const found = await notes
        if (found.length) this.write('warning', forBun(found))
        return r
      },
      async (e: Error) => {
        if (this.running === running) {
          this.running = undefined
          live.delete(this)
        }
        const found = await notes
        throw new Error(`failed to load function "${this.name}": ${e.message}${found.length ? `\n  ${forBun(found)}` : ''}`)
      }
    )
    return (this.running = running)
  }

  private makeRoom(): void {
    if (live.size < MAX_LIVE) return
    let oldest: FunctionProcess | undefined
    for (const p of live) if (p.active === 0 && !p.pinned && (!oldest || p.used < oldest.used)) oldest = p
    oldest?.stop() // none: all at work, and one more is better than a refused request
  }

  private async spawn(ctx: FunctionContext): Promise<Running> {
    const env = Object.assign(baseEnv(), { SUPABASE_FUNCTION_SLUG: this.name, SB_EXECUTION_ID: crypto.randomUUID() }, ctx.env, { BUN_BE_BUN: '1' }) // (a compiled bunbase is Bun, too)
    // only we can open this folder; a socket's path may not be longer than 104 characters
    const folder = mkdtempSync(join(tmpdir().length < 70 ? tmpdir() : '/tmp', 'bunbase-fn-'))
    const socket = join(folder, 's')

    for (let i = 0; alive >= HARD_LIMIT && i < 1500; i++) await Bun.sleep(100)
    let started!: (r: Running) => void, failed!: (e: Error) => void
    const ready = new Promise<Running>((resolve, reject) => ([started, failed] = [resolve, reject]))
    let answerIdle: ((idle: boolean) => void) | undefined
    const proc = Bun.spawn([process.execPath, '--install=fallback', '--no-env-file', '-e', `await (${runner})(${JSON.stringify(CONTEXT)}, ${JSON.stringify(THREW)})`, '--', this.entry, socket], {
      cwd: dirname(this.entry),
      env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      serialization: 'json',
      ipc: (m: FromRunner) => {
        if ('log' in m) this.write(...m.log)
        else if ('idle' in m) answerIdle?.(m.idle)
        else if ('failed' in m) failed(new Error(m.failed))
        else started(running)
      },
      onExit: (_proc, code, signal) => {
        alive--
        rmSync(folder, { recursive: true, force: true })
        failed(new Error(`its process ended (${signal ?? code}) before it was ready`))
        void this.running?.then((r) => r.proc === proc && ((this.running = undefined), live.delete(this)), () => {})
      },
    })
    alive++ // (onExit cannot come before this: it is called from the event loop)
    proc.unref()
    const running: Running = {
      proc,
      socket,
      tell: (m) => {
        try {
          proc.send(m)
        } catch {
          // already gone
        }
      },
      isIdle: () => {
        const answer = new Promise<boolean>((r) => (answerIdle = r))
        running.tell('idle?')
        return Promise.race([answer, Bun.sleep(LIMITS.stuck).then(() => null)])
      },
    }
    void this.copy(proc.stdout, 'info')
    void this.copy(proc.stderr, 'error')
    const timer = setTimeout(() => failed(new Error(`it was not ready within ${LIMITS.start / 1000} seconds`)), LIMITS.start)
    try {
      return await ready
    } catch (e) {
      proc.kill('SIGKILL')
      throw e
    } finally {
      clearTimeout(timer)
    }
  }

  private touch(): void {
    clearTimeout(this.idle)
    this.idle = setTimeout(async () => {
      const running = await this.running?.catch(() => undefined)
      if (!running) return
      const timer = this.idle
      const idle = await running.isIdle()
      if (timer !== this.idle) return // it was called meanwhile
      if (idle === false) this.touch()
      else this.stop(idle === null)
    }, LIMITS.idle)
    this.idle.unref()
  }

  private async stopIfStuck(running: Running): Promise<void> {
    if ((await running.isIdle()) !== null) return
    this.write('error', 'the function does not respond any more, so its process was ended')
    running.proc.kill('SIGKILL')
  }

  private write(level: string, message: string): void {
    const line = `[functions/${this.name}] ${message}`
    if (level === 'error') console.error(line)
    else if (level === 'warning') console.warn(line)
    else console.log(line)
    this.log?.(level, message)
  }

  /** What it writes without `console`, and what Bun says when it crashes. */
  private async copy(stream: ReadableStream<Uint8Array>, level: string): Promise<void> {
    const decoder = new TextDecoder()
    let rest = ''
    for await (const chunk of stream) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n')
      rest = lines.pop()!.slice(-10_000)
      const text = lines.join('\n').trim()
      if (text) this.write(level, text)
    }
    if (rest.trim()) this.write(level, rest.trim())
  }
}
