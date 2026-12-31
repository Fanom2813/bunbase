/**
 * `bunbase start` and `stop` in a project's folder. One Bunbase runs all projects of this computer (the manager): this hands the
 * folder to it, starting it when it does not run, as `supabase start` hands a project to Docker. The folder keeps the code; the
 * database, the files and the keys are with the other projects' in ~/.bunbase.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from '../crypto.js'
import { cliToken, managerProof } from '../manager/server.js'
import { ConfigError, startedWith } from '../node/config-toml.js'
import { IS_BINARY } from '../node/engine-packages.js'
import { forgetPlaces, managerHome, stateDir } from '../node/places.js'
import { readServerLock } from '../node/server-lock.js'
import { isLoopback } from '../studio/server.js'
import { PROGRAM } from './again.js'
import { projectsHere } from './link.js'
import { runningManager } from './manager.js'
import type { CliOptions } from './options.js'

interface Answer {
  ref: string
  name: string
  port: number
  state: string
  busy: boolean
  error?: string
  log: string
  isNew?: boolean
  moved?: boolean
  was?: string
  changed?: boolean
}

/** A server of its own, in this terminal: what the manager starts, containers, `--prod`, and options that only make sense for one. */
export const standsAlone = (opts: CliOptions): boolean =>
  !!process.env.BUNBASE_PROJECT_REF || !!process.env.BUNBASE_FOREGROUND || opts.foreground || opts.prod || opts.memory || !!opts.databaseUrl || !!opts.dataDir || opts.storageDirGiven || !isLoopback(opts.host)

const lockFile = () => join(managerHome(), 'manager.url')

/** What the manager itself needs of this terminal's variables. Those of a project are for that project alone. */
const BASIC = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_.*|TZ|TMPDIR|XDG_.*|DISPLAY|WAYLAND_DISPLAY|https?_proxy|no_proxy|HTTPS?_PROXY|NO_PROXY|SSL_CERT_.*|NODE_EXTRA_CA_CERTS|BUNBASE_(HOME|PG_DIR|CADDY_ADMIN|NGINX|NO_AUTO_RESTART|NO_UPDATE_CHECK|STUDIO_PACK))$/

async function startedManager(): Promise<string> {
  const there = await runningManager(lockFile())
  if (there) return there
  const home = managerHome()
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const logFile = join(home, 'manager.log')
  const log = openSync(logFile, 'a', 0o600)
  const child = Bun.spawn([PROGRAM, ...(IS_BINARY ? [] : [process.argv[1]]), 'manager'], {
    cwd: home,
    env: Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && BASIC.test(e[0]))),
    stdin: 'ignore',
    stdout: log,
    stderr: log,
    detached: true, // it goes on when this terminal is closed
  })
  child.unref()
  closeSync(log)
  for (let i = 0; i < 300; i++) {
    const url = await runningManager(lockFile())
    if (url) return url
    if (child.exitCode !== null) break
    await Bun.sleep(100)
  }
  throw new ConfigError(`Bunbase did not start. See ${logFile}:\n${readFileSync(logFile, 'utf8').trim().split('\n').slice(-6).join('\n')}`)
}

const OTHER = 'What answers at the address of the manager is an older Bunbase, or another program. Restart Bunbase (Server settings > Restart Bunbase), then try again.'

