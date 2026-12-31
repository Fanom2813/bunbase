/**
 * The other commands for a linked project, as the Supabase CLI has them: its functions, secrets, SQL, files and keys.
 * What the project answers is not trusted: names of files stay inside this folder, and text is shown without control characters.
 */
import { stopAll, stopHere } from './local.js'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { parseEnv } from 'node:util'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { ConfigError } from '../node/config-toml.js'
import { isFunctionFile, type RemoteFunction, type RemoteSecret } from '../node/remote-files.js'
import { readServerLock } from '../node/server-lock.js'
import { loadSupabaseProject } from '../node/project.js'
import { configPull } from './config.js'
import { ask, confirmed, linked, linkedPull, projectsHere, readLink, say, type Link } from './link.js'
import { resolveDataDir, type CliOptions } from './options.js'
import { INSPECT } from './inspect-sql.js'

const usage = (text: string) => new ConfigError(`usage: ${text.split('\n').join('\n           ')}`)
const get = async <T>(link: Link, path: string) => (await (await ask(link, path)).json()) as T
const plain = (v: unknown): string => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')

/** Rows as a table, or with `--json` as they are. */
function table(opts: CliOptions, rows: Record<string, unknown>[], none: string): void {
  if (opts.json) return console.log(JSON.stringify(rows, null, 2))
  if (!rows.length) return say(none)
  const cells = [Object.keys(rows[0]).map(plain), ...rows.map((r) => Object.keys(rows[0]).map((k) => plain(r[k])))]
  const wide = cells[0].map((_, i) => Math.min(60, Math.max(...cells.map((c) => c[i].length))))
  for (const c of cells) console.log(`  ${c.map((v, i) => (v.length > 60 ? `${v.slice(0, 59)}\u2026` : v.padEnd(wide[i]))).join('  ').trimEnd()}`)
}

// ── functions ──────────────────────────────────────────────────────────────

export async function functionsList(opts: CliOptions): Promise<void> {
  table(opts, (await get<RemoteFunction[]>(linked(opts.dir), '/functions/list')).map((f) => ({ name: f.name, verify_jwt: f.verifyJwt, updated: f.updated })), 'It has no functions.')
}

export async function functionsDelete(opts: CliOptions): Promise<void> {
  const [, name] = opts.positionals
  if (!name) throw usage('bunbase functions delete <name>')
  const link = linked(opts.dir)
  if (!confirmed(opts, `Delete the function "${name}" from ${link.name}? The one in this folder stays.`)) return say('Nothing was changed.')
  await ask(link, '/functions/delete', { name })
  say(`Deleted ${name} from ${link.name}`)
}

/** Write functions of the project into supabase/functions: those named, or all. */
export async function functionsDownload(opts: CliOptions, names: string[]): Promise<void> {
  const link = linked(opts.dir)
  const root = join(opts.dir, 'supabase', 'functions')
  const all = (await get<RemoteFunction[]>(link, '/functions/list')).map((f) => f.name)
  const files = new Map<string, Buffer>()
  for (const name of names.length ? names : all) {
    if (!/^[A-Za-z][\w-]*$/.test(name)) throw new ConfigError(`"${plain(name)}" is not a name for a function`)
    for (const [path, body] of Object.entries(await get<Record<string, string>>(link, `/functions/files?name=${name}`))) {
      if (!isFunctionFile(path, name)) throw new ConfigError(`${link.url} sent a file that a function cannot have: ${plain(path)}`)
      files.set(path, Buffer.from(body, 'base64'))
    }
  }
  if (!files.size) return say(`${link.name} has no functions.`)
  const other = [...files].filter(([path, body]) => !existsSync(join(root, path)) || !body.equals(readFileSync(join(root, path))))
  if (!other.length) return say(`This folder has ${link.name}'s functions.`)
  const lost = other.filter(([path]) => existsSync(join(root, path)))
  for (const [path] of lost) say(`  differs here: supabase/functions/${path}`)
  if (lost.length && !confirmed(opts, `Write ${link.name}'s over ${lost.length === 1 ? 'it' : 'them'}?`)) return say('Nothing was changed.')
  for (const [path, body] of other) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), body)
    say(`Wrote supabase/functions/${path}`)
  }
}

