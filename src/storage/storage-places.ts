/**
 * Some buckets on this server's disk and others in S3 storage,
 * at the same time. The bucket's id decides; the rows in storage.objects, and so
 * the access rules, are the same for both.
 */
import type { Database } from '../db/database.js'
import { ConfigError } from '../node/config-toml.js'
import { objectPath, type VersionRow, VERSIONS } from './objects.js'
import type { StorageDriver } from '../types.js'

export type Place = 'local' | 's3'

/** Where buckets keep their files: their own entry, else `default`. */
export interface Places {
  default: Place
  buckets: Record<string, Place>
}

const placeOf = (places: Places, bucketId: string): Place =>
  Object.hasOwn(places.buckets, bucketId) ? places.buckets[bucketId] : places.default

/** Files are copied this many at a time by {@link SplitStorageDriver.sync}. */
const PARALLEL = 8

export class SplitStorageDriver implements StorageDriver {
  readonly durable = true
  constructor(
    private drivers: Record<Place, StorageDriver>,
    private places: Places
  ) {}

  private isBucket(key: string): boolean {
    // bytes still being received always wait on the local disk
    return !key.startsWith('.')
  }
  private for(key: string): StorageDriver {
    const [first, second] = key.split('/', 2)
    if (first === VERSIONS) return this.drivers[placeOf(this.places, second)]
    return this.drivers[this.isBucket(key) ? placeOf(this.places, first) : 'local']
  }

  isRemote(key: string): boolean {
    return this.for(key).isRemote?.(key) ?? false
  }
  put(key: string, data: Uint8Array): Promise<void> {
    return this.for(key).put(key, data)
  }
  get(key: string): Promise<Uint8Array | null> {
    return this.for(key).get(key)
  }
  size(key: string): Promise<number | null> {
    return this.for(key).size!(key)
  }
  getRange(key: string, start: number, end: number): Promise<Uint8Array | null> {
    return this.for(key).getRange!(key, start, end)
  }
  putStream(key: string, body: AsyncIterable<Uint8Array>): Promise<void> {
    return this.for(key).putStream!(key, body)
  }
  getStream(key: string, start?: number, end?: number): Promise<ReadableStream<Uint8Array> | null> {
    return this.for(key).getStream!(key, start, end)
  }
  async copy(from: string, to: string): Promise<void> {
    const [source, target] = [this.for(from), this.for(to)]
    if (source === target) return target.copy!(from, to)
    if (!(await transfer(source, target, from, to))) throw new Error(`storage object missing: ${from}`)
  }
  async move(from: string, to: string): Promise<void> {
    const [source, target] = [this.for(from), this.for(to)]
    if (source === target) return target.move!(from, to)
    await this.copy(from, to)
    await source.delete(from)
  }
  delete(key: string): Promise<void> {
    return this.for(key).delete(key)
  }
  async deleteMany(keys: string[]): Promise<void> {
    for (const driver of new Set(keys.map((k) => this.for(k)))) {
      await driver.deleteMany(keys.filter((k) => this.for(k) === driver))
    }
  }

  // ── changing a bucket's place ───────────────────────────────────────────

  /** Buckets whose files are not where the settings now say. */
  private async misplaced(db: Database): Promise<{ id: string; from: Place; to: Place; files: number }[]> {
    const before = await savedPlaces(db)
    const { rows } = await db.query<{ id: string; files: number }>(
      `select bucket_id as id, count(*)::int as files from storage.objects where not is_delete_marker group by bucket_id order by bucket_id`
    )
    return rows
      .map(({ id, files }) => ({ id, files: Number(files), from: placeOf(before, id), to: placeOf(this.places, id) }))
      .filter((b) => b.from !== b.to)
  }

  /**
   * Call before serving: remembers where files go, and refuses settings that would
   * hide files that are elsewhere.
   *
   * @throws ConfigError
   */
  async check(db: Database): Promise<void> {
    const wrong = await this.misplaced(db)
    if (wrong.length > 0) {
      const list = wrong.map((b) => `${b.id}: ${b.files} file(s) are in ${b.from}, the settings say ${b.to}`)
      throw new ConfigError(`the files of some buckets are not where the settings say:\n    ${list.join('\n    ')}\n    Move them with: bunbase storage sync`)
    }
    await savePlaces(db, this.places)
  }

  /**
   * Bring every bucket's files to where the settings say. A bucket counts as moved
   * only once all of its files are copied, so this can be stopped and run again.
   */
  async sync(db: Database, log: (m: string) => void): Promise<void> {
    for (const { id, from, to, files } of await this.misplaced(db)) {
      log(`${id}: copying ${files} file(s) from ${from} to ${to}`)
      const { rows } = await db.query<VersionRow>(
        `select bucket_id, name, version, is_versioned from storage.objects where bucket_id = $1 and not is_delete_marker order by name`,
        [id]
      )
      const [source, target] = [this.drivers[from], this.drivers[to]]
      let next = 0
      const work = async (): Promise<void> => {
        for (let row = rows[next++]; row; row = rows[next++]) {
          const key = objectPath(row)
          if (!(await transfer(source, target, key, key)) && (await target.size!(key)) === null) {
            log(`${id}: ${row.name} has no file in ${from}, skipped`)
          }
        }
      }
      await Promise.all(Array.from({ length: PARALLEL }, work))
      const saved = await savedPlaces(db)
      await savePlaces(db, { ...saved, buckets: { ...saved.buckets, [id]: to } })
      await source.deleteMany(rows.map(objectPath))
      log(`${id}: done`)
    }
    await this.check(db)
  }
}

/** Copy one object between drivers; false when it is not in `source`. */
async function transfer(source: StorageDriver, target: StorageDriver, from: string, to: string): Promise<boolean> {
  const body = await source.getStream!(from)
  if (!body) return false
  await target.putStream!(to, body as unknown as AsyncIterable<Uint8Array>)
  return true
}

/** Where files went the last time the server ran. Before this was recorded, that was always the local disk. */
async function savedPlaces(db: Database): Promise<Places> {
  const { rows } = await db.query<{ value: Places }>(`select value from storage.config where key = 'places'`)
  return rows[0]?.value ?? { default: 'local', buckets: {} }
}

async function savePlaces(db: Database, places: Places): Promise<void> {
  await db.query(
    `insert into storage.config (key, value, updated_at) values ('places', $1::jsonb, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [JSON.stringify(places)]
  )
}
