/**
 * Storage backends for object bytes. The default is in-memory; persistent
 * drivers (disk, S3) implement the same StorageDriver interface.
 */
import type { StorageDriver } from '../types.js'

/** Reject keys with a `.` or `..` segment, which would escape the storage namespace on a filesystem. */
export function assertSafeStorageKey(key: string): void {
  if (key.split(/[\\/]/).some((s) => s === '.' || s === '..')) throw new Error(`invalid storage key: ${key}`)
}

/** Turn a provider's "not found" error into null; any other failure is thrown. */
export function missingAsNull(isMissing: (e: unknown) => boolean): (e: unknown) => null {
  return (e) => {
    if (isMissing(e)) return null
    throw e
  }
}

/** Delete keys a batch at a time, so a large list does not open every request at once. */
export async function deleteEach(keys: string[], remove: (key: string) => Promise<void>, batch = 32): Promise<void> {
  for (let i = 0; i < keys.length; i += batch) await Promise.all(keys.slice(i, i + batch).map(remove))
}

/**
 * Default driver - keeps object bytes in memory, keyed by "bucket/key".
 * Browser-safe (no fs); bytes are lost on restart.
 */
export class MemoryStorageDriver implements StorageDriver {
  private files = new Map<string, Uint8Array>()

  async put(key: string, data: Uint8Array): Promise<void> {
    this.files.set(key, data)
  }

  async get(key: string): Promise<Uint8Array | null> {
    return this.files.get(key) ?? null
  }

  async size(key: string): Promise<number | null> {
    return this.files.get(key)?.length ?? null
  }

  async getRange(key: string, start: number, end: number): Promise<Uint8Array | null> {
    return this.files.get(key)?.subarray(start, end + 1) ?? null
  }

  async delete(key: string): Promise<void> {
    this.files.delete(key)
  }

  async deleteMany(keys: string[]): Promise<void> {
    for (const k of keys) this.files.delete(k)
  }
}
