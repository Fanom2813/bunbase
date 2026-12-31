/**
 * The projects of this server. Each has a folder of its own under the manager's home, and runs as a Bunbase of its own
 * (`bunbase start`), so it has its own database, files, users, keys and CPU core, and a crash stays in one project.
 * One that was started from a folder of the user's (`bunbase start` there) reads its settings, migrations and functions from that
 * folder; its data is here like everybody's.
 * Apps talk to that process directly: the manager only starts, watches and stops it.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { readEngineChoice, writeEngineChoice } from '../cli/engine.js'
import { createOwnSecret, makeOwnFolder, readOwnSecret } from '../cli/own-secret.js'
import { randomBytes } from '../crypto.js'
import { defaultEngine, nativeSupported, type EngineName } from '../default-engine.js'
import { IS_BINARY } from '../node/engine-packages.js'
import { startedWith, startEnvFile } from '../node/config-toml.js'
import { forgetPlaces, realFolder } from '../node/places.js'
import { findAvailablePort } from '../node/server.js'
import { readServerLock } from '../node/server-lock.js'
import { deriveApiKeys } from '../jwt.js'
import { DEFAULT_JWT_SECRET } from '../types.js'

export { managerHome } from '../node/places.js'

export interface Project {
  /** its name in addresses: the subdomain, the folder, Studio's URL */
  ref: string
  name: string
  port: number
  createdAt: string
  paused: boolean
  /** a domain of its own, besides the one under {@link Settings.baseDomain} */
  domain?: string
  /** the app's address, where links in emails lead */
  siteUrl?: string
  /** the database engine this project was made with; the manager's own default for one made before this was asked */
  engine?: EngineName
  /** where its supabase/ folder is, for one that was started from a folder of the user's; else that is with its data */
  folder?: string
}

/** What `bunbase start` in a folder says about it. */
export interface Folder {
  folder: string
  /** `project_id` in its config.toml */
  id?: string
  port?: number
  engine?: EngineName
  secret?: string
  /** variables of the terminal it was started in, which its settings name */
  env?: Record<string, string>
  /** a project of the manager's that this folder is the code of */
  ref?: string
}

export interface Settings {
  /** argon2 hash; none until the first visit has set one */
  password?: string
  /** signs the login cookies; a new password makes a new one, which ends every session */
  secret: string
  /** projects get `<ref>.<baseDomain>` by themselves */
  baseDomain: string
  /** the manager's own address behind the proxy */
  managerDomain?: string
  /** names under .localhost answer with HTTPS too, with a certificate of Caddy's own */
  localHttps?: boolean
  /** the manager runs Caddy itself */
  ownCaddy?: boolean
  /** hosts whose certificate nginx has been seen to accept */
  nginxCerts?: string[]
  projects: Project[]
}

export type State = 'starting' | 'running' | 'stopping' | 'paused' | 'failed'

/** Something the visitor can put right; the message is shown to them. */
export class ManagerError extends Error {}

interface Running {
  state: State
  child?: Bun.Subprocess
  error?: string
  /** failed starts in a row, for the wait before the next */
  failures: number
  retry?: ReturnType<typeof setTimeout>
}

const FIRST_PORT = 54400
/** as the Supabase CLI's, for a project started from its folder */
const FIRST_FOLDER_PORT = 54321
const RESERVED = new Set(['api', 'www', 'mail', 'admin', 'bunbase', 'studio', 'new', 'default', 'localhost'])

/** Names under .localhost always mean this computer: they get plain HTTP, and no certificate. */
export const isLocalName = (host: string): boolean => host === 'localhost' || host.endsWith('.localhost')

/** A host name as it may go into a proxy's configuration, or an error. */
export function hostName(input: string): string {
  const host = input.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '')
  const label = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?'
  if (host.length > 253 || !new RegExp(`^(${label}\\.)+${label}$`).test(host) || /\.\d+$/.test(host)) {
    throw new ManagerError(`"${input.trim()}" is not a domain name. Write it like api.example.com, without a port or path.`)
  }
  return host
}

