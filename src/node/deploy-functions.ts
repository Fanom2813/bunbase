/**
 * `bunbase functions deploy`: sends functions to a running server, which puts them in its own supabase/functions/.
 * Whoever may do this runs code on that server, so it takes a token of its own (BUNBASE_DEPLOY_TOKEN), and without one
 * the server takes nothing.
 */
import { mkdir, mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { safeEqual } from '../crypto.js'
import { baseEnv } from '../functions/process.js'
import { ConfigError } from './config-toml.js'
import { DEPLOYED, type FunctionFolder, type LoadFunctionOptions } from './load-functions.js'

export const DEPLOY_PATH = '/bunbase/v1/functions'
const MIN_TOKEN = 32
const NAME = /^[A-Za-z][A-Za-z0-9_-]*$/
/** Files beside the functions that belong to all of them. */
const COMMON = ['package.json', 'bun.lock', 'bunfig.toml', 'tsconfig.json']

/** What is sent with the files. */
interface Manifest {
  /** the functions sent, each replaced as a whole */
  functions: Record<string, { verifyJwt?: boolean }>
  /** remove the functions that are not sent */
  prune?: boolean
}

export function checkDeployToken(token: string | undefined): string | undefined {
  if (token && token.length < MIN_TOKEN) throw new ConfigError(`BUNBASE_DEPLOY_TOKEN must have at least ${MIN_TOKEN} characters: whoever knows it can run code on this server`)
  return token || undefined
}

/** Write a first function to start from. Returns its path. */
export async function newFunction(dir: string, name: string): Promise<string> {
  if (!NAME.test(name)) throw new ConfigError('a function\'s name has letters, digits, "-" and "_", and starts with a letter')
  const file = join(dir, 'supabase', 'functions', name, 'index.ts')
  if (existsSync(dirname(file))) throw new ConfigError(`${dirname(file)} is already there`)
  await Bun.write(file, `export default {
  async fetch(req: Request): Promise<Response> {
    const { name = 'world' } = await req.json().catch(() => ({}))
    return Response.json({ message: \`Hello \${name}!\` })
  },
}
`)
  return file
}

/** Send functions of the project in `dir`: those named, or all. Returns their names. */
export async function deployFunctions(dir: string, to: { url: string; token: string }, names: string[], options: Record<string, LoadFunctionOptions>, prune = false): Promise<string[]> {
  const root = join(dir, 'supabase', 'functions')
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  const folders = entries.filter((e) => e.isDirectory() && !/^\.|^node_modules$/.test(e.name)).map((e) => e.name)
  const all = folders.filter((n) => !n.startsWith('_') && options[n]?.enabled !== false)
  for (const n of names) if (!all.includes(n)) throw new ConfigError(`there is no function "${n}" in ${root}`)
  if (prune && names.length) throw new ConfigError('--prune goes with deploying all functions, not some')
  const chosen = names.length ? names : all
  if (!chosen.length) throw new ConfigError(`there are no functions in ${root}`)

  const form = new FormData()
  const manifest: Manifest = { functions: {}, prune }
  for (const n of chosen) {
    if (options[n]?.entrypoint) throw new ConfigError(`"${n}" has its own entrypoint in config.toml: deploy takes functions with an index file in their folder`)
    manifest.functions[n] = { verifyJwt: options[n]?.verifyJwt }
  }
  form.set('manifest', JSON.stringify(manifest))
  const add = (file: string) => form.append('file', Bun.file(join(root, file)), encodeURIComponent(file.split(sep).join('/')))
  for (const f of COMMON) if (existsSync(join(root, f))) add(f)
  for (const folder of [...folders.filter((n) => n.startsWith('_')), ...chosen]) {
    for (const e of await readdir(join(root, folder), { recursive: true, withFileTypes: true })) {
      const file = relative(root, join(e.parentPath, e.name))
      // secrets stay here, and packages are installed there
      if (e.isFile() && !file.split(sep).some((part) => part === 'node_modules' || part.startsWith('.'))) add(file)
    }
  }
  const res = await fetch(new URL(DEPLOY_PATH, to.url), { method: 'POST', headers: { authorization: `Bearer ${to.token}` }, body: form })
  if (!res.ok) throw new ConfigError(`${to.url} refused the functions (${res.status}): ${((await res.json().catch(() => ({}))) as { message?: string }).message ?? 'is it a bunbase server?'}`)
  return chosen
}

/**
 * The server's side: answers the requests of {@link deployFunctions}.
 * @param access the project's access token, which may do this too
 */
export function deployReceiver(functions: FunctionFolder, token: string | undefined, access: () => string | undefined = () => undefined): (req: Request) => Promise<Response> {
  const { root } = functions
  const refuse = (status: number, message: string) => Response.json({ message }, { status })
  let turn: Promise<unknown> = Promise.resolve()

  async function receive(req: Request): Promise<Response> {
    const form = await req.formData().catch(() => null)
    const manifest = JSON.parse(String(form?.get('manifest') ?? 'null')) as Manifest | null
    const names = Object.keys(manifest?.functions ?? {})
    if (!form || !manifest || !names.length || !names.every((n) => NAME.test(n))) return refuse(400, 'this is not a deploy request')

    await mkdir(root, { recursive: true })
    const staging = await mkdtemp(join(root, '.deploy-'))
    try {
      const shared = new Set<string>()
      for (const file of form.getAll('file')) {
        if (typeof file === 'string') return refuse(400, 'this is not a deploy request')
        const path = decodeURIComponent(file.name)
        const parts = path.split('/')
        const [top] = parts
        const known = parts.length === 1 ? COMMON.includes(top) : names.includes(top) || /^_[\w-]*$/.test(top)
        if (!known || parts.some((p) => !p || p.startsWith('.') || p === 'node_modules' || /[\\:\0]/.test(p))) return refuse(400, `not a file a function can have: ${path}`)
        if (parts.length > 1 && top.startsWith('_')) shared.add(top)
        await mkdir(dirname(join(staging, path)), { recursive: true })
        await Bun.write(join(staging, path), file)
      }
      for (const n of names) if (!(await readdir(join(staging, n)).catch(() => [])).some((f) => /^index\.(tsx?|jsx?|mjs)$/.test(f))) return refuse(400, `"${n}" has no index file`)

      // what the project needs is installed before anything is replaced, so a package that does not exist changes nothing
      if (existsSync(join(staging, 'package.json'))) {
        const install = Bun.spawn([process.execPath, 'install', '--production', '--ignore-scripts'], { cwd: staging, env: { ...baseEnv(), BUN_BE_BUN: '1' }, stdout: 'ignore', stderr: 'pipe' })
        const said = await new Response(install.stderr).text()
        if ((await install.exited) !== 0) return refuse(400, `its packages could not be installed: ${said.trim().slice(-500)}`)
      }

      const before = JSON.parse(await readFile(join(root, DEPLOYED), 'utf8').catch(() => '{}'))
      const gone = manifest.prune ? [...functions.keys()].filter((n) => !names.includes(n)) : []
      for (const n of gone) {
        await rm(join(root, n), { recursive: true, force: true })
        delete before[n]
      }
      for (const n of [...names, ...shared, ...COMMON, 'node_modules']) {
        if (!existsSync(join(staging, n))) continue
        // the old one out of the way first: a folder can't be renamed onto another
        if (existsSync(join(root, n))) await rename(join(root, n), join(staging, `.old-${n}`))
        await rename(join(staging, n), join(root, n))
      }
      await Bun.write(join(root, DEPLOYED), JSON.stringify({ ...before, ...manifest.functions }, null, 2))
      await functions.reload()
      return Response.json({ deployed: names, removed: gone })
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
  }

  return async (req) => {
    if (req.method !== 'POST') return refuse(405, 'use POST')
    const tokens = [token, access()].filter((t) => t !== undefined)
    if (!tokens.length) return refuse(403, 'this server takes no functions: start it with BUNBASE_DEPLOY_TOKEN set')
    if (!tokens.some((t) => safeEqual(req.headers.get('authorization') ?? '', `Bearer ${t}`))) return refuse(401, 'the deploy token is not right')
    const mine = turn.then(() => receive(req))
    turn = mine.catch(() => {})
    return mine.catch((e: Error) => refuse(500, e.message))
  }
}