// ── secrets ────────────────────────────────────────────────────────────────

export async function secrets(opts: CliOptions): Promise<void> {
  const [sub, ...rest] = opts.positionals
  const link = linked(opts.dir)
  if (sub === 'list') return table(opts, (await get<RemoteSecret[]>(link, '/secrets')).map(({ name, digest }) => ({ name, digest })), 'Its functions have no secrets.')
  if (sub === 'set') {
    const set: Record<string, string> = opts.envFile ? (parseEnv(readFileSync(resolve(opts.envFile), 'utf8')) as Record<string, string>) : {}
    for (const pair of rest) {
      const at = pair.indexOf('=')
      if (at < 1) throw usage('bunbase secrets set NAME=value ...\nbunbase secrets set --env-file <file>')
      set[pair.slice(0, at)] = pair.slice(at + 1)
    }
    // the file for functions may hold what they get anyway
    if (opts.envFile) for (const name of Object.keys(set)) if (/^SUPABASE_/.test(name)) delete set[name]
    if (!Object.keys(set).length) throw usage('bunbase secrets set NAME=value ...\nbunbase secrets set --env-file <file>')
    await ask(link, '/secrets', { set })
    return say(`Set ${Object.keys(set).join(', ')} for the functions of ${link.name}`)
  }
  if (sub === 'unset') {
    const names = opts.all ? (await get<RemoteSecret[]>(link, '/secrets')).map((s) => s.name) : rest
    if (!names.length) throw usage('bunbase secrets unset NAME ... | --all')
    if (!confirmed(opts, `Remove ${names.map(plain).join(', ')} from ${link.name}?`)) return say('Nothing was changed.')
    await ask(link, '/secrets', { unset: names })
    return say(`Removed ${names.map(plain).join(', ')}`)
  }
  throw usage('bunbase secrets list | set NAME=value ... | unset NAME ...')
}

// ── database ───────────────────────────────────────────────────────────────

const query = async (link: Link, sql: string) => (await (await ask(link, '/query', { sql })).json()) as Record<string, unknown>[]

export async function dbQuery(opts: CliOptions): Promise<void> {
  const link = linked(opts.dir)
  const sql = opts.diffFile ? readFileSync(resolve(opts.diffFile), 'utf8') : opts.positionals[1] ?? (process.stdin.isTTY ? '' : await Bun.stdin.text())
  if (!sql.trim()) throw usage('bunbase db query "<sql>" | -f <file>')
  table(opts, await query(link, sql), 'Done. It gave no rows.')
}

export async function dbDump(opts: CliOptions): Promise<void> {
  const q = new URLSearchParams({ what: opts.dataOnly ? 'data' : opts.roleOnly ? 'roles' : 'schema' })
  for (const s of opts.schema?.split(',') ?? []) if (s.trim()) q.append('schema', s.trim())
  const text = await (await ask(linked(opts.dir), `/dump?${q}`)).text()
  if (!opts.diffFile) return void process.stdout.write(text)
  writeFileSync(resolve(opts.diffFile), text)
  say(`Wrote ${resolve(opts.diffFile)}`)
}

export async function inspectRemote(opts: CliOptions): Promise<void> {
  const name = opts.positionals[1]
  const names = Object.keys(INSPECT)
  if (!Object.hasOwn(INSPECT, name ?? '')) throw usage(`bunbase inspect db <${names.join(' | ')}>`)
  table(opts, await query(linked(opts.dir), INSPECT[name]), 'Nothing to show.')
}