/** Settings of one project that must not reach the others through the manager's own environment. */
const NOT_PASSED_ON =
  /^(PORT|HOST|DATABASE_URL|API_EXTERNAL_URL|GOTRUE_.*|SUPABASE_.*|S3_.*|BUNBASE_(PORT|ENGINE|DATABASE_URL|JWT_.*|SITE_URL|API_EXTERNAL_URL|URI_ALLOW_LIST|STORAGE.*|S3_.*|DEPLOY_.*|PROJECT_.*|BEHIND_PROXY))$/

/** Stop process `pid` if its command line has `mark` in it: the number may belong to another program by now. */
export async function stopProcess(pid: number, mark: string, signal: NodeJS.Signals): Promise<void> {
  const isIt = () => Bun.spawnSync(['ps', '-ww', '-p', String(pid), '-o', 'command='], { stdout: 'pipe', stderr: 'ignore' }).stdout.toString().trim().concat(' ').includes(mark)
  if (!isIt()) return
  process.kill(pid, signal)
  for (let i = 0; i < 200 && isIt(); i++) await Bun.sleep(100)
}

/** A name as it goes into addresses. */
const refOf = (name: string): string =>
  name.normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'project'

const OWN_DATA = ['pgdata', 'db', 'storage']

/** Whether there is any file in it. */
const hasCode = (dir: string): boolean => existsSync(dir) && readdirSync(dir, { recursive: true, withFileTypes: true }).some((e) => e.isFile())

/** Bring what an earlier version kept in the project's folder here. Only the link to another server stays there. (env.json was never
 * in a folder: one there came with somebody's code, and must not set variables of the program.) */
function moveData(from: string, to: string): boolean {
  const names = existsSync(from) ? readdirSync(from).filter((n) => !['link.json', '.gitignore', 'server.json', 'server.log', 'env.json'].includes(n)) : []
  if (!names.length) return false
  const pidFile = join(from, 'pgdata', 'postmaster.pid')
  const pids = [join(from, 'server.json'), pidFile].filter((f) => existsSync(f)).map((f) => (f === pidFile ? parseInt(readFileSync(f, 'utf8'), 10) : (JSON.parse(readFileSync(f, 'utf8')) as { pid: number }).pid))
  for (const pid of pids) {
    let alive = pid > 0
    try {
      process.kill(pid, 0)
    } catch (e) {
      alive = (e as { code?: string }).code === 'EPERM'
    }
    if (alive) throw new ManagerError(`This folder's project runs already, with its data still in the folder (process ${pid}). Stop it (bunbase stop), then start it: its data then moves to the other projects'.`)
  }
  mkdirSync(join(to, '..'), { recursive: true })
  const part = `${to}.part`
  rmSync(part, { recursive: true, force: true })
  mkdirSync(part, { mode: 0o700 })
  try {
    for (const n of names) renameSync(join(from, n), join(part, n))
  } catch (e) {
    for (const n of names) if (existsSync(join(part, n))) renameSync(join(part, n), join(from, n))
    if ((e as { code?: string }).code !== 'EXDEV') throw e
    // another disk: all of it is copied before anything is removed
    for (const n of names) cpSync(join(from, n), join(part, n), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true })
    renameSync(part, to)
    for (const n of names) rmSync(join(from, n), { recursive: true, force: true })
  }
  if (existsSync(part)) renameSync(part, to)
  for (const n of ['server.json', 'server.log']) rmSync(join(from, n), { force: true })
  if (!existsSync(join(from, 'link.json'))) rmSync(from, { recursive: true, force: true })
  return true
}

export class Projects {
  readonly settings: Settings
  private running = new Map<string, Running>()
  /** one start, stop or delete at a time for a project */
  private queue = new Map<string, Promise<unknown>>()
  private closing = false
  /** called when a project's address may have changed */
  onChange: () => void = () => {}

