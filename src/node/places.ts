/**
 * Where Bunbase keeps things: all in one folder, `~/.bunbase` (BUNBASE_HOME). A project's code (supabase/: settings, migrations,
 * functions) may be in a folder of the user's; its database, files and keys are in `projects/<ref>/.bunbase` there, as Supabase keeps
 * them apart from the code. Only a server that runs without the manager (`start --foreground`, `--prod`) keeps them beside the code.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const managerHome = (): string => process.env.BUNBASE_HOME || join(homedir(), '.bunbase')

/** The same folder by one name, whatever links lead to it. */
export const realFolder = (dir: string): string => {
  try {
    return realpathSync(dir)
  } catch {
    return dir
  }
}

const known = new Map<string, string>()

/** Where the project whose code is in `dir` keeps its data. */
export function stateDir(dir: string): string {
  const home = managerHome()
  const key = `${home}\0${dir}`
  let place = known.get(key)
  if (!place) {
    let ref: string | undefined
    try {
      const { projects } = JSON.parse(readFileSync(join(home, 'manager.json'), 'utf8')) as { projects: { ref: string; folder?: string }[] }
      const folder = realFolder(dir)
      ref = projects.find((p) => p.folder === folder)?.ref
    } catch {
      // no manager here
    }
    place = join(ref ? join(home, 'projects', ref) : dir, '.bunbase')
    known.set(key, place)
  }
  return place
}

/** After the manager took a folder in. */
export const forgetPlaces = (): void => known.clear()

const OLD_CACHE = join(homedir(), '.cache', 'bunbase')

/** The place of a download that all projects share. One that an earlier version left in ~/.cache/bunbase is taken from there. */
export function shared(name: string): string {
  const path = join(homedir(), '.bunbase', 'shared', name)
  const old = join(OLD_CACHE, name)
  if (!existsSync(path) && existsSync(old)) {
    // (copied, as a program that runs may be using it; put in place at once, as several may do this together)
    const part = `${path}.${process.pid}.part`
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    cpSync(old, part, { recursive: true, verbatimSymlinks: true })
    try {
      renameSync(part, path)
    } catch (e) {
      rmSync(part, { recursive: true, force: true })
      if (!existsSync(path)) throw e
    }
  }
  return path
}

/** Remove what is left there, once no program runs from it. */
export function removeOldCache(): void {
  if (!existsSync(OLD_CACHE)) return
  const ps = Bun.spawnSync(['ps', '-axww', '-o', 'command='], { stdout: 'pipe', stderr: 'ignore' })
  if (ps.exitCode === 0 && !ps.stdout.toString().includes(OLD_CACHE)) rmSync(OLD_CACHE, { recursive: true, force: true })
}
