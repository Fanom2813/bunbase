/** `bunbase` alone: the manager of all projects on this server, in the browser. */
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultEngine } from '../default-engine.js'
import { Projects, managerHome } from '../manager/projects.js'
import { Proxy } from '../manager/proxy.js'
import { startManager } from '../manager/server.js'
import { ConfigError } from '../node/config-toml.js'
import { ensurePostgres } from '../node/native/engine.js'
import { removeOldCache } from '../node/places.js'
import { findAvailablePort } from '../node/server.js'
import { isNetworkExposed } from '../security.js'
import { BUNBASE_BUILD, BUNBASE_VERSION } from '../types.js'
import { PROGRAM, startAgain } from './again.js'
import type { CliOptions } from './options.js'
import { printUpdateNotice } from './update-notice.js'

const DEFAULT_PORT = 54320
/** Tells the program that takes our place which port we had. */
const RESTARTED = 'BUNBASE_RESTARTED'

/** The program file as it is now: an update puts another one in its place while this one runs. */
const fileNow = (): string => {
  const s = statSync(PROGRAM, { throwIfNoEntry: false })
  return s ? `${s.ino} ${s.mtimeMs}` : ''
}

/** The version a restart would lead to, or undefined when that program does not start. */
function installedVersion(): () => Promise<string | undefined> {
  let known = fileNow()
  let version: Promise<string | undefined> = Promise.resolve(BUNBASE_BUILD)
  return () => {
    const now = fileNow()
    if (now !== known) {
      known = now
      version = (async () => {
        const run = Bun.spawn([PROGRAM, '--version'], { stdin: 'ignore', stderr: 'ignore', timeout: 15_000 })
        const text = (await new Response(run.stdout).text()).trim()
        return (await run.exited) === 0 && /^\d+\.\d+\.\d+\S*$/.test(text) ? text : undefined
      })().catch(() => undefined)
    }
    return version
  }
}

/** @param page a file that leads to `url`, for one with a token: other users can read the arguments of a program */
function openBrowser(url: string, page?: string): void {
  if (!process.stdout.isTTY || process.env.CI || process.env.SSH_CONNECTION) return
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'linux' && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) ? 'xdg-open' : null
  let target = url
  if (new URL(url).search) {
    // (a browser in a snap cannot read our folder: there, the page asks for the printed link)
    if (page && process.platform === 'darwin') writeFileSync((target = page), `<!doctype html><meta http-equiv="refresh" content="0;url=${url}">`, { mode: 0o600 })
    else target = new URL(new URL(url).pathname, url).href
  }
  if (cmd && Bun.which(cmd)) Bun.spawn([cmd, target], { stdout: 'ignore', stderr: 'ignore' }).unref()
}

/** The manager that runs for this home already, asked at its address: a number in a file proves nothing. */
export async function runningManager(file: string): Promise<string | undefined> {
  if (!existsSync(file)) return undefined
  const url = readFileSync(file, 'utf8').trim()
  const res = await fetch(new URL('/health', url), { signal: AbortSignal.timeout(2000) }).catch(() => null)
  return ((await res?.json().catch(() => null)) as { name?: string } | null)?.name === 'bunbase' ? url : undefined
}

export async function manage(opts: CliOptions): Promise<void> {
  if (process.getuid?.() === 0) throw new ConfigError('PostgreSQL does not run as root. Start bunbase as an ordinary user.')
  const log = (m: string) => console.log(`  ${m}`)
  const home = managerHome()
  const projects = new Projects(home, log)
  const lock = join(home, 'manager.url')
  const other = await runningManager(lock)
  if (other) {
    console.log(`\n  Bunbase is running already: ${other}\n`)
    return openBrowser(other, join(home, 'setup.html'))
  }
  const before = Number(process.env[RESTARTED])
  delete process.env[RESTARTED]
  const port = await findAvailablePort(before || (opts.portIsDefault ? DEFAULT_PORT : opts.port), opts.host, opts.portIsDefault ? 20 : 1)
  if (port === null) throw new ConfigError(`port ${opts.port} is in use: choose another with --port <n>`)

  const proxy = new Proxy({ home, log })
  const program = { version: BUNBASE_BUILD, installed: installedVersion(), restart: () => void stop(true), quit: () => void stop(false) }
  removeOldCache()
  const manager = startManager({ port, host: opts.host, projects, proxy, log, program })
  const first = !projects.settings.password
  // (with a password set, the link for the first one leads to the login)
  writeFileSync(lock, first ? manager.setupUrl : manager.url, { mode: 0o600 })
  console.log(`\n  bunbase ${BUNBASE_BUILD}\n\n    Open: ${first ? manager.setupUrl : manager.url}\n    Data: ${home}\n`)
  if (first && isNetworkExposed(opts.host)) console.log("    From another computer, put this server's address in place of localhost.\n")
  if (!before) openBrowser(first ? manager.setupUrl : manager.url, join(home, 'setup.html'))

  let stopping = false
  let again = false
  const stop = async (restart: boolean) => {
    // (Ctrl+C during a restart means to stop)
    again = restart
    if (stopping) return
    stopping = true
    console.log(`\n  ${restart ? 'restarting' : 'stopping the projects'}…`)
    await manager.close()
    rmSync(lock, { force: true })
    rmSync(join(home, 'setup.html'), { force: true })
    if (!again) process.exit(0)
    startAgain({ [RESTARTED]: String(manager.port) })
  }
  process.on('SIGINT', () => void stop(false))
  process.on('SIGTERM', () => void stop(false))

  if (projects.settings.ownCaddy) await proxy.startCaddy().catch((e: Error) => log(e.message))
  projects.startAll()
  projects.onChange()
  proxy.watch()
  // so that the first project does not have to wait for it
  if (!projects.settings.projects.length && defaultEngine({ platform: process.platform, arch: process.arch }) === 'native') {
    void ensurePostgres(undefined, undefined, log).catch((e: Error) => log(e.message))
  }
  void printUpdateNotice(BUNBASE_VERSION)

  // A newer Bunbase put in place of this one (an update, `bun run update:local`) is taken up by itself, as Supabase's tools run what is
  // installed: projects are offline for a few seconds, then run on it. Only one that starts, and has stayed the same for two looks, so
  // that a copy still being written is not taken. BUNBASE_NO_AUTO_RESTART=1 leaves it to the Restart button.
  if (!process.env.BUNBASE_NO_AUTO_RESTART) {
    let seen: string | undefined
    const watch = setInterval(async () => {
      if (stopping) return
      const next = await program.installed().catch(() => undefined)
      if (!next || next === BUNBASE_BUILD) return void (seen = undefined)
      if (seen !== next) return void (seen = next)
      log(`bunbase ${next} is installed: starting it (this one is ${BUNBASE_BUILD})`)
      clearInterval(watch)
      void stop(true)
    }, 20_000)
    watch.unref()
  }
}
