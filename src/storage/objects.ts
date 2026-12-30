/**
 * What an object is made of: its rows in storage.objects and the file each row stands for.
 *
 * A bucket keeps one version per name until versioning is turned on. From then on every write adds a row: the current
 * one has no `archived_at`, a delete only adds a marker, and deleting a version by its id is what frees its bytes.
 * While versioning is suspended, writes share one replaceable row again, the "null version" (`is_versioned` false).
 */
import type { Database, Querier } from '../db/database.js'
import type { Expiry } from './lifecycle.js'
import { ApiError, type RequestContext, type StorageDriver } from '../types.js'

export type Versioning = 'DISABLED' | 'ENABLED' | 'SUSPENDED'

/** Driver key prefix for the files of versions. Never a bucket. */
export const VERSIONS = '.bunbase-versions'

/** The condition on storage.objects for what a name shows now. */
export const LIVE = 'archived_at is null and not is_delete_marker'

/** What tells which file a row stands for. */
export interface VersionRow {
  bucket_id: string
  name: string
  version: string | null
  is_versioned?: boolean
}

/** A storage.objects row. */
export interface ObjectRow extends VersionRow {
  id: string
  owner: string | null
  owner_id?: string | null
  metadata: Record<string, unknown> | null
  user_metadata?: Record<string, unknown> | null
  created_at: Date | string | null
  updated_at: Date | string | null
  last_accessed_at: Date | string | null
  archived_at?: Date | string | null
  is_delete_marker?: boolean
}

/** Where a row's bytes are: the null version under the object's name, as before there were versions, the others by id. */
export function objectPath(row: VersionRow): string {
  return row.is_versioned ? `${VERSIONS}/${row.bucket_id}/${row.version}` : `${row.bucket_id}/${row.name}`
}

/** An object to write. */
export interface ObjectWrite {
  bucketId: string
  key: string
  metadata: Record<string, unknown>
  userMetadata?: Record<string, unknown> | null
  /** without it, a name that is taken is refused */
  upsert: boolean
  /** what the bucket's versioning was when it was last looked at; checked again as the row is written */
  versioning?: Versioning
  /** a row the caller must also be allowed to delete, for a move */
  removes?: string
}

export interface Written {
  row: ObjectRow
  /** put the rows back as they were, when the bytes could not be stored */
  undo: () => Promise<void>
}

export const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** The user a request writes as: `owner` only takes a uuid, `owner_id` takes any subject. */
export function ownerColumns(ctx: RequestContext): [uuid: string | null, id: string | null] {
  const sub = typeof ctx.claims?.sub === 'string' ? ctx.claims.sub : null
  return [sub && UUID.test(sub) ? sub : null, sub]
}

/**
 * Condition for names (or what `of` makes of them) that begin with a prefix, in a form an index can answer for every
 * role: `like` can't, where row-level security applies. U+10FFFF, never a character, sorts after all that may follow.
 */
export const startsWith = (of: string, prefix: string): string => `${of} collate "C" >= ${prefix} and ${of} collate "C" <= ${prefix} || chr(1114111)`

/** A text[] parameter, as Postgres reads one. */
export function textArray(items: string[]): string {
  return `{${items.map((s) => `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`).join(',')}}`
}

let lastMicros = 0
/** A strictly increasing microsecond timestamp (ISO, UTC): back-to-back writes never tie, as with Postgres clock_timestamp(). */
export function monotonicNow(): string {
  const micros = Math.max(Date.now() * 1000, lastMicros + 1)
  lastMicros = micros
  const ms = Math.floor(micros / 1000)
  return `${new Date(ms).toISOString().slice(0, 23)}${String(micros % 1000).padStart(3, '0')}Z`
}

const taken = () => new ApiError(409, { error: 'Duplicate', message: 'The resource already exists' })
const denied = () => new ApiError(403, { error: 'Unauthorized', message: 'new row violates row-level security policy' })
const codeOf = (e: unknown): unknown => (e as { code?: unknown }).code

/** One transaction that takes turns between the server's rights and the caller's. */
interface Turns {
  own: Querier
  caller: Querier
  /** run statements, then undo them: what is left is whether they were allowed */
  probe<T>(run: () => Promise<T>): Promise<T>
}