  constructor(
    readonly home: string,
    private log: (m: string) => void = () => {},
    private command: string[] = IS_BINARY ? [process.execPath] : [process.execPath, Bun.main],
    private engine = defaultEngine({ platform: process.platform, arch: process.arch })
  ) {
    mkdirSync(join(home, 'projects'), { recursive: true })
    // keys, passwords and every project's data
    chmodSync(home, 0o700)
    this.settings = existsSync(this.file)
      ? (JSON.parse(readFileSync(this.file, 'utf8')) as Settings)
      : { secret: randomBytes(32).toHex(), baseDomain: 'localhost', projects: [] }
    if (!existsSync(this.file)) this.save() // (the command line signs its requests with the secret)
  }

  private get file(): string {
    return join(this.home, 'manager.json')
  }

  /** All of it, or the old file: never half. */
  save(): void {
    const part = `${this.file}.part`
    writeFileSync(part, `${JSON.stringify(this.settings, null, 2)}\n`, { mode: 0o600 })
    renameSync(part, this.file)
  }

  list(): Project[] {
    return [...this.settings.projects].sort((a, b) => a.name.localeCompare(b.name))
  }

  get(ref: string): Project | undefined {
    return this.settings.projects.find((p) => p.ref === ref)
  }

  /** Where it keeps its data. */
  dir(ref: string): string {
    return join(this.home, 'projects', ref)
  }

  /** Where its supabase/ folder is. */
  codeDir(ref: string): string {
    return this.get(ref)?.folder ?? this.dir(ref)
  }

  state(ref: string): { state: State; error?: string } {
    const { state, error } = this.running.get(ref) ?? { state: this.get(ref)?.paused ? 'paused' : 'starting' }
    return { state, error }
  }

  /** The names this project answers to, its own domain first. */
  hosts(p: Project): string[] {
    return [...new Set([p.domain, `${p.ref}.${this.settings.baseDomain}`].filter((h) => h !== undefined))]
  }

  /** The manager's own name in front: its domain, or one for this computer while projects have such names too. */
  managerHost(): string | undefined {
    return this.settings.managerDomain ?? (isLocalName(this.settings.baseDomain) ? 'bunbase.localhost' : undefined)
  }

  /** Its public name, when it has one that others can reach. */
  publicHost(p: Project): string | undefined {
    return this.hosts(p).find((h) => !isLocalName(h))
  }

  /** The address an app uses. */
  apiUrl(p: Project): string {
    const host = this.publicHost(p)
    return host ? `https://${host}` : `http://127.0.0.1:${p.port}`
  }

  async serviceKey(ref: string): Promise<string> {
    // (one started from its folder has the well-known local keys, as with the Supabase CLI, unless it was given a secret)
    const secret = readOwnSecret(this.dir(ref)) ?? DEFAULT_JWT_SECRET
    return (await deriveApiKeys(secret, 'deterministic')).serviceRoleKey
  }

  /** Whether another project, or the manager, has this name already. */
  refuseTaken(host: string, except?: string): void {
    const owner = this.settings.projects.find((p) => p.ref !== except && this.hosts(p).includes(host))
    if (owner) throw new ManagerError(`${host} already belongs to the project ${owner.name}.`)
    if (host === this.managerHost() && except !== '') throw new ManagerError(`${host} is the address of this manager.`)
  }

  /** The engines this computer can run, the best first: what the New project page offers. */
  engines(): EngineName[] {
    return nativeSupported({ platform: process.platform, arch: process.arch }) ? ['native', 'wasm'] : ['wasm']
  }

  create(input: string, engineName = ''): Project {
    const engine = engineName === '' ? this.engine : this.engines().find((e) => e === engineName)
    if (!engine) throw new ManagerError(`The ${engineName} engine cannot run on this computer. Choose another.`)
    const name = input.trim()
    if (!name) throw new ManagerError('Give the project a name.')
    if (name.length > 60) throw new ManagerError('A name can have 60 characters at most.')
    const ref = this.freeRef(refOf(name))
    const dir = this.dir(ref)
    mkdirSync(join(dir, 'supabase', 'migrations'), { recursive: true })
    createOwnSecret(dir, join(dir, '.bunbase', 'pgdata'))
    const project: Project = { ref, name, port: this.nextPort(), createdAt: new Date().toISOString(), paused: false, engine }
    this.settings.projects.push(project)
    this.save()
    void this.start(ref)
    return project
  }

