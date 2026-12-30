/**
 * A CDN in front of the server (Cloudflare, or anything behind a small purge endpoint), as Supabase's Smart CDN: it keeps
 * public and signed files, and drops its copy when a file changes. Nothing is cached here.
 *
 * Triggers on storage.objects and storage.buckets note what changed, in the transaction that changed it, so a change made
 * with SQL counts too and a clearing that is still owed is not lost in a restart.
 */
import { sha256Hex } from '../crypto.js'
import type { Database } from '../db/database.js'
import { decodeJwt } from '../jwt.js'

export interface CdnConfig {
  /** clear Cloudflare's cache by tag, and tell it how long to keep each file */
  cloudflare?: { zoneId: string; apiToken: string; /** for tests */ apiUrl?: string }
  /** Supabase's CDN_PURGE_ENDPOINT_URL: `<url>/purge` is sent what to clear, with `key` as bearer token */
  endpoint?: { url: string; key?: string }
  /** for tests: see AGAIN_MS */
  againMs?: number
}

/** What to clear, as Supabase's purge endpoint is told. */
export interface Purge {
  type: 'object' | 'object-version' | 'object-transforms' | 'bucket' | 'bucket-transforms' | 'tenant' | 'tenant-transforms'
  bucket?: string
  objectName?: string
  versionId?: string
}

/** How long Cloudflare may keep a file whose own cache-control allows keeping it. Changes clear it sooner. */
const EDGE_SECONDS = 24 * 60 * 60
/** Changes this close together are cleared together: Cloudflare's free plan takes 5 requests a minute. */
const GATHER_MS = 1000
/** Each change is cleared once more after this: an answer that was on its way during the first time may have been kept since. */
const AGAIN_MS = 15_000
const TIMEOUT_MS = 10_000
const MAX_RETRY_MS = 5 * 60_000
/** More changed files than this and their whole buckets are cleared. */
const MAX_OBJECTS = 1000
const TAGS_PER_REQUEST = 100

const SETUP = `
create table if not exists bunbase.cdn_purges (id bigint generated always as identity primary key, bucket text, name text,
  due timestamptz not null default now(), again boolean not null default false);
create or replace function bunbase.cdn_note() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'TRUNCATE' then
    insert into bunbase.cdn_purges (bucket) values (null);
  elsif tg_table_name = 'buckets' then
    insert into bunbase.cdn_purges (bucket) values (old.id);
  elsif (select count(*) from (select from was limit ${MAX_OBJECTS + 1}) w) > ${MAX_OBJECTS} then
    insert into bunbase.cdn_purges (bucket) select distinct bucket_id from was;
  elsif tg_op = 'DELETE' then
    insert into bunbase.cdn_purges (bucket, name) select distinct bucket_id, name from was;
  else
    insert into bunbase.cdn_purges (bucket, name)
      select distinct w.bucket_id, w.name from was w left join became b on b.id = w.id
      where (w.bucket_id, w.name, w.version, w.metadata, w.archived_at, w.is_delete_marker)
        is distinct from (b.bucket_id, b.name, b.version, b.metadata, b.archived_at, b.is_delete_marker);
  end if;
  if found then perform pg_notify('bunbase_cdn', ''); end if;
  return null;
end $$;
revoke all on function bunbase.cdn_note() from public;
create or replace trigger bunbase_cdn_delete after delete on storage.objects referencing old table as was for each statement execute function bunbase.cdn_note();
create or replace trigger bunbase_cdn_update after update on storage.objects referencing old table as was new table as became for each statement execute function bunbase.cdn_note();
create or replace trigger bunbase_cdn_truncate after truncate on storage.objects for each statement execute function bunbase.cdn_note();
create or replace trigger bunbase_cdn_bucket after update of public on storage.buckets for each row when (old.public and not new.public) execute function bunbase.cdn_note();
`
const REMOVE = `
do $$ begin
  if to_regclass('bunbase.cdn_purges') is not null then
    drop function if exists bunbase.cdn_note() cascade;
    drop table bunbase.cdn_purges;
  end if;
end $$`

const tag = (kind: string, ...of: string[]): string => `bunbase-${kind}${of.length ? `-${sha256Hex(of.join('/')).slice(0, 24)}` : ''}`