/** `migration repair --status applied|reverted <version> ...`: correct what the project believes it ran. */
export async function migrationRepair(opts: CliOptions): Promise<void> {
  const versions = opts.positionals.slice(1)
  if (!versions.length || !versions.every((v) => /^\d+$/.test(v)) || !['applied', 'reverted'].includes(opts.status ?? '')) throw usage('bunbase migration repair --status applied|reverted <version> ...')
  const link = linked(opts.dir)
  const mine = (await loadSupabaseProject(opts.dir)).migrations
  const files = versions.map((v) => mine.find((m) => /^\d+/.exec(m.name)?.[0] === v))
  if (opts.status === 'applied' && files.includes(undefined)) throw new ConfigError(`There is no migration ${versions[files.indexOf(undefined)]} in this folder`)
  if (!confirmed(opts, `Note ${versions.join(', ')} as ${opts.status} at ${link.name}? No SQL is run.`)) return say('Nothing was changed.')
  if (opts.status === 'reverted') await ask(link, '/migrations/reverted', { versions })
  else for (const m of files) await ask(link, '/migrations/applied', m)
  say(`Noted ${versions.join(', ')} as ${opts.status}. bunbase migration list shows them.`)
}

// ── projects ───────────────────────────────────────────────────────────────

export async function projects(opts: CliOptions): Promise<void> {
  const [sub] = opts.positionals
  if (sub === 'list') {
    const link = readLink(opts.dir)
    const here = projectsHere()?.settings.projects ?? []
    return table(opts, here.map((p) => ({ linked: link?.ref === p.ref ? '*' : '', ref: p.ref, name: p.name, address: `http://127.0.0.1:${p.port}`, state: p.paused ? 'paused' : '' })), 'This computer has no projects yet: bunbase')
  }
  if (sub === 'api-keys') {
    const keys = await get<Record<string, string>>(linked(opts.dir), '/keys')
    const hide = (name: string, key: string) => (opts.reveal || name === 'anon' || name === 'publishable' ? key : `${key.slice(0, 12)}\u2026  (--reveal shows it)`)
    const rows = Object.entries(keys).map(([name, key]) => ({ name, key: hide(name, key) }))
    if (opts.json) return console.log(JSON.stringify(rows, null, 2))
    for (const r of rows) console.log(`  ${r.name.padEnd(14)}${plain(r.key)}`)
    return
  }
  throw usage('bunbase projects list | api-keys')
}

/** `bunbase pull`: settings, schema and functions, one after the other. */
export async function pull(opts: CliOptions): Promise<void> {
  await configPull(opts)
  await linkedPull({ ...opts, positionals: ['pull'] })
  await functionsDownload(opts, [])
}

// ── files ──────────────────────────────────────────────────────────────────

interface Place {
  bucket: string
  path: string
}
/** `ss:///bucket/path`, as the Supabase CLI writes it. */
function place(text: string | undefined): Place | undefined {
  const m = /^ss:\/\/\/([^/]*)\/?(.*)$/.exec(text ?? '')
  return m ? { bucket: m[1], path: m[2] } : undefined
}
const encoded = (path: string) => path.split('/').map(encodeURIComponent).join('/')