  private freeRef(base: string): string {
    let ref = base
    for (let n = 2; RESERVED.has(ref) || this.get(ref) || existsSync(this.dir(ref)) || this.isTaken(`${ref}.${this.settings.baseDomain}`); n++) ref = `${base}-${n}`
    return ref
  }

  /** The project whose code is in this folder: made at the first time, with the data an earlier version kept in the folder. */
  adopt(from: Folder): { project: Project; isNew: boolean; changed: boolean; moved: boolean } {
    const folder = realFolder(from.folder)
    if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new ManagerError(`${from.folder} is not a folder.`)
    const base = refOf(from.id || basename(folder))
    const all = this.settings.projects
    let p = all.find((o) => o.folder === folder || (!o.folder && realFolder(this.dir(o.ref)) === folder))
    if (p && from.ref && p.ref !== from.ref) throw new ManagerError(`This folder is the project ${p.ref} already.`)
    let isNew = false
    let moved = false
    if (!p) {
      const old = join(folder, '.bunbase')
      const there = this.get(from.ref ?? base)
      if (from.ref && !there) throw new ManagerError(`There is no project ${from.ref} on this computer.`)
      if (there && !there.folder) {
        // made in the browser: only when asked for is it this folder's, as it may hold something else
        if (!from.ref) {
          throw new ManagerError(
            `There is a project "${there.ref}" already, which was made in the browser.\n    To use it for this folder: bunbase start --project-ref ${there.ref}\n    To make another: set another project_id in supabase/config.toml`
          )
        }
        if (OWN_DATA.some((d) => existsSync(join(old, d)))) throw new ManagerError(`This folder has a database of its own (${old}), and so has the project ${there.ref}. Delete one of them first.`)
        if (hasCode(join(this.dir(there.ref), 'supabase'))) throw new ManagerError(`The project ${there.ref} has settings, migrations or functions of its own. Get them into this folder first: bunbase link --project-ref ${there.ref}, then bunbase pull`)
        p = there
      } else if (there?.folder && !existsSync(there.folder)) {
        // moved, or other code of the same name, whose migrations must not run on this data: only the user knows
        if (!from.ref) {
          throw new ManagerError(
            `The project "${there.ref}" was in ${there.folder}, which is gone.\n    If this is that folder, moved: bunbase start --project-ref ${there.ref}\n    If it is another project: set another project_id in supabase/config.toml`
          )
        }
        if (OWN_DATA.some((d) => existsSync(join(old, d)))) throw new ManagerError(`This folder has a database of its own (${old}), and so has the project ${there.ref}. Delete one of them first.`)
        p = there
      } else if (from.ref) {
        throw new ManagerError(`The project ${from.ref} belongs to ${there!.folder}.`)
      } else {
        const ref = this.freeRef(base)
        moved = moveData(old, join(this.dir(ref), '.bunbase'))
        makeOwnFolder(this.dir(ref))
        const own = basename(folder)
        const name = (refOf(own) === base ? own : from.id || own).slice(0, 60)
        p = { ref, name, port: from.port ?? this.nextPort(FIRST_FOLDER_PORT), createdAt: new Date().toISOString(), paused: true }
        all.push(p)
        isNew = true
      }
      p.folder = folder
    }
    const before = JSON.stringify([p.port, p.engine, this.env(p)])
    const dir = this.dir(p.ref)
    if (from.secret) {
      const own = readOwnSecret(dir)
      if (from.secret.length < 32) throw new ManagerError('A JWT secret needs at least 32 characters.')
      if (own !== from.secret) writeFileSync(join(dir, '.bunbase', 'jwt-secret'), `${from.secret}\n`, { mode: 0o600 })
    }
    if (from.port) p.port = from.port
    const kept = readEngineChoice(dir)
    p.engine = from.engine ?? kept ?? p.engine ?? (existsSync(join(dir, '.bunbase', 'db')) && !existsSync(join(dir, '.bunbase', 'pgdata')) ? 'wasm' : this.engine)
    if (p.engine !== kept) writeEngineChoice(dir, p.engine)
    if (from.env) writeFileSync(startEnvFile(dir), JSON.stringify(from.env), { mode: 0o600 })
    this.save()
    forgetPlaces()
    if (!this.running.has(p.ref)) this.running.set(p.ref, { state: 'paused', failures: 0 })
    return { project: p, isNew, moved, changed: !!from.secret || JSON.stringify([p.port, p.engine, this.env(p)]) !== before }
  }

