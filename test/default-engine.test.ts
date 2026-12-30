import { describe, expect, it } from 'bun:test'
import { defaultEngine } from '../src/default-engine.js'

/** The CLI's default engine. */
const host = (over: Partial<Parameters<typeof defaultEngine>[0]> = {}) => ({
  platform: 'linux',
  arch: 'x64',
  ...over,
})

describe('default engine', () => {
  it('is native on macOS and Linux, x64 and arm64', () => {
    expect(defaultEngine(host())).toBe('native')
    expect(defaultEngine(host({ platform: 'darwin', arch: 'arm64' }))).toBe('native')
  })

  it('is wasm where native binaries do not exist', () => {
    expect(defaultEngine(host({ platform: 'win32' }))).toBe('wasm')
    expect(defaultEngine(host({ arch: 'riscv64' }))).toBe('wasm')
  })
})