export async function storageFiles(opts: CliOptions): Promise<void> {
  const [sub, from, to] = opts.positionals
  const link = linked(opts.dir)
  const { service_role: key } = await get<{ service_role: string }>(link, '/keys')
  const call = async (method: string, path: string, body?: unknown) => {
    const isFile = body instanceof Blob
    const res = await fetch(`${link.url}/storage/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, apikey: key, ...(body === undefined ? {} : { 'content-type': isFile ? body.type || 'application/octet-stream' : 'application/json' }), ...(isFile ? { 'x-upsert': 'true' } : {}) },
      body: body === undefined ? undefined : isFile ? body : JSON.stringify(body),
      redirect: 'manual',
    })
    if (!res.ok) throw new ConfigError(`${path}: ${plain(((await res.json().catch(() => null)) as { message?: string } | null)?.message ?? res.status)}`)
    return res
  }
  type Entry = { name: string; id: string | null; metadata?: { size?: number } | null }
  const list = async ({ bucket, path }: Place): Promise<Entry[]> => {
    const all: Entry[] = []
    for (let offset = 0; ; offset += 1000) {
      const page = (await (await call('POST', `/object/list/${encodeURIComponent(bucket)}`, { prefix: path.replace(/\/$/, ''), limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } })).json()) as Entry[]
      all.push(...page)
      if (page.length < 1000) return all
    }
  }
  /** every file below a place, by its path in the bucket */
  const below = async (p: Place): Promise<string[]> => {
    const at = p.path.replace(/\/$/, '')
    const found = await list(p)
    return (await Promise.all(found.map(async (e) => (e.id === null ? below({ bucket: p.bucket, path: at ? `${at}/${e.name}` : e.name }) : [at ? `${at}/${e.name}` : e.name])))).flat()
  }

  const a = place(from)
  const b = place(to)
  if (sub === 'ls') {
    const p = a ?? { bucket: '', path: '' }
    if (!p.bucket) return table(opts, ((await (await call('GET', '/bucket')).json()) as { id: string; public: boolean }[]).map((x) => ({ bucket: x.id, public: x.public })), 'It has no buckets.')
    if (opts.recursive) return (await below(p)).forEach((f) => console.log(`  ${plain(f)}`))
    return table(opts, (await list(p)).map((e) => ({ name: e.id === null ? `${e.name}/` : e.name, bytes: e.metadata?.size ?? '' })), 'There is nothing.')
  }
  if (sub === 'cp' && a?.bucket && to && !b) {
    const get = async (path: string, file: string) => {
      mkdirSync(dirname(file), { recursive: true })
      await Bun.write(file, await call('GET', `/object/authenticated/${encodeURIComponent(a.bucket)}/${encoded(path)}`))
      say(`${plain(path)} -> ${file}`)
    }
    const dest = resolve(to)
    if (!opts.recursive) return get(a.path, existsSync(dest) && statSync(dest).isDirectory() ? inside(dest, basename(a.path)) : dest)
    const top = a.path.replace(/\/$/, '')
    for (const f of await below(a)) await get(f, inside(dest, top ? f.slice(top.length + 1) : f))
    return
  }
  if (sub === 'cp' && from && !a && b?.bucket) {
    const put = async (file: string, path: string) => {
      await call('POST', `/object/${encodeURIComponent(b.bucket)}/${encoded(path)}`, Bun.file(file))
      say(`${file} -> ss:///${b.bucket}/${path}`)
    }
    const source = resolve(from)
    if (!existsSync(source)) throw new ConfigError(`${source} is not there`)
    if (!statSync(source).isDirectory()) return put(source, !b.path || b.path.endsWith('/') ? b.path + basename(source) : b.path)
    if (!opts.recursive) throw new ConfigError(`${source} is a folder: add -r`)
    const top = b.path.replace(/\/$/, '')
    for (const e of await readdir(source, { recursive: true, withFileTypes: true })) {
      if (!e.isFile()) continue
      const file = join(e.parentPath, e.name)
      await put(file, [top, ...relative(source, file).split(sep)].filter(Boolean).join('/'))
    }
    return
  }
  if (sub === 'mv' && a?.bucket && a.path && b?.bucket && b.path) {
    await call('POST', '/object/move', { bucketId: a.bucket, sourceKey: a.path, destinationBucket: b.bucket, destinationKey: b.path })
    return say(`${from} -> ${to}`)
  }
  if (sub === 'rm' && a?.bucket) {
    const files = opts.recursive ? await below(a) : a.path ? [a.path] : []
    if (!files.length) throw new ConfigError(opts.recursive ? 'There is nothing to delete.' : 'Name a file, or add -r for a whole folder')
    if (!confirmed(opts, `Delete ${files.length === 1 ? plain(files[0]) : `${files.length} files`} from ${link.name}?`)) return say('Nothing was changed.')
    for (let i = 0; i < files.length; i += 500) await call('DELETE', `/object/${encodeURIComponent(a.bucket)}`, { prefixes: files.slice(i, i + 500) })
    return say(`Deleted ${files.length} file(s)`)
  }
  throw usage('bunbase storage ls [ss:///bucket/path] [-r]\nbunbase storage cp <from> <to> [-r]\nbunbase storage mv <from> <to>\nbunbase storage rm <path> [-r]\nbunbase storage sync')
}

