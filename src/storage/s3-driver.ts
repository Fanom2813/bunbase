/**
 * Keeps uploaded files in Amazon S3, Cloudflare R2 or any
 * other S3-compatible service, through Bun's built-in S3 client.
 *
 * An object is stored at `<prefix>/<bucket>/<path>`, the layout the filesystem
 * driver uses on disk, so `aws s3 sync` moves a project from one to the other.
 */
import { ConfigError } from '../node/config-toml.js'
import type { StorageDriver } from '../types.js'
import { assertSafeStorageKey, deleteEach, missingAsNull } from './driver.js'

export interface S3StorageOptions {
  /** the bucket at the provider that holds every Bunbase bucket */
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  /** the provider's address; not needed for AWS */
  endpoint?: string
  region?: string
  /** folder inside the bucket, to share it between projects */
  prefix?: string
}

/**
 * The cloud storage settings in `env`, under the names Bun itself reads:
 * `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_ENDPOINT`,
 * `S3_REGION`, `S3_SESSION_TOKEN` (or the same with `AWS_`), and `S3_PREFIX`.
 *
 * @throws ConfigError naming what is missing
 */
export function s3StorageFromEnv(env: Record<string, string | undefined> = process.env): S3StorageOptions {
  const get = (name: string): string | undefined => env[`S3_${name}`]?.trim() || env[`AWS_${name}`]?.trim() || undefined
  const [bucket, accessKeyId, secretAccessKey] = ['BUCKET', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY'].map(get)
  if (!bucket || !accessKeyId || !secretAccessKey) {
    const missing = Object.entries({ S3_BUCKET: bucket, S3_ACCESS_KEY_ID: accessKeyId, S3_SECRET_ACCESS_KEY: secretAccessKey })
    throw new ConfigError(`S3 storage needs ${missing.filter(([, v]) => !v).map(([k]) => k).join(', ')} (for example in .env)`)
  }
  return {
    bucket,
    accessKeyId,
    secretAccessKey,
    sessionToken: get('SESSION_TOKEN'),
    endpoint: get('ENDPOINT'),
    region: get('REGION'),
    prefix: env.S3_PREFIX?.trim() || undefined,
  }
}

const isMissing = (e: unknown): boolean => (e as { code?: string }).code === 'NoSuchKey'
const missingIsNull = missingAsNull(isMissing)

export class S3StorageDriver implements StorageDriver {
  private client: Bun.S3Client
  private prefix: string

  constructor(opts: S3StorageOptions) {
    const { prefix, ...s3 } = opts
    this.prefix = prefix ? prefix.replace(/^\/+|\/+$/g, '') + '/' : ''
    this.client = new Bun.S3Client({ ...s3, partSize: 8 * 1024 * 1024, queueSize: 4, retry: 3 })
  }

  private key(key: string): string {
    // the filesystem driver refuses these too; a provider would keep them as they are, or not
    assertSafeStorageKey(key)
    return this.prefix + key
  }

  isRemote(): boolean {
    return true
  }

  /**
   * Write, read back and delete a small object, so wrong settings stop the start.
   *
   * @throws with the provider's own message
   */
  async check(): Promise<void> {
    const key = `.bunbase-check-${crypto.randomUUID()}`
    await this.put(key, new TextEncoder().encode('ok'))
    const read = await this.get(key)
    await this.delete(key)
    if (!read || new TextDecoder().decode(read) !== 'ok') throw new Error('a test file could not be read back')
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    await this.client.write(this.key(key), data)
  }

  async get(key: string): Promise<Uint8Array | null> {
    return this.client.file(this.key(key)).bytes().catch(missingIsNull)
  }

  async size(key: string): Promise<number | null> {
    return this.client.stat(this.key(key)).then((s) => s.size, missingIsNull)
  }

  async getRange(key: string, start: number, end: number): Promise<Uint8Array | null> {
    return this.client.file(this.key(key)).slice(start, end + 1).bytes().catch(missingIsNull)
  }

  /** One signed request: unlike `file.stream()`, it knows a missing object before the first byte. */
  async getStream(key: string, start = 0, end?: number): Promise<ReadableStream<Uint8Array> | null> {
    const headers: Record<string, string> = start > 0 || end !== undefined ? { range: `bytes=${start}-${end ?? ''}` } : {}
    const res = await fetch(this.client.presign(this.key(key), { expiresIn: 300 }), { headers })
    if (res.status === 404) return null
    if (!res.ok) throw await responseError('read', res)
    return res.body ?? new Blob([]).stream()
  }

  /** Sent in parts, as it arrives. */
  async putStream(key: string, body: AsyncIterable<Uint8Array>): Promise<void> {
    const path = this.key(key)
    const writer = this.client.file(path).writer()
    try {
      for await (const chunk of body) {
        writer.write(chunk)
        await writer.flush() // wait for the provider, so a fast sender can't fill memory
      }
    } catch (e) {
      // Bun's writer has no abort: ending it with an error still publishes what was sent
      await Promise.resolve(writer.end()).catch(() => {})
      await this.client.delete(path).catch(() => {})
      throw e
    }
    await writer.end()
  }

  /** Bun's client has no copy, so the bytes pass through this server, a part at a time. */
  async copy(from: string, to: string): Promise<void> {
    const body = await this.getStream(from)
    if (!body) throw new Error(`storage object missing: ${from}`)
    await this.putStream(to, body as unknown as AsyncIterable<Uint8Array>)
  }

  async move(from: string, to: string): Promise<void> {
    if (from === to) return
    await this.copy(from, to)
    await this.delete(from)
  }

  async delete(key: string): Promise<void> {
    await this.client.delete(this.key(key)).catch(missingIsNull)
  }

  async deleteMany(keys: string[]): Promise<void> {
    await deleteEach(keys, (k) => this.delete(k))
  }
}

async function responseError(what: string, res: Response): Promise<Error> {
  const text = await res.text().catch(() => '')
  const code = text.match(/<Code>([^<]+)/)?.[1] ?? ''
  return new Error(`S3 storage could not ${what} the object: HTTP ${res.status} ${code}`.trimEnd())
}