/** The Cloudflare tag that covers a purge. */
function tagOf({ type, bucket = '', objectName = '', versionId = '' }: Purge): string {
  if (type === 'tenant') return tag('all')
  if (type === 'tenant-transforms') return tag('images')
  if (type === 'bucket') return tag('bucket', bucket)
  if (type === 'bucket-transforms') return tag('bucket-images', bucket)
  if (type === 'object') return tag('object', bucket, objectName)
  if (type === 'object-transforms') return tag('object-images', bucket, objectName)
  return tag('version', bucket, objectName, versionId)
}

class PurgeFailed extends Error {
  constructor(message: string, readonly retryMs = 0) {
    super(message)
  }
}

export class Cdn {
  private stopped = new AbortController()
  private working: Promise<void> | undefined
  private again = false
  private later: Timer | undefined
  private unlisten: (() => void) | undefined

  constructor(
    private config: CdnConfig,
    private db: Database,
    /** resolves when no file is halfway through being replaced */
    private settled: () => Promise<unknown>,
    private log: (message: string) => void
  ) {}

  /** What an earlier start with a CDN left in the database, once there is none. */
  static async remove(db: Database): Promise<void> {
    if (!db.engine.minimalBootstrap) await db.engine.exec(REMOVE)
  }

  async start(): Promise<void> {
    if (this.db.engine.minimalBootstrap) return this.log('[cdn] the pg-mem engine cannot clear the CDN when files change')
    await this.db.engine.exec(SETUP)
    this.unlisten = await this.db.engine.listen('bunbase_cdn', () => this.wake())
    this.wake() // what was still owed when the server last stopped
  }

  async stop(): Promise<void> {
    this.stopped.abort()
    clearTimeout(this.later)
    this.unlisten?.()
    await this.working
  }

  /** Clear something now. @throws when the CDN did not take it */
  async purge(purges: Purge[]): Promise<void> {
    const { cloudflare, endpoint } = this.config
    if (cloudflare) {
      const tags = [...new Set(purges.map(tagOf))]
      const url = `${cloudflare.apiUrl ?? 'https://api.cloudflare.com/client/v4'}/zones/${encodeURIComponent(cloudflare.zoneId)}/purge_cache`
      for (let i = 0; i < tags.length; i += TAGS_PER_REQUEST) await this.post(url, cloudflare.apiToken, { tags: tags.slice(i, i + TAGS_PER_REQUEST) })
    }
    if (endpoint) {
      const url = new URL(endpoint.url)
      url.pathname = `${url.pathname.replace(/\/$/, '')}/purge`
      url.search = url.hash = ''
      for (const { type, bucket, objectName, versionId } of purges) {
        await this.post(url.href, endpoint.key, { type, tenant: { ref: 'bunbase' }, bucketId: bucket, objectName, versionId })
      }
    }
  }

