/**
 * `bunbase service`: keep the manager (and so every project) running without a terminal. Started again when it fails, and when the
 * computer starts. systemd (a user service) on Linux, launchd (a login item) on macOS: nothing of ours stays between them and Bunbase.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { managerHome } from '../manager/projects.js'
import { ConfigError } from '../node/config-toml.js'
import { IS_BINARY } from '../node/engine-packages.js'
import { PROGRAM } from './again.js'
import type { CliOptions } from './options.js'

const NAME = 'bunbase'
const LABEL = 'dev.bunbase.manager'

export interface ServiceSpec {
  /** the program and its arguments */
  command: string[]
  /** variables the manager needs to find its own things */
  env: Record<string, string>
  /** where a macOS service writes what it prints (systemd has the journal) */
  log: string
}

/** What starts the manager as this program does now: the program file, and the script when it is not the single binary. */
export function serviceSpec(opts: Pick<CliOptions, 'host' | 'port' | 'portIsDefault'>, script = process.argv[1]): ServiceSpec {
  const env: Record<string, string> = {}
  if (process.env.BUNBASE_HOME) env.BUNBASE_HOME = process.env.BUNBASE_HOME
  if (process.env.PATH) env.PATH = process.env.PATH
  return {
    command: [PROGRAM, ...(IS_BINARY ? [] : [script]), '--host', opts.host, ...(opts.portIsDefault ? [] : ['--port', String(opts.port)])],
    env,
    log: join(managerHome(), 'service.log'),
  }
}

const unitWord = (s: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s.replaceAll('%', '%%') : `"${s.replace(/[\\"]/g, '\\$&').replaceAll('%', '%%').replaceAll('$', '$$$$')}"`)