/** Snapshot of a row, with its times as text so that putting them back loses nothing. */
type Before = ObjectRow & { archived_text: string | null; updated_text: string | null }

export class ObjectRows {
  private tails = new Map<string, Promise<unknown>>()
  /** the conflict that means the name already has a current row */
  private readonly onCurrent: string

  constructor(
    private db: Database,
    private driver: StorageDriver
  ) {
    // the reduced engine has no versions, and its one row per name is a plain unique constraint
    this.onCurrent = db.engine.minimalBootstrap ? '(bucket_id, name)' : '(bucket_id, name collate "C") where archived_at is null'
  }

  /** Resolves when every write that is under way now is done, its row and its file. */
  settled(): Promise<unknown> {
    return Promise.all(this.tails.values())
  }

  /**
   * Run `fn` while nothing else writes or deletes these names: a row and its file change one after the other, and two
   * writers in between would leave one's row on the other's bytes.
   */
  async exclusive<T>(bucketId: string, names: string[], fn: () => Promise<T>, more: { bucketId: string; name: string }[] = []): Promise<T> {
    const keys = [...names.map((name) => ({ bucketId, name })), ...more].map((k) => `${k.bucketId}/${k.name}`)
    const release: (() => void)[] = []
    try {
      // always in the same order, so that two callers can't each wait for the other
      for (const key of [...new Set(keys)].sort()) {
        const before = this.tails.get(key)
        const { promise, resolve } = Promise.withResolvers<void>()
        this.tails.set(key, promise)
        release.push(() => {
          if (this.tails.get(key) === promise) this.tails.delete(key)
          resolve()
        })
        await before
      }
      return await fn()
    } finally {
      for (const done of release) done()
    }
  }

  async versioning(bucketId: string): Promise<Versioning> {
    const { rows } = await this.db.query<{ versioning_status: Versioning }>(`select versioning_status from storage.buckets where id = $1`, [bucketId])
    return rows[0]?.versioning_status ?? 'DISABLED'
  }

  private inTurns<T>(ctx: RequestContext, fn: (turns: Turns) => Promise<T>): Promise<T> {
    return this.db.withContext(ctx, (q) => {
      let role = ctx.role
      const as = (want: string): Querier => async (sql, params) => {
        if (role !== want) {
          await q(`select set_config('role', $1, true)`, [want])
          role = want
        }
        return q(sql, params)
      }
      return fn({
        own: as('none'),
        caller: as(ctx.role),
        probe: async (run) => {
          const before = role
          await q('savepoint probe')
          const result = await run()
          await q('rollback to savepoint probe') // also takes back a change of role
          role = before
          return result
        },
      })
    })
  }

  /** The insert every write comes down to. `conflict` follows it. */
  private insert(q: Querier, ctx: RequestContext, o: ObjectWrite, version: string, versioned: boolean, conflict: string, returning = true): Promise<{ rows: unknown[] }> {
    return q(
      `insert into storage.objects (bucket_id, name, owner, owner_id, metadata, user_metadata, version, created_at, updated_at, is_versioned)
       values ($1, $2, $3::text::uuid, $4::text, $5::jsonb, $6::jsonb, $7, $8::timestamptz, $8::timestamptz, $9::boolean) ${conflict}${returning ? ' returning *' : ''}`,
      [
        o.bucketId, o.key, ...ownerColumns(ctx), JSON.stringify(o.metadata), o.userMetadata == null ? null : JSON.stringify(o.userMetadata),
        version, monotonicNow(), versioned,
      ]
    )
  }

  private static readonly REPLACE = `do update set metadata = excluded.metadata, user_metadata = excluded.user_metadata, owner = excluded.owner,
    owner_id = excluded.owner_id, updated_at = excluded.updated_at, version = excluded.version`

  /** Try a write as the caller, whatever the bucket keeps: their policies judge a write over what the name shows now. */
  private async tryWrite(q: Querier, ctx: RequestContext, o: ObjectWrite, over: boolean): Promise<void> {
    // as a version, so that it can't clash with a null version that is no longer current
    await this.insert(q, ctx, o, crypto.randomUUID(), true, over ? `on conflict ${this.onCurrent} ${ObjectRows.REPLACE}` : '', false)
  }