  private async post(url: string, key: string | undefined, body: unknown): Promise<void> {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(body),
      redirect: 'error', // never hand the key to another address
      signal: AbortSignal.any([this.stopped.signal, AbortSignal.timeout(TIMEOUT_MS)]),
    })
    const said = await res.text()
    if (res.ok) return
    throw new PurgeFailed(`HTTP ${res.status} ${said.slice(0, 200)}`.trim(), (Number(res.headers.get('retry-after')) || 0) * 1000)
  }

  private wake(): void {
    this.again = true
    this.working ??= this.work().finally(() => (this.working = undefined))
  }

  private async work(): Promise<void> {
    const pause = (ms: number) =>
      new Promise<void>((done) => {
        const timer = setTimeout(done, ms)
        this.stopped.signal.addEventListener('abort', () => (clearTimeout(timer), done()), { once: true })
      })
    let failures = 0
    while (this.again && !this.stopped.signal.aborted) {
      await pause(GATHER_MS)
      if (this.stopped.signal.aborted) return
      this.again = false
      try {
        await this.clearOwed()
        if (failures > 0) this.log('[cdn] cleared what was waiting')
        failures = 0
      } catch (e) {
        if (this.stopped.signal.aborted) return
        this.again = true
        if (failures++ === 0) this.log(`[cdn] could not clear changed files, will keep trying: ${(e as Error).message}`)
        await pause(Math.max(Math.min(5000 * 2 ** (failures - 1), MAX_RETRY_MS), (e as PurgeFailed).retryMs ?? 0))
      }
    }
  }

  private async clearOwed(): Promise<void> {
    const { rows } = await this.db.query<{ id: string; bucket: string | null; name: string | null }>('select id::text, bucket, name from bunbase.cdn_purges where due <= now() order by id')
    if (rows.length === 0) return this.wakeLater()
    // a row changes before its file does: a copy fetched in between would be the old one, so clear after both
    await this.settled()
    let purges = new Map<string, Purge>()
    const add = (p: Purge) => purges.set(tagOf(p), p)
    for (const { bucket, name } of rows) {
      add(bucket === null ? { type: 'tenant' } : name === null ? { type: 'bucket', bucket } : { type: 'object', bucket, objectName: name })
    }
    if (purges.size > MAX_OBJECTS) {
      const all = [...purges.values()]
      purges = new Map()
      for (const { bucket } of all) add(bucket === undefined ? { type: 'tenant' } : { type: 'bucket', bucket })
    }
    await this.purge([...purges.values()])
    const ids = `{${rows.map((r) => r.id).join(',')}}`
    await this.db.query('delete from bunbase.cdn_purges where again and id = any($1::bigint[])', [ids])
    await this.db.query(`update bunbase.cdn_purges set again = true, due = now() + $2 * interval '1 millisecond' where id = any($1::bigint[])`, [ids, this.config.againMs ?? AGAIN_MS])
    await this.wakeLater()
  }

  /** Come back when the next second clearing is due. */
  private async wakeLater(): Promise<void> {
    const { rows } = await this.db.query<{ ms: number | null }>('select (extract(epoch from min(due) - now()) * 1000)::float8 as ms from bunbase.cdn_purges')
    if (rows[0].ms === null || this.stopped.signal.aborted) return
    clearTimeout(this.later)
    this.later = setTimeout(() => this.wake(), Math.max(rows[0].ms, 0))
  }

  /** Cloudflare may not keep this. */
  never(res: Response): Response {
    if (this.config.cloudflare) res.headers.set('cloudflare-cdn-cache-control', 'no-store')
    return res
  }

  /** Say on a Storage response what Cloudflare may do with it: keep public and signed files, and nothing else. */
  label(req: Request, url: URL, parts: string[], res: Response): void {
    if (!this.config.cloudflare) return
    const image = parts[0] === 'render' && parts[1] === 'image'
    const [kind, bucket, ...name] = parts.slice(image ? 2 : 1)
    const file = (image || parts[0] === 'object') && (kind === 'public' || kind === 'sign') && name.length > 0
    let seconds = 0
    if (file && (req.method === 'GET' || req.method === 'HEAD') && (res.status === 200 || res.status === 206)) {
      const own = res.headers.get('cache-control') ?? ''
      const age = /\b(?:no-store|no-cache|private)\b/i.test(own) ? 0 : Number(/\bmax-age\s*=\s*"?(\d+)/i.exec(own)?.[1] ?? 0)
      if (age > 0) seconds = Math.max(EDGE_SECONDS, age)
      // a signed URL stops working when it expires, also on the CDN
      if (kind === 'sign') seconds = Math.min(seconds, Math.floor(Number(decodeJwt(url.searchParams.get('token') ?? '')?.exp ?? 0) - Date.now() / 1000))
    }
    if (seconds <= 0) return void this.never(res)
    res.headers.set('cloudflare-cdn-cache-control', `public, max-age=${seconds}`)
    const of = { bucket, objectName: name.join('/') }
    const purges: Purge[] = [{ type: 'tenant' }, { type: 'bucket', bucket }, { type: 'object', ...of }]
    if (image) purges.push({ type: 'tenant-transforms' }, { type: 'bucket-transforms', bucket }, { type: 'object-transforms', ...of })
    const versionId = url.searchParams.get('versionId')
    if (versionId) purges.push({ type: 'object-version', ...of, versionId })
    res.headers.set('cache-tag', purges.map(tagOf).join(','))
  }
}