/** A name from elsewhere, as a file below `dir`. */
export function inside(dir: string, name: string): string {
  const file = resolve(dir, name)
  if (!file.startsWith(resolve(dir) + sep)) throw new ConfigError(`"${plain(name)}" would be written outside ${dir}`)
  return file
}

// ── keys, and this computer ────────────────────────────────────────────────

export async function genKey(opts: CliOptions): Promise<void> {
  if (opts.positionals[0] === 'signing-key') {
    const alg = (opts.algorithm ?? 'ES256').toUpperCase()
    if (alg !== 'ES256' && alg !== 'RS256') throw usage('bunbase gen signing-key [--algorithm ES256|RS256]')
    const { privateKey } = await generateKeyPair(alg, { extractable: true })
    return console.log(JSON.stringify({ ...(await exportJWK(privateKey)), kid: crypto.randomUUID(), alg, use: 'sig', key_ops: ['sign', 'verify'], ext: true }))
  }
  const role = opts.role ?? 'authenticated'
  const time = /^(\d+)([smhd])$/.exec(opts.validFor ?? '30m')
  if (!time || !/^\w+$/.test(role)) throw usage('bunbase gen bearer-jwt [--role authenticated] [--sub <user id>] [--valid-for 30m]')
  const now = Math.floor(Date.now() / 1000)
  const jwt = new SignJWT({ role, aud: 'authenticated', ...(opts.sub ? { sub: opts.sub } : {}) }).setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
  const seconds = Number(time[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[time[2] as 's']!
  console.log(await jwt.setIssuedAt(now).setExpirationTime(now + seconds).sign(new TextEncoder().encode(opts.jwtSecret)))
}

/** `bunbase stop`: this folder's project. `--all`: all of them, and the manager. */
export async function stop(opts: CliOptions): Promise<void> {
  if (opts.all) return stopAll()
  if (await stopHere(opts)) return
  const lock = readServerLock(opts.dir)
  if (!lock) return say('Nothing runs in this folder.')
  const command = Bun.spawnSync(['ps', '-o', 'command=', '-p', String(lock.pid)]).stdout.toString()
  // the number may be another program's by now
  if (!/\bstart\b/.test(command) || !/bunbase|cli\.(ts|js)/.test(command)) return say('Nothing runs in this folder.')
  process.kill(lock.pid, 'SIGTERM')
  for (let i = 0; i < 300 && readServerLock(opts.dir); i++) await Bun.sleep(100)
  if (readServerLock(opts.dir)) throw new ConfigError(`It (process ${lock.pid}) did not stop within 30 seconds`)
  // its database shuts down after the server lets go of the folder: a start right after this must not meet it
  const postmaster = join(resolveDataDir(opts) ?? opts.dir, 'postmaster.pid')
  const running = () => {
    try {
      process.kill(Number(readFileSync(postmaster, 'utf8').split('\n')[0]), 0)
      return true
    } catch {
      return false // no file, or the number is of nobody
    }
  }
  for (let i = 0; i < 300 && running(); i++) await Bun.sleep(100)
  say('Stopped.')
}

/** What the Supabase CLI has for its hosted service only. */
const HOSTED = ['login', 'logout', 'whoami', 'orgs', 'branches', 'domains', 'vanity-subdomains', 'network-bans', 'network-restrictions', 'ssl-enforcement', 'encryption', 'postgres-config', 'backups', 'telemetry', 'snippets', 'notebooks']
export const isHosted = (command: string) => HOSTED.includes(command)