  private isTaken(host: string): boolean {
    return host === this.settings.managerDomain || this.settings.projects.some((p) => this.hosts(p).includes(host))
  }

  private nextPort(from = FIRST_PORT, except?: string): number {
    const used = new Set(this.settings.projects.filter((p) => p.ref !== except).map((p) => p.port))
    while (used.has(from)) from += 10
    return from
  }

  private inTurn<T>(ref: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.queue.get(ref) ?? Promise.resolve()).then(fn, fn)
    this.queue.set(ref, next.catch(() => {}))
    return next
  }

  /** Start what is not paused. */
  startAll(): void {
    for (const p of this.settings.projects) {
      if (p.paused) this.running.set(p.ref, { state: 'paused', failures: 0 })
      else void this.start(p.ref)
    }
  }

  start(ref: string): Promise<void> {
    return this.inTurn(ref, () => this.launch(ref))
  }

  private async launch(ref: string): Promise<void> {
    const p = this.get(ref)
    const before = this.running.get(ref)
    if (!p || p.paused || this.closing || before?.child) return
    clearTimeout(before?.retry)
    const run: Running = { state: 'starting', failures: before?.failures ?? 0 }
    this.running.set(ref, run)
    try {
      if (!existsSync(this.codeDir(ref))) throw new Error(`its folder is gone: ${p.folder}. If it was moved, run this in the new place: bunbase start --project-ref ${ref}`)
      await this.stopLeftOver(ref)
      await this.settlePort(p)
      const logFile = join(this.dir(ref), '.bunbase', 'server.log')
      writeFileSync(logFile, '', { mode: 0o600 })
      const startedAt = Date.now()
      const child = Bun.spawn([...this.command, 'start', '--dir', this.codeDir(ref), '--host', '127.0.0.1', '--port', String(p.port), '--engine', p.engine ?? this.engine], {
        cwd: this.codeDir(ref),
        env: this.env(p),
        stdin: 'ignore',
        stdout: Bun.file(logFile),
        stderr: Bun.file(logFile),
      })
      run.child = child
      void child.exited.then((code) => this.ended(ref, run, code, Date.now() - startedAt))
      // it writes this file once it answers
      while (run.child && readServerLock(this.dir(ref))?.pid !== child.pid) await Bun.sleep(50)
      if (!run.child) return
      // it moves on by itself when another program took the port in the meantime
      const port = readServerLock(this.dir(ref))?.port
      if (port && port !== p.port) {
        p.port = port
        this.save()
      }
      run.state = 'running'
      delete run.error
      this.log(`${p.name} is running at ${this.apiUrl(p)}`)
      this.onChange()
    } catch (e) {
      run.state = 'failed'
      run.error = (e as Error).message
      this.log(`${p.name} could not start: ${run.error}`)
    }
  }

  private env(p: Project): Record<string, string> {
    const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && !NOT_PASSED_ON.test(e[0])))
    if (p.folder) {
      Object.assign(env, startedWith(this.dir(p.ref)))
      env.BUNBASE_PROJECT_FOLDER = '1'
    }
    env.BUNBASE_HOME = this.home // where it finds that its data is here
    env.BUNBASE_PROJECT_REF = p.ref
    env.BUNBASE_PROJECT_NAME = p.name
    if (p.siteUrl) env.BUNBASE_SITE_URL = p.siteUrl
    if (this.publicHost(p)) {
      env.BUNBASE_API_EXTERNAL_URL = this.apiUrl(p)
      env.BUNBASE_BEHIND_PROXY = '1'
    }
    return env
  }

  /** Two of its ports must be free: the API's, and Studio's two above it. The one between is the database's, which it can do without. */
  private async settlePort(p: Project): Promise<void> {
    for (let port = p.port; port < 65_000; port = this.nextPort(port + 10, p.ref)) {
      if ((await findAvailablePort(port, '127.0.0.1', 1)) === null || (await findAvailablePort(port + 2, '127.0.0.1', 1)) === null) continue
      if (port !== p.port) {
        p.port = port
        this.save()
      }
      return
    }
    throw new Error('no free port was found')
  }

  /**
   * What a killed manager or project left running is stopped before a new start: the project's Bunbase, or its PostgreSQL
   * alone, which would keep the database locked.
   */
  private async stopLeftOver(ref: string): Promise<void> {
    const dir = this.dir(ref)
    const pid = readServerLock(dir)?.pid
    if (pid) await stopProcess(pid, `--dir ${this.codeDir(ref)} `, 'SIGTERM')
    const data = join(dir, '.bunbase', 'pgdata')
    const postgres = existsSync(join(data, 'postmaster.pid')) ? parseInt(readFileSync(join(data, 'postmaster.pid'), 'utf8'), 10) : 0
    if (postgres) await stopProcess(postgres, `-D ${data} `, 'SIGINT')
  }

  private ended(ref: string, run: Running, code: number | null, lived: number): void {
    run.child = undefined
    if (run.state === 'stopping' || this.closing) return
    run.state = 'failed'
    run.error = this.lastLines(ref) || `it stopped with code ${code}`
    run.failures = lived > 60_000 ? 1 : run.failures + 1
    const wait = Math.min(60, 2 ** (run.failures - 1))
    this.log(`${ref} stopped by itself (code ${code}); starting it again in ${wait} s. Log: ${join(this.dir(ref), '.bunbase', 'server.log')}`)
    run.retry = setTimeout(() => void this.start(ref), wait * 1000)
  }

  private lastLines(ref: string): string {
    try {
      return readFileSync(join(this.dir(ref), '.bunbase', 'server.log'), 'utf8').trim().split('\n').filter((l) => l.trim()).slice(-6).join('\n').slice(-1500)
    } catch {
      return ''
    }
  }

  private async halt(ref: string): Promise<void> {
    const run = this.running.get(ref)
    if (!run) return
    clearTimeout(run.retry)
    const { child } = run
    run.state = 'stopping'
    if (!child) return
    child.kill('SIGTERM')
    // it closes the database first; a kill would leave PostgreSQL to recover
    const kill = setTimeout(() => child.kill('SIGKILL'), 20_000)
    await child.exited
    clearTimeout(kill)
    run.child = undefined
  }

  pause(ref: string): Promise<void> {
    const p = this.get(ref)
    if (!p) throw new ManagerError('There is no such project.')
    p.paused = true
    this.save()
    // a start that is still waiting for its database must not hold this up
    const run = this.running.get(ref)
    if (run?.state === 'starting') {
      run.state = 'stopping'
      run.child?.kill('SIGTERM')
    }
    return this.inTurn(ref, async () => {
      await this.halt(ref)
      if (this.get(ref)?.paused) this.running.set(ref, { state: 'paused', failures: 0 })
      this.onChange()
    })
  }

  resume(ref: string): Promise<void> {
    const p = this.get(ref)
    if (!p) throw new ManagerError('There is no such project.')
    p.paused = false
    this.save()
    return this.start(ref)
  }

  /** Stop and start, for settings a project reads at its start. */
  restart(ref: string): Promise<void> {
    return this.inTurn(ref, async () => {
      if (this.get(ref)?.paused) return
      await this.halt(ref)
      this.running.delete(ref)
      await this.launch(ref)
    })
  }

  /** The project and all its data, for good. The code in a folder of the user's stays. */
  async remove(ref: string): Promise<void> {
    if (!this.get(ref)) throw new ManagerError('There is no such project.')
    await this.pause(ref)
    this.settings.projects = this.settings.projects.filter((p) => p.ref !== ref)
    this.save()
    this.running.delete(ref)
    rmSync(this.dir(ref), { recursive: true, force: true })
    this.onChange()
  }

  async close(): Promise<void> {
    this.closing = true
    await Promise.all([...this.running.keys()].map((ref) => this.halt(ref)))
  }
}
