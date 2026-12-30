/**
 * Filesystem-backed storage driver on `Bun.file`. Persists object bytes as
 * files under a single root directory, with path-traversal protection on every
 * key.
 */
import { constants } from 'node:fs'
import { copyFile, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { dirname, join, normalize, relative, sep } from 'node:path'
import { assertSafeStorageKey, deleteEach, missingAsNull } from '../storage/driver.js'
import { STAGING } from '../storage/stream-io.js'
import { ApiError, type StorageDriver } from '../types.js'

/** Null for a missing file; any other failure is thrown. */
const missingIsNull = missingAsNull((e) => (e as NodeJS.ErrnoException).code === 'ENOENT')

/** On a disk `a` cannot be both a file and the folder of `a/b`; say so instead of failing with a disk error. */
function nameClash(e: unknown): never {
  if (['ENOTDIR', 'EISDIR', 'EEXIST', 'ENOTEMPTY'].includes((e as NodeJS.ErrnoException).code ?? '')) {
    throw new ApiError(409, {
      statusCode: '409',
      error: 'Duplicate',
      message: 'A file and a folder cannot have the same name when files are stored on disk',
    })
  }
  throw e
}

/**
 * {@link StorageDriver} that keeps object bytes as files under a
 * single root directory. Keys map to relative paths beneath the root.
 */
export class FsStorageDriver implements StorageDriver {
  readonly durable = true
  constructor(private root: string) {}

  /**
   * Resolve a storage key to an absolute path inside the root.
   *
   * SECURITY: rejects keys that escape the root (e.g. `../`); the normalized
   * path must stay under `root` + separator or the key is refused.
   *
   * @throws if the key would resolve outside the root directory.
   */
  private resolve(key: string): string {
    const path = normalize(join(this.root, key))
    // `a/../b/x` stays under the root but leaves its bucket
    assertSafeStorageKey(key)
    if (!path.startsWith(normalize(this.root) + sep)) throw new Error(`invalid storage key: ${key}`)
    return path
  }

  /** Write object bytes, creating parent directories as needed. */
  async put(key: string, data: Uint8Array): Promise<void> {
    await this.replace(key, (tmp) => Bun.write(tmp, data))
  }

  /**
   * Let `write` fill a temporary file, then rename it into place, so a write that
   * fails or is cut short never replaces (or half-writes) the object.
   */
  private async replace(key: string, write: (tmp: string) => Promise<unknown>): Promise<void> {
    const path = this.resolve(key)
    const tmp = join(this.root, STAGING, 'tmp', crypto.randomUUID())
    try {
      await write(tmp)
      await this.renameTo(tmp, path)
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {})
      nameClash(e)
    }
  }

  /** The folder is nearly always there already, so it is only made when the rename misses it. */
  private async renameTo(from: string, to: string): Promise<void> {
    try {
      await rename(from, to)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      await mkdir(dirname(to), { recursive: true })
      await rename(from, to)
    }
  }

  /** Read object bytes, or null if the key does not exist. */
  async get(key: string): Promise<Uint8Array | null> {
    return Bun.file(this.resolve(key)).bytes().catch(missingIsNull)
  }

  /** Size of an object in bytes, or null if the key does not exist. */
  async size(key: string): Promise<number | null> {
    return Bun.file(this.resolve(key)).stat().then((s) => s.size, missingIsNull)
  }

  /** Read bytes `start`..`end` (inclusive) without loading the whole file. */
  async getRange(key: string, start: number, end: number): Promise<Uint8Array | null> {
    return Bun.file(this.resolve(key)).slice(start, end + 1).bytes().catch(missingIsNull)
  }

  /** Stream an object to disk; it appears under `key` only once the stream ends. */
  async putStream(key: string, body: AsyncIterable<Uint8Array>): Promise<void> {
    await this.replace(key, async (tmp) => {
      await mkdir(dirname(tmp), { recursive: true })
      const file = Bun.file(tmp).writer({ highWaterMark: 1024 * 1024 })
      try {
        let waiting = 0
        for await (const chunk of body) {
          file.write(chunk)
          // wait for the disk now and then, so a fast sender can't fill memory
          if ((waiting += chunk.length) >= 1024 * 1024) {
            await file.flush()
            waiting = 0
          }
        }
      } finally {
        await file.end()
      }
    })
  }

  /** Stream bytes `start`..`end` (inclusive, whole file when omitted), or null if the key does not exist. */
  async getStream(key: string, start = 0, end?: number): Promise<ReadableStream<Uint8Array> | null> {
    const file = Bun.file(this.resolve(key))
    if (!(await file.exists())) return null
    // Bun knows this stream's length, so the response keeps its Content-Length
    return file.slice(start, end === undefined ? undefined : end + 1).stream()
  }

  /** Rename an object (same filesystem, so atomic), replacing any existing one. */
  async move(from: string, to: string): Promise<void> {
    await this.renameTo(this.resolve(from), this.resolve(to)).catch(nameClash)
  }

  /** Copy an object without reading it into memory, replacing any existing one. */
  async copy(from: string, to: string): Promise<void> {
    // on file systems that can (APFS, Btrfs, XFS), the copy shares the blocks: instant, and no extra space
    await this.replace(to, async (tmp) => {
      await mkdir(dirname(tmp), { recursive: true })
      await copyFile(this.resolve(from), tmp, constants.COPYFILE_FICLONE)
    })
  }

  /**
   * Remove what uploads cut off by a stop or crash left behind. Only while no other server uses the folder.
   *
   * @param keep whether this piece belongs to an upload that can still go on
   */
  async clearStaging(keep: (key: string) => boolean = () => false): Promise<void> {
    const root = join(this.root, STAGING)
    const files = await readdir(root, { recursive: true, withFileTypes: true }).catch(missingIsNull)
    const kept = new Set<string>()
    for (const f of files ?? []) {
      if (f.isDirectory()) continue
      const path = join(f.parentPath, f.name)
      if (keep(relative(this.root, path).replaceAll(sep, '/'))) kept.add(f.parentPath)
      else await rm(path, { force: true })
    }
    for (const f of files ?? []) {
      const path = join(f.parentPath, f.name)
      if (f.isDirectory() && dirname(f.parentPath) === root && !kept.has(path)) await rm(path, { recursive: true, force: true })
    }
  }

  /** Delete an object; a missing key is not an error. */
  async delete(key: string): Promise<void> {
    await rm(this.resolve(key), { force: true })
  }

  /** Delete several objects, 32 at a time. */
  async deleteMany(keys: string[]): Promise<void> {
    await deleteEach(keys, (k) => this.delete(k))
  }
}
