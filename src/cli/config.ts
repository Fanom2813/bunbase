/** `bunbase config push`, `pull`, `diff` and `validate`: the settings of the linked project, as supabase/config.toml has them. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { copyOfConfig, ENV_REF } from '../node/config-file.js'
import { isSame, isShared, isTemplate, nameOf, resolved, shown, templatePath, type Change, type ConfigPush, type ConfigPushResult } from '../node/config-sync.js'
import { ConfigError } from '../node/config-toml.js'
import { loadProjectConfig } from '../node/load-config.js'
import type { RemoteProject } from '../node/remote.js'
import { editToml, isTable, settingsIn, valueAt, type Setting, type Table } from '../node/toml-edit.js'
import { ask, configFile, confirmed, linked, say, type Link } from './link.js'
import type { CliOptions } from './options.js'

/** The environment that env(NAME) is read from: this shell's, and the project's .env files as the Supabase CLI has them. */
function environment(dir: string): Record<string, string | undefined> {
  const files = ['.env', '.env.local', 'supabase/.env', 'supabase/.env.local'].map((f) => join(dir, f)).filter((f) => existsSync(f))
  return { ...Object.assign({}, ...files.map((f) => parseEnv(readFileSync(f, 'utf8')))), ...process.env }
}

function readConfig(dir: string): { text: string; table: Table } {
  const file = configFile(dir)
  if (!existsSync(file)) throw new ConfigError(`There is no ${file} yet: bunbase config pull`)
  const text = readFileSync(file, 'utf8')
  try {
    return { text, table: Bun.TOML.parse(text) as Table }
  } catch (e) {
    throw new ConfigError(`${file} is not valid TOML: ${(e as Error).message}`)
  }
}

const print = (changes: Change[]) => {
  for (const c of changes) say(`  ${c.name}: ${c.from ?? '(not set)'} -> ${c.to}`)
}

/** What this folder says, for the project. A secret that this computer does not have is not sent, so the project keeps its own. */
function toPush(dir: string, only: (path: string[]) => boolean): { push: ConfigPush; unset: string[]; here: string[] } {
  const env = environment(dir)
  const push: ConfigPush = { settings: [], templates: {}, apply: false }
  const unset: string[] = []
  const here: string[] = []
  for (const { path, value } of settingsIn(readConfig(dir).table)) {
    if (!only(path)) continue
    if (isTemplate(path)) {
      const file = resolve(dir, String(value))
      if (!existsSync(file)) throw new ConfigError(`${nameOf(path)} names a file that is not there: ${file}`)
      push.templates[nameOf(path.slice(0, -1))] = readFileSync(file, 'utf8')
    } else if (isShared(path)) {
      const v = resolved(value, env)
      if (v === undefined) unset.push(ENV_REF.exec(String([value].flat().find((x) => ENV_REF.test(String(x)))))![1])
      else push.settings.push({ path, value: v })
    } else if (['auth', 'storage', 'edge_runtime'].includes(path[0])) here.push(nameOf(path))
  }
  return { push, unset, here }
}

const send = async (link: Link, push: ConfigPush) => (await (await ask(link, '/config', push)).json()) as ConfigPushResult
const project = async (link: Link) => (await (await ask(link, '/project')).json()) as RemoteProject

async function compare(opts: CliOptions, link: Link, only: (path: string[]) => boolean = () => true) {
  const mine = toPush(opts.dir, only)
  const { changes, kept } = await send(link, mine.push)
  if (mine.unset.length) say(`Not set on this computer, so ${link.name} keeps what it has: ${mine.unset.join(', ')}`)
  if (mine.here.length) say(`For this computer only, so not sent: ${mine.here.join(', ')}`)
  for (const k of kept) say(`Stays as it is: ${k}`)
  return { ...mine, changes }
}

async function configDiff(opts: CliOptions): Promise<void> {
  const link = linked(opts.dir)
  const { changes } = await compare(opts, link)
  if (!changes.length) return say(`${link.name} has the settings of this folder.`)
  say(`What bunbase config push would change on ${link.name}:`)
  print(changes)
}

/** `only`: the settings to send, where not all are meant. */
export async function configPush(opts: CliOptions, only: (path: string[]) => boolean = () => true): Promise<void> {
  const link = linked(opts.dir)
  const { push, changes } = await compare(opts, link, only)
  if (!changes.length) return say(`${link.name} is up to date.`)
  say(`${opts.dryRun ? 'Would change' : 'To change'} on ${link.name} (${link.url}):`)
  print(changes)
  if (opts.dryRun) return
  if (!confirmed(opts, `Change them? ${link.name} starts again, which takes a few seconds.`)) return say('Nothing was changed.')
  const { started } = await project(link)
  await send(link, { ...push, apply: true })
  // it answers again once it has started with them
  const until = Date.now() + 90_000
  for (;;) {
    const now = await project(link).catch(() => undefined)
    if (now && now.started !== started) break
    if (Date.now() > until) throw new ConfigError(`${link.name} took the settings, but does not answer yet. If it cannot start with them, it goes back to those from before.`)
    await Bun.sleep(200)
  }
  const { changes: left } = await send(link, push)
  if (left.length) throw new ConfigError(`${link.name} could not start with these settings, and went back to those from before. Its log says why.`)
  say(`\u2713 ${link.name} runs with the new settings.`)
}