  private async hiddenByMarker(o: ObjectWrite): Promise<boolean> {
    const sql = `select 1 from storage.objects where bucket_id = $1 and name = $2 and archived_at is null and is_delete_marker`
    return (await this.db.query(sql, [o.bucketId, o.key])).rows.length > 0
  }

  /** Fail now if the caller may not write this object. Nothing is kept. @throws */
  async mayWrite(ctx: RequestContext, o: ObjectWrite): Promise<void> {
    if (ctx.role === 'service_role') return
    const allowed = new Error('allowed')
    const attempt = (over: boolean) =>
      this.db
        .withContext(ctx, async (q) => {
          await this.tryWrite(q, ctx, o, over)
          throw allowed
        })
        .catch((e) => {
          if (e !== allowed) throw e
        })
    await attempt(o.upsert).catch(async (e) => {
      // a name that shows nothing because it was deleted is free
      if (codeOf(e) !== '23505' || !(await this.hiddenByMarker(o))) throw e
      await attempt(true)
    })
  }

  /** Make `o` the current row of its name, as the caller. Call it within {@link exclusive}. @throws when a policy or an existing object is in the way */
  async write(ctx: RequestContext, o: ObjectWrite, version: string): Promise<Written> {
    const at = [o.bucketId, o.key]
    if ((o.versioning ?? 'DISABLED') === 'DISABLED' && !o.removes) {
      const replaced = o.upsert ? (await this.db.query<Before>(`${BEFORE} and archived_at is null`, at)).rows[0] : undefined
      // (a row that is a version belongs to a bucket that has started keeping them since)
      const guard = this.db.engine.minimalBootstrap ? '' : 'where not objects.is_versioned'
      const conflict = o.upsert ? `on conflict ${this.onCurrent} ${ObjectRows.REPLACE} ${guard}` : ''
      try {
        // As Supabase: an INSERT policy is enough. Returning the row would need a SELECT policy too, so it is read back as the owner.
        const res = await this.db.withContext(ctx, async (q) => {
          await this.insert(q, ctx, o, version, false, conflict, false)
          await q(`select set_config('role', 'none', true)`)
          return q(`select * from storage.objects where bucket_id = $1 and name = $2 and version = $3`, [o.bucketId, o.key, version])
        })
        const row = res.rows[0] as ObjectRow | undefined
        if (row) return { row, undo: () => this.restore(row, replaced, undefined) }
      } catch (e) {
        if (codeOf(e) !== '23505' || (await this.versioning(o.bucketId)) === 'DISABLED') throw e
      }
    }

    return this.inTurns(ctx, async ({ own, caller, probe }) => {
      // held until the end, so that versioning can't be switched halfway
      const bucket = (await own(`select versioning_status from storage.buckets where id = $1 for share`, [o.bucketId])).rows[0] as { versioning_status: Versioning } | undefined
      if (!bucket) throw new ApiError(404, { error: 'Bucket not found', message: 'Bucket not found' })
      const status = bucket.versioning_status
      const rows = (await own(`${BEFORE} and (archived_at is null or not is_versioned) for update`, at)).rows as Before[]
      const current = rows.find((r) => !r.archived_at)
      if (current && !current.is_delete_marker && !o.upsert) throw taken()
      if (ctx.role !== 'service_role') {
        await probe(async () => {
          if (o.removes && (await caller(`delete from storage.objects where id = $1 returning id`, [o.removes])).rows.length === 0) {
            throw new ApiError(403, { error: 'Unauthorized', message: 'Access denied' })
          }
          await this.tryWrite(caller, ctx, o, o.upsert || !!current)
        })
      }
      const replaced = status === 'ENABLED' ? undefined : rows.find((r) => !r.is_versioned)
      const archived = current && current.id !== replaced?.id ? current : undefined
      if (archived) await own(`update storage.objects set archived_at = $2::timestamptz where id = $1`, [archived.id, monotonicNow()])
      const conflict =
        status === 'ENABLED' ? '' : `on conflict (bucket_id, name collate "C") where not is_versioned ${ObjectRows.REPLACE}, archived_at = null, is_delete_marker = false`
      const row = (await this.insert(own, ctx, o, version, status === 'ENABLED', conflict)).rows[0] as ObjectRow | undefined
      if (!row) throw denied()
      return { row, undo: () => this.restore(row, replaced, archived) }
    })
  }