/** The file for systemd. It starts the manager again 3 seconds after a failure, however many there are, and at every boot. */
export function systemdUnit(spec: ServiceSpec): string {
  return [
    '[Unit]',
    'Description=Bunbase',
    'After=network-online.target',
    'Wants=network-online.target',
    'StartLimitIntervalSec=0',
    '',
    '[Service]',
    `ExecStart=${spec.command.map(unitWord).join(' ')}`,
    ...Object.entries(spec.env).map(([k, v]) => `Environment=${unitWord(`${k}=${v}`)}`),
    'Restart=on-failure',
    'RestartSec=3',
    'TimeoutStopSec=90', // the projects stop first: their databases are shut down cleanly
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n')
}

const xml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** The file for launchd. Started at login and again whenever it fails; left alone when it stops by itself. */
export function launchdPlist(spec: ServiceSpec): string {
  const env = Object.entries(spec.env).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${spec.command.map((a) => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>ExitTimeOut</key><integer>90</integer>
  <key>StandardOutPath</key><string>${xml(spec.log)}</string>
  <key>StandardErrorPath</key><string>${xml(spec.log)}</string>
</dict>
</plist>
`
}

async function run(cmd: string[], quiet = false): Promise<{ ok: boolean; out: string }> {
  const p = Bun.spawn(cmd, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  const ok = (await p.exited) === 0
  if (!ok && !quiet) throw new ConfigError(`${cmd.join(' ')} failed: ${(err || out).trim()}`)
  return { ok, out: out + err }
}

const unitFile = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user', `${NAME}.service`)
const plistFile = () => join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`)

function check(): 'linux' | 'darwin' {
  if (process.getuid?.() === 0) {
    throw new ConfigError('PostgreSQL does not run as root, so the service is for an ordinary user. Make one (adduser bunbase), log in as it, and run this there.')
  }
  if (process.platform === 'linux') {
    if (!Bun.which('systemctl')) throw new ConfigError('This needs systemd (systemctl), which this computer does not have.')
    return 'linux'
  }
  if (process.platform === 'darwin') return 'darwin'
  throw new ConfigError('bunbase service works with systemd (Linux) and launchd (macOS).')
}

async function managerAnswers(): Promise<boolean> {
  const file = join(managerHome(), 'manager.url')
  if (!existsSync(file)) return false
  const res = await fetch(new URL('/health', readFileSync(file, 'utf8').trim()), { signal: AbortSignal.timeout(2000) }).catch(() => null)
  return res?.ok ?? false
}

async function install(opts: CliOptions): Promise<void> {
  const os = check()
  const spec = serviceSpec(opts)
  if (await managerAnswers()) console.log('\n  A Bunbase runs in a terminal now. Stop it (Ctrl+C there) when the service is in: they cannot both run.')
  if (os === 'linux') {
    const file = unitFile()
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, systemdUnit(spec))
    await run(['systemctl', '--user', 'daemon-reload'])
    await run(['systemctl', '--user', 'enable', '--now', NAME])
    // without this a user's services stop at logout and wait for a login after a restart
    const linger = await run(['loginctl', 'enable-linger', process.env.USER || ''], true)
    console.log(`\n  Bunbase runs as a service: it starts with this computer, and again after a failure.\n    unit: ${file}`)
    if (!linger.ok) console.log(`\n  To have it start at boot, before anybody logs in, run once as an administrator:\n    sudo loginctl enable-linger ${process.env.USER}`)
  } else {
    const file = plistFile()
    mkdirSync(dirname(file), { recursive: true })
    mkdirSync(dirname(spec.log), { recursive: true })
    writeFileSync(file, launchdPlist(spec))
    const domain = `gui/${process.getuid!()}`
    await run(['launchctl', 'bootout', domain, file], true) // an older one, if any
    await run(['launchctl', 'bootstrap', domain, file])
    console.log(`\n  Bunbase runs as a service: it starts when you log in, and again after a failure.\n    file: ${file}\n    log:  ${spec.log}`)
  }
  console.log('\n  bunbase service status | logs | uninstall\n')
}

async function uninstall(): Promise<void> {
  const os = check()
  if (os === 'linux') {
    const file = unitFile()
    if (!existsSync(file)) return void console.log('\n  The service is not installed.\n')
    await run(['systemctl', '--user', 'disable', '--now', NAME], true)
    rmSync(file, { force: true })
    await run(['systemctl', '--user', 'daemon-reload'], true)
  } else {
    const file = plistFile()
    if (!existsSync(file)) return void console.log('\n  The service is not installed.\n')
    await run(['launchctl', 'bootout', `gui/${process.getuid!()}`, file], true)
    rmSync(file, { force: true })
  }
  console.log('\n  The service is removed. Your projects and their data are as they were.\n')
}

async function status(): Promise<void> {
  const os = check()
  if (os === 'linux') {
    if (!existsSync(unitFile())) return void console.log('\n  The service is not installed: bunbase service install\n')
    console.log((await run(['systemctl', '--user', 'status', NAME, '--no-pager', '-n', '0'], true)).out)
  } else {
    if (!existsSync(plistFile())) return void console.log('\n  The service is not installed: bunbase service install\n')
    console.log((await run(['launchctl', 'print', `gui/${process.getuid!()}/${LABEL}`], true)).out.split('\n').filter((l) => /state|pid|last exit|runs/.test(l)).join('\n'))
  }
}

async function logs(): Promise<void> {
  const os = check()
  const cmd = os === 'linux' ? ['journalctl', '--user', '-u', NAME, '-n', '100', '-f'] : ['tail', '-n', '100', '-f', serviceSpec({ host: '', port: 0, portIsDefault: true }).log]
  await Bun.spawn(cmd, { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' }).exited
}

export async function service(opts: CliOptions): Promise<void> {
  const sub = opts.positionals[0]
  if (sub === 'install') return install(opts)
  if (sub === 'uninstall') return uninstall()
  if (sub === 'status') return status()
  if (sub === 'logs') return logs()
  throw new ConfigError('usage: bunbase service install [--host <address>] [--port <n>] | status | logs | uninstall')
}