/** Whether git has a copy of the file as it is now. */
function isCommitted(file: string): boolean {
  const git = Bun.spawnSync(['git', 'status', '--porcelain', '--ignored', '--', file], { cwd: dirname(file), stdout: 'pipe', stderr: 'ignore' })
  return git.success && !git.stdout.toString().trim()
}

export async function configPull(opts: CliOptions): Promise<void> {
  const link = linked(opts.dir)
  const file = configFile(opts.dir)
  const { text, table } = readConfig(opts.dir)
  const env = environment(opts.dir)
  const copy = copyOfConfig(await (await ask(link, '/config')).text())
  const templates = (await (await ask(link, '/config/templates')).json()) as Record<string, string>

  const settings: Setting[] = []
  const changes: Change[] = []
  const files: [string, string][] = []
  const notes: string[] = []
  const wanted: string[] = []
  const theirs = Bun.TOML.parse(copy.text) as Table
  /** whether a secret of this computer goes with the settings beside this one: the one it has there, or one that is set under the name that comes */
  const hasSecret = (path: string[]) => {
    const beside = (t: Table) => settingsIn((valueAt(t, path.slice(0, -1)) as Table) ?? {}).map((s) => ({ path: [...path.slice(0, -1), ...s.path], value: s.value }))
    return beside(table).some((s) => shown(s.path, s.value) === '(secret)' || ENV_REF.test(String(s.value))) || beside(theirs).some((s) => env[ENV_REF.exec(String(s.value))?.[1] ?? ''] !== undefined)
  }
  for (const { path, value } of settingsIn(theirs)) {
    if (!isShared(path)) continue
    // a secret that stays must not be sent to an address that comes from elsewhere
    if (/(host|port|uri|url)$/.test(path.at(-1)!) && !isSame(path, valueAt(table, path), value) && hasSecret(path)) {
      notes.push(`${nameOf(path)} is ${shown(path, value)} there. The secret beside it would be sent to that address, so change it by hand if it is right`)
      continue
    }
    const mine = valueAt(table, path)
    const isRef = [value].flat().some((v) => ENV_REF.test(String(v)))
    if (mine !== undefined && !isTable(mine)) {
      // nobody but the project knows its secrets, so one that is set here stays
      if (isRef) continue
      const now = resolved(mine, env)
      if (now !== undefined && isSame(path, now, value)) continue
      if ([mine].flat().some((v) => ENV_REF.test(String(v)))) {
        notes.push(`${nameOf(path)} reads ${mine} here, and is ${shown(path, value)} there`)
        continue
      }
    } else if (isRef) wanted.push(ENV_REF.exec(String([value].flat()[0]))![1])
    settings.push({ path, value })
    changes.push({ name: nameOf(path), from: shown(path, mine), to: shown(path, value)! })
  }
  for (const [name, body] of Object.entries(templates)) {
    const own = templatePath(name)
    if (!own || typeof body !== 'string') continue
    const path = [...name.split('.'), 'content_path']
    const mine = valueAt(table, path)
    const at = typeof mine === 'string' ? mine : own
    const to = resolve(opts.dir, at)
    const old = existsSync(to) ? readFileSync(to, 'utf8') : undefined
    if (mine === undefined) settings.push({ path, value: own })
    if (old === body && mine !== undefined) continue
    if (old !== body) files.push([to, body])
    changes.push({ name: nameOf(path), from: old === undefined ? undefined : `(${old.length} characters)`, to: `(${body.length} characters, in ${at})` })
  }

  for (const n of notes) say(`Stays as it is: ${n}`)
  if (copy.dropped.length) say(`Left out, as another computer should not decide it here: ${copy.dropped.join(', ')}`)
  if (!changes.length) return say(`This folder has ${link.name}'s settings.`)
  const after = editToml(text, settings)
  say(`${opts.dryRun ? 'Would change' : 'To change'} in this folder:`)
  print(changes)
  if (opts.dryRun) return
  const lost = [file, ...files.map(([f]) => f)].filter((f) => existsSync(f) && !isCommitted(f))
  if (lost.length) {
    const said = `git has no copy of ${lost.join(', ')} as it is now`
    if (opts.yes) throw new ConfigError(`${said}. Commit it first, or run this without --yes and answer the question.`)
    say(`${said}.`)
  }
  if (!confirmed(opts, 'Change them?')) return say('Nothing was changed.')
  for (const [f, body] of files) {
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(f, body)
  }
  writeFileSync(file, after)
  say(`\u2713 ${file} has ${link.name}'s settings.`)
  if (wanted.length) say(`Secrets are not in it. To run it here, set: ${wanted.join(', ')}`)
}

function configValidate(opts: CliOptions): void {
  const { table } = readConfig(opts.dir)
  const env = environment(opts.dir)
  loadProjectConfig(opts.dir, env as NodeJS.ProcessEnv)
  const unset = settingsIn(table).flatMap(({ value }) => [value].flat().map((v) => ENV_REF.exec(String(v))?.[1]).filter((n): n is string => !!n && env[n] === undefined))
  if (unset.length) say(`Not set on this computer: ${[...new Set(unset)].join(', ')}`)
  say(`${configFile(opts.dir)} is fine.`)
}

export async function config(opts: CliOptions): Promise<void> {
  const sub = opts.positionals[0]
  if (sub === 'push') return configPush(opts)
  if (sub === 'pull') return configPull(opts)
  if (sub === 'diff') return configDiff(opts)
  if (sub === 'validate') return configValidate(opts)
  throw new ConfigError('usage: bunbase config push | pull | diff | validate')
}
