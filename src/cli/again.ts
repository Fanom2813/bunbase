/** Start this program again in its own place: the same process goes on, so a terminal, systemd or the manager that watches it notices nothing. */
import { IS_BINARY } from '../node/engine-packages.js'

// read when the program starts: an update replaces the file, and the settings of a project add to the environment
export const PROGRAM = process.execPath
const ENV = { ...process.env } as Record<string, string>

export function startAgain(env: Record<string, string> = {}, more: string[] = []): never {
  const args = process.argv.slice(IS_BINARY ? 2 : 1)
  const has = more.length > 0 && args.slice(-more.length).join('\0') === more.join('\0')
  process.execve!(PROGRAM, [PROGRAM, ...args, ...(has ? [] : more)], { ...ENV, ...env })
  throw new Error('the program could not be started again')
}
