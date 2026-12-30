/**
 * Which database engine the CLI uses when neither `--engine` nor `BUNBASE_ENGINE` picks one.
 * Kept apart from cli.ts (which runs on import) so the choice can be tested.
 */
export type EngineName = 'wasm' | 'native' | 'pgmem'

/** An engine by the name a person gives it (`memory` is pgmem), or undefined when there is none by that name. */
export function engineByName(name: string): EngineName | undefined {
  if (name === 'memory') return 'pgmem'
  return name === 'wasm' || name === 'native' || name === 'pgmem' ? name : undefined
}

export interface EngineHost {
  platform: string
  arch: string
}

/**
 * Native (embedded Postgres) where it can run: macOS/Linux on x64/arm64. Elsewhere (Windows) the WASM (PGlite) engine.
 */
export function nativeSupported(host: EngineHost): boolean {
  return (host.platform === 'darwin' || host.platform === 'linux') && (host.arch === 'arm64' || host.arch === 'x64')
}

export function defaultEngine(host: EngineHost): EngineName {
  return nativeSupported(host) ? 'native' : 'wasm'
}
