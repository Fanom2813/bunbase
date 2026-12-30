/**
 * The edge functions of a project folder: supabase/functions/<name>/index.ts, plain Bun code with
 * `export default { fetch(req) { … } }`. Bun itself does the rest: TypeScript, JSX, packages from
 * supabase/functions/package.json (or the function's own), and installing those that are missing.
 */
import { existsSync, type FSWatcher, watch } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { parseEnv } from 'node:util'
import type { EdgeFunction } from '../functions/handler.js'
import { FunctionProcess } from '../functions/process.js'

/**
 * Load edge-function secrets from supabase/functions/.env (KEY=VALUE lines, `#` comments, quotes, `export`). A function reads them from
 * process.env - the local equivalent of `supabase functions serve --env-file`.
 */
export async function loadFunctionEnv(projectDir: string): Promise<Record<string, string>> {
  const file = Bun.file(join(projectDir, 'supabase', 'functions', '.env'))
  if (!(await file.exists())) return {}
  return parseEnv(await file.text()) as Record<string, string>
}

/** Per-function options from config.toml [functions.<name>]. */
export interface LoadFunctionOptions {
  /** Skip loading when explicitly disabled. */
  enabled?: boolean
  /** Custom entrypoint path, relative to config.toml or to the project root. */
  entrypoint?: string
  /** `verify_jwt`: the function is served only to a request carrying a valid JWT (on unless false). */
  verifyJwt?: boolean
}

/** Options `functions deploy` sent along, by function name. What config.toml says goes first. */
export const DEPLOYED = '.deployed.json'
const ENTRIES = ['index.ts', 'index.tsx', 'index.js', 'index.jsx', 'index.mjs']

/** The functions of a folder. Each one's process starts with its first request. */
export class FunctionFolder extends Map<string, EdgeFunction> {
  readonly root: string
  private watcher?: FSWatcher
  private soon?: Timer

  constructor(private projectDir: string, private options: Record<string, LoadFunctionOptions> = {}) {
    super()
    this.root = join(projectDir, 'supabase', 'functions')
  }

  /** Look again at what is in the folder. Requests under way finish with the code they have. */
  async reload(): Promise<void> {
    const sent = await Bun.file(join(this.root, DEPLOYED)).json().catch(() => ({}))
    // (`_shared` and the like are no functions)
    const entries = await readdir(this.root, { withFileTypes: true }).catch(() => [])
    const folders = entries.filter((d) => d.isDirectory() && !/^[._]|^node_modules$/.test(d.name)).map((d) => d.name)
    const found = new Map<string, EdgeFunction>()
    // (one with an entrypoint in config.toml needs no folder of its name)
    for (const name of new Set([...folders, ...Object.keys(this.options).filter((n) => this.options[n].entrypoint)])) {
      const { enabled, entrypoint, verifyJwt = sent[name]?.verifyJwt } = this.options[name] ?? {}
      if (enabled === false) continue
      // Supabase's CLI reads it relative to config.toml
      const at = entrypoint ? [join(this.projectDir, 'supabase', entrypoint), join(this.projectDir, entrypoint)] : ENTRIES.map((f) => join(this.root, name, f))
      const entry = at.find((f) => existsSync(f))
      if (!entry) continue
      const own = new FunctionProcess(name, entry)
      const fn: EdgeFunction = (req, ctx) => own.handler(req, ctx)
      fn.process = own
      if (verifyJwt === false) fn.verifyJwt = false
      found.set(name, fn)
    }
    this.stop()
    this.clear()
    for (const [name, fn] of found) this.set(name, fn)
  }

  /** Reload when a file changes. `changed` is told first. */
  watch(changed?: () => Promise<void>): void {
    if (this.watcher || !existsSync(this.root)) return
    this.watcher = watch(this.root, { recursive: true }, (_event, file) => {
      if (file && file.split(sep).some((part) => part === 'node_modules' || part === '.git' || part.startsWith('.deploy-'))) return
      clearTimeout(this.soon)
      this.soon = setTimeout(async () => {
        try {
          await changed?.()
          await this.reload()
        } catch (e) {
          console.warn(`  warning: the edge functions were not reloaded: ${(e as Error).message}`)
        }
      }, 100)
    })
  }

  private stop(): void {
    for (const fn of this.values()) fn.process?.stop()
  }

  close(): void {
    clearTimeout(this.soon)
    this.watcher?.close()
    this.stop()
  }
}

/** The edge functions under supabase/functions/, keyed by name. */
export async function loadFunctions(projectDir: string, options: Record<string, LoadFunctionOptions> = {}): Promise<FunctionFolder> {
  const functions = new FunctionFolder(projectDir, options)
  await functions.reload()
  return functions
}
