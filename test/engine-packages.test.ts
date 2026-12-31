import { describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readEngineChoice } from '../src/cli/engine.js'
import { ENGINE_PACKAGES } from '../src/node/engine-packages.js'
import { sha256Hex } from '../src/crypto.js'

const CLI = join(process.cwd(), 'src', 'cli.ts')
const { BUNBASE_ENGINE: _, DATABASE_URL: __, ...env } = process.env
const project = () => mkdtempSync(join(tmpdir(), 'tb-engine-'))
const run = (dir: string, ...args: string[]) => {
  const p = Bun.spawnSync([process.execPath, CLI, ...args, '--dir', dir], { env })
  return { text: p.stdout.toString() + p.stderr.toString(), code: p.exitCode }
}

describe('engines installed by the single binary', () => {
  it('are the versions the source uses', () => {
    const pinned = Object.values(ENGINE_PACKAGES)
    const lock = readFileSync('bun.lock', 'utf8')
    for (const { dependencies, lock: own } of pinned) {
      for (const [name, version] of Object.entries(dependencies)) {
        const spec = version.startsWith('npm:') ? version.slice(4) : `${name}@${version}`
        expect(own).toContain(`["${spec}"`)
        expect(lock).toContain(`["${spec}"`)
      }
    }
  })

  it('the added extensions are the files in assets', () => {
    const source = readFileSync('src/node/native/added-extensions.ts', 'utf8')
    for (const name of ['pgvector', 'index_advisor']) {
      for (const t of ['aarch64-apple-darwin', 'aarch64-unknown-linux-gnu', 'x86_64-apple-darwin', 'x86_64-unknown-linux-gnu']) {
        expect(source).toContain(`'${t}': '${sha256Hex(readFileSync(`assets/${name}/${t}.tar.gz`))}'`)
      }
    }
  })
})

describe('bunbase engine', () => {
  it('keeps the choice for the project, and a flag goes before it', () => {
    const dir = project()
    expect(run(dir, 'engine').text).toContain('nothing was chosen yet')
    expect(run(dir, 'engine', 'install', 'memory').code).toBe(0)
    expect(readEngineChoice(dir)).toBe('pgmem')
    expect(readFileSync(join(dir, '.bunbase', '.gitignore'), 'utf8')).toBe('*\n')
    expect(run(dir, 'engine').text).toContain('uses: memory')
    expect(run(dir, 'engine', '--engine', 'wasm').text).toContain('uses: wasm')
  })

  it('refuses a name it does not know', () => {
    const dir = project()
    expect(run(dir, 'engine', 'install', 'mysql').code).toBe(1)
    mkdirSync(join(dir, '.bunbase'))
    writeFileSync(join(dir, '.bunbase', 'engine'), 'mysql\n')
    expect(run(dir, 'engine').text).toContain('must say native, wasm or memory')
  })

  it('says that data in another engine is not moved', () => {
    const dir = project()
    mkdirSync(join(dir, '.bunbase', 'pgdata'), { recursive: true })
    expect(run(dir, 'engine', 'install', 'wasm').text).toContain('it is not moved')
  })
})