  /** `version` leaves the rows alone when another write has replaced them since. */
  private restore(row: ObjectRow, replaced: Before | undefined, archived: Before | undefined): Promise<void> {
    return this.db.transaction(async (q) => {
      const undone = replaced
        ? await q(
            `update storage.objects set metadata = $3::jsonb, user_metadata = $4::jsonb, owner = $5, owner_id = $6, version = $7,
                    updated_at = $8::timestamptz, archived_at = $9::timestamptz, is_delete_marker = $10
              where id = $1 and version = $2 returning id`,
            [
              row.id, row.version, replaced.metadata == null ? null : JSON.stringify(replaced.metadata),
              replaced.user_metadata == null ? null : JSON.stringify(replaced.user_metadata), replaced.owner, replaced.owner_id ?? null,
              replaced.version, replaced.updated_text, replaced.archived_text, replaced.is_delete_marker ?? false,
            ]
          )
        : await q(`delete from storage.objects where id = $1 and version = $2 returning id`, [row.id, row.version])
      if (archived && undone.rows.length > 0) await q(`update storage.objects set archived_at = null where id = $1`, [archived.id])
    })
  }

  /**
   * Delete as the caller: names (a marker where the bucket keeps versions, for a name that has nothing too) and exact
   * versions. Then the bytes nothing refers to any more.
   *
   * @returns the rows deleted and the markers written; what is missing was not there, or not theirs to delete
   */
  remove(ctx: RequestContext, bucketId: string, names: string[], versions: { name: string; version: string }[] = [], locked = false): Promise<{ names: ObjectRow[]; versions: ObjectRow[] }> {
    const run = async () => {
      const done = await this.removeRows(ctx, bucketId, [...new Set(names)], versions)
      await this.driver.deleteMany(done.freed.map(objectPath))
      return done
    }
    return locked ? run() : this.exclusive(bucketId, [...names, ...versions.map((v) => v.name)], run)
  }

  private async removeRows(ctx: RequestContext, bucketId: string, names: string[], versions: { name: string; version: string }[]) {
    const has = (row: ObjectRow) => !row.is_delete_marker
    if (versions.length === 0 && (await this.versioning(bucketId)) === 'DISABLED') {
      const sql = `delete from storage.objects where bucket_id = $1 and name = any($2::text[]) and archived_at is null and not is_versioned returning *`
      const gone = (await this.db.queryAs<ObjectRow>(ctx, sql, [bucketId, textArray(names)])).rows
      return { names: gone, versions: [], freed: gone }
    }
    return this.inTurns(ctx, async ({ own, caller, probe }) => {
      const bucket = (await own(`select versioning_status from storage.buckets where id = $1 for share`, [bucketId])).rows[0] as { versioning_status: Versioning } | undefined
      const status = bucket?.versioning_status ?? 'DISABLED'
      const freed: ObjectRow[] = []
      let plain: ObjectRow[] = []
      if (names.length > 0 && status === 'DISABLED') {
        plain = (await caller(`delete from storage.objects where bucket_id = $1 and name = any($2::text[]) and archived_at is null returning *`, [bucketId, textArray(names)])).rows as ObjectRow[]
        freed.push(...plain)
      } else if (names.length > 0) {
        const allowed = await probe(async () => {
          // A policy only judges rows: for a name that has none, the marker it would get is there to be judged.
          await own(
            `insert into storage.objects (bucket_id, name, version, is_delete_marker, is_versioned, owner, owner_id)
             select $1, n, gen_random_uuid()::text, true, true, $3::text::uuid, $4::text from unnest($2::text[]) n
              where not exists (select from storage.objects o where o.bucket_id = $1 and o.name = n and o.archived_at is null)`,
            [bucketId, textArray(names), ...ownerColumns(ctx)]
          )
          const sql = `delete from storage.objects where bucket_id = $1 and name = any($2::text[]) and archived_at is null returning name`
          return ((await caller(sql, [bucketId, textArray(names)])).rows as { name: string }[]).map((r) => r.name)
        })
        if (allowed.length > 0) {
          const at = [bucketId, textArray(allowed)]
          const suspended = status === 'SUSPENDED'
          if (suspended) {
            const sql = `select * from storage.objects where bucket_id = $1 and name = any($2::text[]) and not is_versioned for update`
            freed.push(...((await own(sql, at)).rows as ObjectRow[]).filter(has))
          }
          await own(
            `update storage.objects set archived_at = $3::timestamptz
              where bucket_id = $1 and name = any($2::text[]) and archived_at is null ${suspended ? 'and is_versioned' : ''}`,
            [...at, monotonicNow()]
          )
          const marked = await own(
            `insert into storage.objects (bucket_id, name, version, is_delete_marker, is_versioned, metadata, owner, owner_id, created_at, updated_at)
             select $1, n, gen_random_uuid()::text, true, $3::boolean, null, $4::text::uuid, $5::text, $6::timestamptz, $6::timestamptz from unnest($2::text[]) n
             ${suspended ? `on conflict (bucket_id, name collate "C") where not is_versioned ${ObjectRows.REPLACE}, archived_at = null, is_delete_marker = true` : ''}
             returning *`,
            [...at, !suspended, ...ownerColumns(ctx), monotonicNow()]
          )
          plain = marked.rows as ObjectRow[]
        }
      }
      let exact: ObjectRow[] = []
      if (versions.length > 0) {
        const res = await caller(
          `delete from storage.objects where bucket_id = $1 and (name, version) in (select * from unnest($2::text[], $3::text[])) returning *`,
          [bucketId, textArray(versions.map((v) => v.name)), textArray(versions.map((v) => v.version))]
        )
        exact = res.rows as ObjectRow[]
        freed.push(...exact.filter(has))
        // where the current version went, the one before it is current again
        const headless = exact.filter((r) => !r.archived_at).map((r) => r.name)
        if (headless.length > 0) await own(PROMOTE, [bucketId, textArray(headless)])
      }
      return { names: plain, versions: exact, freed }
    })
  }