async function tell(address: string, what: string, body: unknown): Promise<Answer> {
  // (localhost may be ::1 too, where somebody else could listen)
  const manager = new URL(address)
  if (manager.hostname === 'localhost') manager.hostname = '127.0.0.1'
  const secret = projectsHere()?.settings.secret ?? ''
  // another program, of another user too, may have the port of one that crashed: it must get neither the token nor the variables
  const nonce = randomBytes(32).toHex()
  const shown = await fetch(new URL(`/cli/proof?nonce=${nonce}`, manager), { redirect: 'manual' }).then((r) => r.json() as Promise<{ proof?: string }>, () => null).catch(() => null)
  if (!secret || shown?.proof !== managerProof(secret, Number(manager.port), nonce)) throw new ConfigError(OTHER)
  const res = await fetch(new URL(`/cli/${what}`, manager), { method: 'POST', redirect: 'manual', headers: { authorization: `Bearer ${cliToken(secret)}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const answer = (await res.json().catch(() => null)) as (Answer & { message?: string }) | null
  if (res.ok && answer) return answer
  throw new ConfigError(answer?.message ?? OTHER)
}

const configText = (dir: string): string => {
  const file = join(dir, 'supabase', 'config.toml')
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}

/** Variables of this terminal that the project reads: those its settings name, and Bunbase's own. Kept for its next starts. */
function environment(opts: CliOptions): Record<string, string> {
  const named = new Set([...configText(opts.dir).matchAll(/env\(([A-Za-z_]\w*)\)/g)].map((m) => m[1]))
  const OWN = /^(BUNBASE_|GOTRUE_|S3_|OPENAI_|ANTHROPIC_API_KEY$|VAULT_ENC_KEY$|API_EXTERNAL_URL$)/
  const NOT = /^BUNBASE_(HOME|PORT|ENGINE|PROJECT_.*|BEHIND_PROXY|SINGLE_BINARY|FOREGROUND|RESTARTED|NO_.*|ACCESS_TOKEN|DEPLOY_URL|JWT_SECRET|DATABASE_URL|CADDY_ADMIN|NGINX|BUILD|STUDIO_PACK)$/
  // one the settings name is remembered when another terminal does not have it
  const isHere = stateDir(opts.dir) !== join(opts.dir, '.bunbase') // else the file is the folder's, whoever wrote it
  const kept = Object.entries(isHere ? startedWith(opts.dir) : {}).filter(([k]) => named.has(k))
  const now = Object.entries(process.env).filter((e): e is [string, string] => !!e[1] && (named.has(e[0]) || (OWN.test(e[0]) && !NOT.test(e[0]))))
  return { ...Object.fromEntries(kept), ...Object.fromEntries(now), ...(opts.storage === 's3' ? { BUNBASE_STORAGE: 's3' } : {}) }
}

async function handOver(opts: CliOptions, start: boolean): Promise<{ manager: string; answer: Answer }> {
  if (process.getuid?.() === 0) throw new ConfigError('PostgreSQL does not run as root. Start bunbase as an ordinary user.')
  let id: unknown
  try {
    id = (Bun.TOML.parse(configText(opts.dir)) as { project_id?: unknown }).project_id
  } catch {
    // the start says what is wrong with the file
  }
  const manager = await startedManager()
  const answer = await tell(manager, 'adopt', {
    folder: opts.dir,
    id: typeof id === 'string' ? id : undefined,
    port: opts.portIsDefault ? undefined : opts.port,
    engine: opts.engineTyped || process.env.BUNBASE_ENGINE ? opts.engine : undefined,
    secret: opts.secretFrom === 'given' ? opts.jwtSecret : undefined,
    env: environment(opts),
    ref: opts.projectRef,
    start,
  })
  forgetPlaces()
  if (answer.moved) console.log(`\n  The data of this project was in this folder. It is with your other projects now: ${stateDir(opts.dir)}`)
  return { manager, answer }
}

/** Before a command that makes a database: it is made where the others are. */
export async function placeHere(opts: CliOptions): Promise<void> {
  // (one that still runs in the folder, as before, goes on there until it is stopped)
  if (standsAlone(opts) || readServerLock(opts.dir) || stateDir(opts.dir) !== join(opts.dir, '.bunbase')) return
  await handOver(opts, false)
}

export async function startHere(opts: CliOptions): Promise<void> {
  const { manager, answer: first } = await handOver(opts, true)
  let now = first
  if (now.was === 'running' && !now.changed) {
    console.log(`\n  ${now.name} runs already: http://127.0.0.1:${now.port}  (Studio: http://127.0.0.1:${now.port + 2})\n\n  For new migrations: bunbase migrate. For changes in config.toml: bunbase config push, or bunbase stop and start.\n`)
    return
  }
  console.log(`\n  starting ${now.name}…`)
  while (now.busy) {
    await Bun.sleep(200)
    now = await tell(manager, 'state', { ref: first.ref })
  }
  if (now.state !== 'running') throw new ConfigError(`${now.name} does not start:\n${now.error ?? ''}\n\n    Its log: ${now.log}`)
  // what the project said when it came up: its addresses and keys
  const text = readFileSync(now.log, 'utf8')
  const from = text.indexOf('  bunbase running')
  const until = text.indexOf('  Use with supabase-js:')
  console.log(`\n${text.slice(Math.max(from, 0), until > from ? until : undefined).trimEnd()}\n`)
  for (const l of text.slice(0, Math.max(from, 0)).split('\n')) if (/⚠|warning|failed/i.test(l) && !/JWT/.test(l)) console.log(l)
  console.log(`  It runs in the background: bunbase stop stops it.\n    All projects: ${manager}\n             Log: ${now.log}\n`)
}

/** Whether the manager runs it, and it was told to stop. */
export async function stopHere(opts: CliOptions): Promise<boolean> {
  if (stateDir(opts.dir) === join(opts.dir, '.bunbase')) return false
  const manager = await runningManager(lockFile())
  const ref = stateDir(opts.dir).split('/').at(-2)
  if (!manager || !projectsHere()?.settings.projects.some((p) => p.ref === ref)) return false
  const { name } = await tell(manager, 'stop', { ref })
  console.log(`  ${name} is stopped. Its data stays.`)
  return true
}

/** `bunbase stop --all`: the manager, and so every project. */
export async function stopAll(): Promise<void> {
  const manager = await runningManager(lockFile())
  if (!manager) return console.log('  Bunbase does not run.')
  await tell(manager, 'quit', {})
  for (let i = 0; i < 900 && (await runningManager(lockFile())); i++) await Bun.sleep(100)
  for (let i = 0; i < 900 && existsSync(lockFile()); i++) await Bun.sleep(100)
  console.log('  Bunbase and all its projects are stopped.')
}
