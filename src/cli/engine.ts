/** Which database engine a project uses: asked at its first start, or set with `bunbase engine install`, and kept in .bunbase/engine. */
import { stateDir } from '../node/places.js'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { engineByName, nativeSupported, type EngineName } from '../default-engine.js'
import { ConfigError } from '../node/config-toml.js'
import { hasEnginePackages, installEnginePackages } from '../node/engine-packages.js'
import { ensurePostgres } from '../node/native/engine.js'
import type { CliOptions } from './options.js'
import { makeOwnFolder } from './own-secret.js'

const choiceFile = (dir: string): string => join(stateDir(dir), 'engine')
/** Where each engine keeps a project's data (pgmem keeps none). */
const DATA = { native: 'pgdata', wasm: 'db' } as const

const CHOICES: { engine: EngineName; name: string; about: string }[] = [
  { engine: 'native', name: 'native', about: 'PostgreSQL 17. Everything works; the one for real use (12 MB download)' },
  { engine: 'wasm', name: 'wasm', about: 'PostgreSQL as WebAssembly, for development. One query at a time' },
  { engine: 'pgmem', name: 'memory', about: 'an imitation for throwaway previews. Keeps no data, no row-level security' },
]
const nameOf = (engine: EngineName): string => CHOICES.find((c) => c.engine === engine)!.name

/** The engine chosen for the project, or undefined when none was. */
export function readEngineChoice(dir: string): EngineName | undefined {
  const file = choiceFile(dir)
  if (!existsSync(file)) return undefined
  const engine = engineByName(readFileSync(file, 'utf8').trim())
  if (!engine) throw new ConfigError(`${file} must say native, wasm or memory`)
  return engine
}

/** Download the engine unless it is here, then keep it as the project's choice. */
async function installAndKeep(dir: string, engine: EngineName): Promise<void> {
  const log = (m: string) => console.log(`  ${m}`)
  if (engine === 'native') await ensurePostgres(undefined, undefined, log)
  else await installEnginePackages(engine, log)
  writeEngineChoice(dir, engine)
}

export function writeEngineChoice(dir: string, engine: EngineName): void {
  makeOwnFolder(dir)
  writeFileSync(choiceFile(dir), `${nameOf(engine)}\n`)
}

/** Ask which engine to use, at the first start of a project, when somebody is there to answer. */
export async function chooseEngine(opts: CliOptions): Promise<void> {
  if (!opts.engineIsDefault || opts.memory || opts.databaseUrl) return
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.CI || process.env.NODE_ENV === 'production') return
  if (existsSync(join(stateDir(opts.dir), DATA.native))) return // it has been using native
  const choices = CHOICES.filter((c) => c.engine !== 'native' || nativeSupported(process))
  console.log('\n  Which database engine should this project use?\n')
  choices.forEach((c, i) => console.log(`    ${i + 1}  ${c.name.padEnd(7)} ${c.about}`))
  console.log()
  for (;;) {
    const answer = prompt(`  Number or name [${choices[0].name}]:`)?.trim() || '1'
    const chosen = choices[Number(answer) - 1] ?? choices.find((c) => c.name === answer)
    if (!chosen) continue
    await installAndKeep(opts.dir, chosen.engine)
    opts.engine = chosen.engine
    opts.engineIsDefault = false
    return
  }
}

/** `bunbase engine` and `bunbase engine install <name>`. */
export async function engineCommand(opts: CliOptions): Promise<void> {
  const [sub, name, ...rest] = opts.positionals
  if (sub === undefined) {
    console.log(`  this project uses: ${nameOf(opts.engine)}${opts.engineIsDefault ? ' (the default; nothing was chosen yet)' : ''}`)
    return
  }
  const engine = sub === 'install' && rest.length === 0 && name ? engineByName(name) : undefined
  if (!engine) {
    console.error('usage: bunbase engine\n       bunbase engine install <native|wasm|memory>')
    process.exit(1)
  }
  const ready = engine !== 'native' && hasEnginePackages(engine)
  await installAndKeep(opts.dir, engine)
  console.log(`  ${nameOf(engine)} is ${ready ? 'already here' : 'ready'}; ${opts.dir} uses it from the next start`)
  const other = engine === 'native' ? 'wasm' : 'native'
  if (existsSync(join(stateDir(opts.dir), DATA[other]))) {
    console.log(`  \u26a0 the data this project has in the ${other} engine stays there: it is not moved, and not deleted`)
  }
}