  /** Delete for good the noncurrent versions, and markers, that any of `when` says. Never a current row. */
  async expire(bucketId: string, when: Expiry[]): Promise<number> {
    if (when.length === 0) return 0
    const due = when.map((_, i) => `(archived_at < $${i * 2 + 2}::timestamptz and newer >= $${i * 2 + 3}::int)`).join(' or ')
    const params = [bucketId, ...when.flatMap((w) => [w.before.toISOString(), w.keep])]
    let count = 0
    for (;;) {
      const { rows } = await this.db.query<{ id: string; name: string }>(
        `select id, name from (
           select id, name, archived_at, rank() over (partition by name collate "C" order by archived_at desc) - 1 as newer
             from storage.objects where bucket_id = $1 and archived_at is not null
         ) old where ${due} order by archived_at limit ${EXPIRE_BATCH}`,
        params
      )
      if (rows.length === 0) return count
      const gone = await this.exclusive(bucketId, rows.map((r) => r.name), async () => {
        // one that has become current again meanwhile stays
        const res = await this.db.query<ObjectRow>(
          `delete from storage.objects where bucket_id = $1 and id = any($2::text[]::uuid[]) and archived_at < $3::timestamptz returning *`,
          [bucketId, textArray(rows.map((r) => r.id)), new Date(Math.max(...when.map((w) => w.before.getTime()))).toISOString()]
        )
        await this.driver.deleteMany(res.rows.filter((r) => !r.is_delete_marker).map(objectPath))
        return res.rows.length
      })
      count += gone
      if (gone === 0 || rows.length < EXPIRE_BATCH) return count
    }
  }

  /** Delete every version of everything in a bucket, whoever may see it. */
  async clear(bucketId: string): Promise<void> {
    const { rows } = await this.db.query<ObjectRow>(`delete from storage.objects where bucket_id = $1 returning bucket_id, name, version, is_versioned, is_delete_marker`, [bucketId])
    await this.driver.deleteMany(rows.filter((r) => !r.is_delete_marker).map(objectPath))
  }
}

const EXPIRE_BATCH = 500

const BEFORE = `select *, archived_at::text as archived_text, updated_at::text as updated_text from storage.objects where bucket_id = $1 and name = $2`

const PROMOTE = `
  update storage.objects set archived_at = null where id in (
    select next.id from unnest($2::text[]) n cross join lateral (
      select id from storage.objects where bucket_id = $1 and name = n
       order by archived_at desc nulls first, created_at desc, version desc limit 1
    ) next
  )`
