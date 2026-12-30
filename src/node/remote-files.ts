/** What a linked folder asks of the project's edge functions and their secrets. Its own side is src/cli/remote.ts. */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, readdir, rm } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { parseEnv } from 'node:util'
import { sha256Hex } from '../crypto.js'
import { isOwnVariable } from './config-file.js'
import { ConfigError } from './config-toml.js'
import { DEPLOYED, type FunctionFolder } from './load-functions.js'

export interface RemoteFunction {
  name: string
  verifyJwt: boolean
  updated: string
}
export interface RemoteSecret {
  name: string
  digest: string
}
/** Files beside the functions that come with them. Not bunfig.toml, which can name programs to run. */
export const BESIDE = ['package.json', 'bun.lock', 'tsconfig.json']
/** Plain ASCII: a disk may take other letters for these (\u017f for s), and a terminal may obey some. */
const PLAIN_NAME = /^[\w@$()[\]+-]([\w@$()[\] .+-]*[\w@$()[\]+-])?$/
/** A file of a function: down from its folder, through nothing hidden, and none that tells Bun what else to run. */
export const isFunctionFile = (path: string, name: string): boolean => {
  const parts = path.split('/')
  if (parts.length === 1) return BESIDE.includes(path)
  return (parts[0] === name || /^_[\w-]*$/.test(parts[0])) && parts.every((p) => PLAIN_NAME.test(p) && !/^(node_modules|bunfig\.toml)$/i.test(p))
}

const entryOf = (fn: FunctionFolder, name: string) => ['ts', 'tsx', 'js', 'jsx', 'mjs'].map((x) => join(fn.root, name, `index.${x}`)).find((f) => existsSync(f))

export const listFunctions = (functions: FunctionFolder): RemoteFunction[] =>
  [...functions].map(([name, fn]) => {
    const entry = entryOf(functions, name)
    return { name, verifyJwt: fn.verifyJwt !== false, updated: entry ? new Date(Bun.file(entry).lastModified).toISOString() : '' }
  })

/** Its files and those it shares with others, as base64 by their path. */
export async function functionFiles(functions: FunctionFolder, name: string): Promise<Record<string, string>> {
  if (!functions.has(name) || !entryOf(functions, name)) throw new ConfigError(`There is no function "${name}" there`)
  const files: Record<string, string> = {}
  const add = async (path: string) => (files[path] = Buffer.from(await Bun.file(join(functions.root, path)).bytes()).toBase64())
  for (const f of BESIDE) if (existsSync(join(functions.root, f))) await add(f)
  const shared = (await readdir(functions.root, { withFileTypes: true })).filter((e) => e.isDirectory() && e.name.startsWith('_')).map((e) => e.name)
  for (const folder of [name, ...shared]) {
    for (const e of await readdir(join(functions.root, folder), { recursive: true, withFileTypes: true })) {
      const path = relative(functions.root, join(e.parentPath, e.name)).split(sep).join('/')
      if (e.isFile() && isFunctionFile(path, name)) await add(path)
    }
  }
  return files
}

export async function deleteFunction(functions: FunctionFolder, name: string): Promise<void> {
  if (!functions.has(name) || !entryOf(functions, name)) throw new ConfigError(`There is no function "${name}" there`)
  await rm(join(functions.root, name), { recursive: true, force: true })
  const file = join(functions.root, DEPLOYED)
  if (existsSync(file)) {
    const { [name]: _, ...rest } = JSON.parse(readFileSync(file, 'utf8'))
    await Bun.write(file, JSON.stringify(rest, null, 2))
  }
  await functions.reload()
}

export const listSecrets = (env: Record<string, string>): RemoteSecret[] => Object.keys(env).sort().map((name) => ({ name, digest: sha256Hex(env[name]) }))

const line = (name: string, value: string): string => {
  const quote = /^[\w./:@+=-]*$/.test(value) ? '' : ["'", '"', '`'].find((q) => !value.includes(q) && !(q === '"' && value.includes('\\')))
  if (quote === undefined) throw new ConfigError(`${name} has every kind of quote in it, which an .env file cannot hold`)
  return `${name}=${quote}${value}${quote}\n`
}

/** Set and remove secrets in supabase/functions/.env, which is where a start reads them. Its other lines stay. */
export async function changeSecrets(root: string, set: Record<string, string>, unset: string[]): Promise<void> {
  for (const name of [...Object.keys(set), ...unset]) if (!isOwnVariable(name)) throw new ConfigError(`${name} is not a name for a secret: Bunbase sets it itself, or it changes how functions run`)
  const file = join(root, '.env')
  const before = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const wanted: Record<string, string | undefined> = { ...parseEnv(before), ...set }
  for (const name of unset) delete wanted[name]
  let after = before
  for (const name of [...Object.keys(set), ...unset]) after = after.replace(new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=[ \\t]*(?:"[^"]*"|'[^']*'|\`[^\`]*\`)?.*\\n?`, 'gm'), '')
  if (after && !after.endsWith('\n')) after += '\n'
  after += Object.entries(set).map(([k, v]) => line(k, v)).join('')
  if (!Bun.deepEquals({ ...parseEnv(after) }, { ...wanted })) throw new ConfigError('supabase/functions/.env on that server is written in a way that this cannot change. Change it there by hand')
  await mkdir(root, { recursive: true })
  const partial = `${file}.${process.pid}.tmp`
  writeFileSync(partial, after, { mode: 0o600 })
  renameSync(partial, file)
}
