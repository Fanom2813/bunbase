/**
 * `bunbase init`, `link`, `unlink`, `migration` and `db push`, and what `db pull`, `gen types` and `functions deploy` do for
 * a linked project: the Supabase CLI's commands, for a Bunbase that runs somewhere else. Its side is src/node/remote.ts.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { snapshotFromJson } from '../db/schema-diff.js'
import { Database } from '../db/database.js'
import { HIDE_NEW_TABLES_SQL } from '../index.js'
import { managerHome, type Settings } from '../manager/projects.js'
import { ConfigError } from '../node/config-toml.js'
import { copyOfConfig, explainedConfig } from '../node/config-file.js'
import { ddlFor, shadowNativeDataDir } from '../node/db-diff.js'
import { loadProjectConfig } from '../node/load-config.js'
import { hasEnginePackages, installEnginePackages } from '../node/engine-packages.js'
import { createNativeEngine } from '../node/native/engine.js'
import { loadSupabaseProject } from '../node/project.js'
import { REMOTE_PATH, type PushResult, type RemoteMigration, type RemoteProject } from '../node/remote.js'
import type { MigrationFile } from '../types.js'
import { BUNBASE_BUILD } from '../types.js'
import { makeAccessToken } from './access.js'
import type { CliOptions } from './options.js'
import { migrationRepair } from './remote.js'
import { runProject } from './start.js'
import { makeOwnFolder } from './own-secret.js'

export interface Link {
  url: string
  ref: string
  name: string
  token: string
}

export const say = (m: string) => console.error(`  ${m}`)
const linkFile = (dir: string): string => join(dir, '.bunbase', 'link.json')
const migrationsDir = (dir: string): string => join(dir, 'supabase', 'migrations')
const versionOf = (name: string): string => /^\d+/.exec(name)?.[0] ?? name
const stamp = (): string => new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)

export function readLink(dir: string): Link | undefined {
  const file = linkFile(dir)
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Link) : undefined
}

export function linked(dir: string): Link {
  const link = readLink(dir)
  if (!link) throw new ConfigError('This folder is not linked to a project yet: bunbase link <the address of your project>')
  return link
}

const isThisComputer = (host: string) => host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host)
const isOwnNetwork = (host: string) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)[\d.]+$/.test(host) || host.endsWith('.local')

/** The project's address, without a path. The token must not cross the internet in the clear. */
export function projectAddress(input: string): string {
  const url = URL.parse(/^https?:\/\//.test(input) ? input : `https://${input}`)
  if (!url?.hostname) throw new ConfigError(`"${input}" is not an address. It looks like https://api.example.com`)
  if (url.protocol === 'http:' && !isThisComputer(url.hostname) && !isOwnNetwork(url.hostname)) {
    throw new ConfigError(`Use https:// for ${url.hostname}: over http anybody on the way could read your access token.`)
  }
  return url.origin
}

export async function ask(link: Pick<Link, 'url' | 'token'>, path: string, body?: unknown): Promise<Response> {
  let res: Response
  try {
    res = await fetch(`${link.url}${REMOTE_PATH}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${link.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual', // the token is for this address only
      signal: AbortSignal.timeout(10 * 60_000),
    })
  } catch (e) {
    throw new ConfigError(`${link.url} does not answer (${(e as Error).message}). Is the project running?`)
  }
  if (res.ok) return res
  if (res.status >= 300 && res.status < 400) throw new ConfigError(`${link.url} leads to ${res.headers.get('location')}: link that address instead.`)
  const message = ((await res.json().catch(() => null)) as { message?: string } | null)?.message
  if (res.status === 401 && message) throw new ConfigError(`${link.url} does not accept this access token. Studio shows the right one under Connect > CLI; then run bunbase link again.`)
  if (res.status === 404 && message?.includes('is it older than yours')) {
    throw new ConfigError(`${link.url} is served by an older Bunbase than this one (${BUNBASE_BUILD}): ${message.replace(/ does not have that.*/, '')}. Restart Bunbase (the manager's Server page has a Restart button, or stop and start the project) and run this again.`)
  }
  throw new ConfigError(`${link.url} answered ${res.status}: ${message ?? 'is it a Bunbase project?'}`)
}

/** The projects the manager runs on this computer, whose folders are the user's own. */
export function projectsHere(): { settings: Settings; dir: (ref: string) => string } | undefined {
  const home = managerHome()
  try {
    return { settings: JSON.parse(readFileSync(join(home, 'manager.json'), 'utf8')) as Settings, dir: (ref) => join(home, 'projects', ref) }
  } catch {
    return undefined
  }
}

function projectHere(url: string) {
  const { hostname, port } = new URL(url)
  if (!isThisComputer(hostname)) return undefined
  const here = projectsHere()
  const project = here?.settings.projects.find((p) => (port ? String(p.port) === port : hostname === `${p.ref}.${here.settings.baseDomain}`))
  return project && { project, dir: here!.dir(project.ref) }
}

/** Ask for a secret, without showing what is typed. */
async function askHidden(question: string): Promise<string> {
  process.stderr.write(question)
  const lines = createInterface({ input: process.stdin, output: new Writable({ write: (_c, _e, done) => done() }), terminal: true })
  try {
    return await new Promise<string>((done) => {
      lines.question('', done)
      lines.on('close', () => done(''))
    })
  } finally {
    lines.close()
    process.stderr.write('\n')
  }
}

async function tokenFor(url: string): Promise<string> {
  const given = process.env.BUNBASE_ACCESS_TOKEN?.trim()
  if (given) return given
  const here = projectHere(url)
  if (here) return makeAccessToken(here.dir)
  if (!process.stdin.isTTY) throw new ConfigError('Set BUNBASE_ACCESS_TOKEN to the access token of the project. Studio shows it under Connect > CLI.')
  say('Paste the access token of the project. Studio shows it under Connect > CLI.')
  const token = (await askHidden('  Access token: ')).trim()
  if (!token) throw new ConfigError('No access token was given.')
  return token
}

/** `bunbase link <address>`, or `--project-ref <ref>` for a project on this computer. */
export async function link(opts: CliOptions): Promise<void> {
  const [address] = opts.positionals
  let url: string
  if (address) url = projectAddress(address)
  else if (opts.projectRef) {
    const project = projectsHere()?.settings.projects.find((p) => p.ref === opts.projectRef)
    if (!project) throw new ConfigError(`There is no project "${opts.projectRef}" on this computer. For one on another: bunbase link <its address>`)
    url = `http://127.0.0.1:${project.port}`
  } else throw new ConfigError('Which project? bunbase link <its address>, as Studio shows it under Connect > CLI')

  const token = await tokenFor(url)
  const project = (await (await ask({ url, token }, '/project')).json()) as RemoteProject
  makeOwnFolder(opts.dir)
  rmSync(linkFile(opts.dir), { force: true }) // so that the mode below holds
  writeFileSync(linkFile(opts.dir), `${JSON.stringify({ url, ref: project.ref, name: project.name, token } satisfies Link, null, 2)}\n`, { mode: 0o600 })
  say(`Linked to ${project.name} at ${url}`)
  await writeConfig(opts, { url, token })
  const [mine, theirs] = await both(opts.dir, { url, token })
  if (theirs.some((m) => !mine.some((l) => versionOf(l.name) === m.version))) say('It has migrations this folder does not have. Get them with: bunbase db pull')
}

export async function unlink(opts: CliOptions): Promise<void> {
  const link = linked(opts.dir)
  rmSync(linkFile(opts.dir))
  say(`Not linked to ${link.name} any more. The project itself is unchanged.`)
}

export const configFile = (dir: string) => join(dir, 'supabase', 'config.toml')
const defaultConfig = (dir: string) => explainedConfig({ project_id: basename(dir) })
/** Whether nobody wrote in it: it is what `init` makes, now or in 0.1.0. */
const isUntouched = (dir: string) => [defaultConfig(dir), `# Settings of this project, as the Supabase CLI has them.\nproject_id = ${JSON.stringify(basename(dir))}\n`].includes(readFileSync(configFile(dir), 'utf8'))

/** The project's own settings, into a folder that has none yet. One that somebody wrote is theirs. */
async function writeConfig(opts: CliOptions, link: Pick<Link, 'url' | 'token'>): Promise<void> {
  const path = configFile(opts.dir)
  if (existsSync(path) && !isUntouched(opts.dir)) return say(`${path} is there already, and stays as it is. To see how the project differs: bunbase config diff. To get its settings: bunbase config pull`)
  let copy: ReturnType<typeof copyOfConfig>
  try {
    copy = copyOfConfig(await (await ask(link, '/config')).text())
  } catch (e) {
    rmSync(path, { force: true })
    await init(opts)
    return say(`It holds Bunbase's defaults, NOT this project's settings: ${(e as Error).message}\n  Restart that Bunbase in its newest version, then link again to get them.`)
  }
  mkdirSync(migrationsDir(opts.dir), { recursive: true })
  writeFileSync(path, copy.text)
  say(`Wrote ${path}, with the project's settings`)
  if (copy.env.length) say(`Secrets are not in it. To run it here, set: ${copy.env.join(', ')}`)
  if (copy.dropped.length) say(`Left out, as another computer should not decide it here: ${copy.dropped.join(', ')}`)
  const missing = copy.files.filter((f) => !existsSync(join(opts.dir, f)))
  if (missing.length) say(`It names files that are not here: ${missing.map((f) => JSON.stringify(f)).join(', ')}`)
}

/** `bunbase init`: the folder of a new project, which `link` makes too. */
export async function init(opts: CliOptions): Promise<void> {
  mkdirSync(migrationsDir(opts.dir), { recursive: true })
  const config = configFile(opts.dir)
  if (existsSync(config)) return say(`${config} is there already`)
  writeFileSync(config, defaultConfig(opts.dir))
  makeOwnFolder(opts.dir)
  say(`Wrote ${config}`)
}

async function writeMigration(dir: string, name: string, sql: string): Promise<string> {
  if (!/^\d+_[\w-]+$/.test(name)) throw new ConfigError(`"${name}" is not a name for a migration`)
  const path = join(migrationsDir(dir), `${name}.sql`)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, sql, { flag: 'wx' })
  return path
}

async function both(dir: string, link: Pick<Link, 'url' | 'token'>): Promise<[MigrationFile[], RemoteMigration[]]> {
  const theirs = (await (await ask(link, '/migrations')).json()) as RemoteMigration[]
  // versions become names of files
  const odd = theirs.find((m) => typeof m.version !== 'string' || !/^\d+$/.test(m.version))
  if (odd) throw new ConfigError(`${link.url} has a migration whose version is not a number: ${JSON.stringify(odd.version)}`)
  return [(await loadSupabaseProject(dir)).migrations, theirs]
}

/** `bunbase migration new <name>` and `migration list`. */
export async function migration(opts: CliOptions): Promise<void> {
  const [sub, name] = opts.positionals
  if (sub === 'new' && name) {
    if (!/^[\w-]+$/.test(name)) throw new ConfigError('Name a migration with letters, digits, - and _')
    return say(`Wrote ${await writeMigration(opts.dir, `${stamp()}_${name}`, '')}`)
  }
  if (sub === 'up') return runProject({ ...opts, command: 'migrate' })
  if (sub === 'repair') return migrationRepair(opts)
  if (sub === 'fetch') return void (await withHistory(opts.dir, linked(opts.dir), true), say('This folder has the migrations the project ran.'))
  if (sub !== 'list') throw new ConfigError('usage: bunbase migration new <name>\n    bunbase migration list | up | fetch\n    bunbase migration repair --status applied|reverted <version> ...')
  const [mine, theirs] = await both(opts.dir, linked(opts.dir))
  const versions = [...new Set([...mine.map((m) => versionOf(m.name)), ...theirs.map((m) => m.version)])].sort()
  console.log(`  ${'here'.padEnd(16)}${'project'.padEnd(16)}name`)
  for (const v of versions) {
    const [m, t] = [mine.find((x) => versionOf(x.name) === v), theirs.find((x) => x.version === v)]
    console.log(`  ${(m ? v : '').padEnd(16)}${(t ? v : '').padEnd(16)}${(m?.name ?? t?.name ?? '').replace(/^\d+_/, '')}`)
  }
}

/** Ask before something is changed. `--yes` answers it. */
export function confirmed(opts: CliOptions, question: string): boolean {
  if (opts.yes) return true
  if (!process.stdin.isTTY) throw new ConfigError('Add --yes to do it without being asked.')
  return /^y(es)?$/i.test(prompt(`  ${question} [y/N]`)?.trim() ?? '')
}

/** `bunbase db push`: run the migrations the linked project does not have yet. */
export async function dbPush(opts: CliOptions): Promise<void> {
  const link = linked(opts.dir)
  const [mine, theirs] = await both(opts.dir, link)
  const missing = theirs.filter((t) => !mine.some((m) => versionOf(m.name) === t.version))
  if (missing.length) {
    throw new ConfigError(`${link.name} has migrations this folder does not have (${missing.map((m) => m.version).join(', ')}). Get them first: bunbase db pull`)
  }
  const wrong = mine.filter((m) => !/^\d+(_|$)/.test(m.name))
  if (wrong.length) throw new ConfigError(`A migration's name starts with its version, as in 20260101120000_name.sql. This one does not: ${wrong[0].name}.sql`)
  const pending = mine.filter((m) => !theirs.some((t) => t.version === versionOf(m.name)))
  if (!pending.length) return say(`${link.name} is up to date.`)
  say(`${opts.dryRun ? 'Would run' : 'To run'} on ${link.name} (${link.url}):`)
  for (const m of pending) say(`  ${m.name}`)
  if (opts.dryRun) return
  if (!confirmed(opts, 'Run them?')) return say('Nothing was changed.')
  const { applied, failed } = (await (await ask(link, '/migrations', { migrations: pending })).json()) as PushResult
  for (const name of applied) say(`\u2713 ${name}`)
  if (failed) throw new ConfigError(`${failed.name} failed, and changed nothing: ${failed.error}`)
}

/**
 * What the linked project has that the migrations it ran do not make, as DDL. Its SQL is run here to find that out, before
 * anybody has read it, and in PostgreSQL a superuser can start programs. So that happens in WebAssembly, which cannot.
 */
async function remoteChanges(opts: CliOptions, link: Link, applied: MigrationFile[]): Promise<string[]> {
  const native = opts.engineTyped && opts.engine === 'native'
  if (!native && !hasEnginePackages('wasm')) await installEnginePackages('wasm', say)
  const live = snapshotFromJson(await (await ask(link, '/schema')).text())
  // only a database: the services of a whole Bunbase would send the web requests and run the jobs that the SQL asks for
  const shadow = await Database.create(native ? await createNativeEngine({ dataDir: shadowNativeDataDir(), log: say }) : undefined, { vaultKey: 'shadow' })
  try {
    if (loadProjectConfig(opts.dir).api.autoExposeNewTables === false) await shadow.engine.exec(HIDE_NEW_TABLES_SQL)
    await shadow.runMigrations(applied)
    return await ddlFor(shadow, live, 'public')
  } catch (e) {
    const at = shadow.migrationFailure ? ` at ${shadow.migrationFailure.name}` : ''
    const other = native ? '' : `\n    If it needs something that only the native engine has, and you trust that server with this computer: add --engine native`
    throw new ConfigError(`The schema of ${link.name} could not be rebuilt here to compare it${at}: ${(e as Error).message}${other}`)
  } finally {
    await shadow.close().catch(() => {}) // SQL that broke it was reported above
  }
}

/** The migrations of this folder that the project has run, once those it alone has are written here. */
async function withHistory(dir: string, link: Link, write: boolean): Promise<MigrationFile[]> {
  const [mine, theirs] = await both(dir, link)
  const applied: MigrationFile[] = []
  for (const t of theirs) {
    let m = mine.find((x) => versionOf(x.name) === t.version)
    if (!m) {
      if (!t.statements) throw new ConfigError(`${link.name} ran migration ${t.version}, but did not keep its SQL. Put its file into ${migrationsDir(dir)} first.`)
      // the name comes from the server and becomes a file's
      const name = `${versionOf(t.version)}_${(t.name ?? '').replace(/^\d+_/, '').replace(/[^\w-]+/g, '_') || 'migration'}`
      m = { name, sql: `${t.statements.map((s) => s.trimEnd().replace(/;$/, '')).join(';\n\n')};\n` }
      if (write) say(`Wrote ${await writeMigration(dir, m.name, m.sql)}`)
    }
    applied.push(m)
  }
  return applied
}

/** `bunbase db diff --linked` */
export async function linkedDiff(opts: CliOptions): Promise<string[]> {
  const link = linked(opts.dir)
  return remoteChanges(opts, link, await withHistory(opts.dir, link, false))
}

/** `bunbase db pull`, of a linked folder: the project's migrations, and one more for what was changed without any. */
export async function linkedPull(opts: CliOptions): Promise<void> {
  const link = linked(opts.dir)
  const suffix = opts.positionals[1] || 'remote_schema'
  if (!/^[\w-]+$/.test(suffix)) throw new ConfigError('Name a migration with letters, digits, - and _')
  const ddl = await remoteChanges(opts, link, await withHistory(opts.dir, link, true))
  if (!ddl.length) return say(`This folder has all of ${link.name}'s schema.`)
  const m = { name: `${stamp()}_${suffix}`, sql: `${ddl.join('\n\n')}\n` }
  const path = await writeMigration(opts.dir, m.name, m.sql)
  try {
    await ask(link, '/migrations/applied', m)
  } catch (e) {
    rmSync(path) // otherwise the next push would run it on what has it already
    throw e
  }
  say(`Wrote ${path}, and noted at ${link.name} that it has this already.`)
}

/** `bunbase gen types --linked` */
export const linkedTypes = async (opts: CliOptions, schemas: string[]): Promise<string> =>
  (await ask(linked(opts.dir), `/types?${schemas.map((s) => `schema=${encodeURIComponent(s)}`).join('&')}`)).text()
