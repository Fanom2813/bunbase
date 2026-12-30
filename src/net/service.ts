/**
 * In-process HTTP sender for the pg_net emulation - the execution half of the
 * net.* surface (the net.http_get/post/delete SQL functions live in
 * db/emulated.ts). It drains net.http_request_queue, performs each request with
 * fetch, and records the reply in net._http_response, mirroring pg_net's
 * background worker. No C extension, works on the wasm and native engines.
 */
import type { Database } from '../db/database.js'
import { privateHost } from './address.js'
import { IntervalLoop } from '../loop.js'
import { onWakeup, SAFETY_POLL_MS } from '../db/wakeup.js'

/** Requests out at once, so that a slow receiver doesn't hold up the others. */
const MAX_IN_FLIGHT = 20

/** Cap on the response body we buffer into net._http_response (bytes). */
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024

/** Max redirect hops guardedFetch will follow, re-validating each target. */
const MAX_REDIRECTS = 5

/**
 * Reject requests to non-public destinations. A synchronous literal-host guard
 * (loopback / private / link-local / cloud-metadata) that also rejects
 * alternate numeric IP encodings which would slip past the literal checks but
 * still connect to a real address. No DNS lookup - a public hostname that
 * *resolves* to private space (DNS rebinding) is a residual this doesn't cover;
 * doing so would add a per-request lookup that can hang for 30s on an
 * unresolvable host. Returns an error string, or null when the URL is allowed.
 */
export function blockedNetTarget(rawUrl: string, allowPrivate = false): string | null {
  let u: URL
  try {
    u = new URL(rawUrl)
  } catch {
    return 'invalid url'
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return `unsupported scheme: ${u.protocol}`
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  // The cloud metadata addresses (where a host hands out its credentials) are closed for everyone: the IPv4 one, link-local,
  // AWS over IPv6, Alibaba, and those in their mapped and NAT64 spellings.
  if (/^169\.254\.\d+\.\d+$/.test(host) || host === '100.100.100.200' || /^fe[89ab][0-9a-f]:/.test(host) || /^fd00:ec2:/.test(host) || /^(?:::ffff:|64:ff9b::)(?:a9fe:[0-9a-f]+|6464:64c8)$/.test(host)) return `blocked host: ${host} (link-local or cloud metadata)`
  // Webhooks and redirects may not reach this machine or a private network. `net.http_*` is asked for by the service role
  // only, and may, as pg_net does on Supabase (a cron job calling a function of this same project is the common case).
  if (!allowPrivate) {
    if (host === 'localhost' || host.endsWith('.localhost')) return 'blocked host: localhost'
    // addresses only: a name such as host.docker.internal is one a project may well call
    if ((host === '' || host.includes(':') || /^[\d.]+$/.test(host)) && privateHost(host)) return `blocked host: ${host}`
  }
  // Reject alternate numeric encodings of an IP that pass the literal checks but
  // still reach a real address - http://2130706433 and http://0x7f000001 both
  // connect to 127.0.0.1. A genuine DNS name contains a letter and is not
  // 0x-prefixed; dotted-IPv4 and IPv6 literals were already checked above.
  if (!host.includes(':') && !/^\d{1,3}(\.\d{1,3}){3}$/.test(host) && (host.startsWith('0x') || !/[a-z]/i.test(host))) {
    return `blocked host: ${host} (non-DNS address encoding)`
  }
  return null
}

/**
 * fetch with an SSRF guard that re-validates every redirect hop. Default fetch
 * follows redirects without re-checking, so a public URL could 3xx into private
 * space; this follows manually (capped at {@link MAX_REDIRECTS}) and runs
 * {@link blockedNetTarget} on each target. Throws with the block reason on a
 * rejected hop.
 */
export async function guardedFetch(fetchImpl: typeof fetch, url: string, init: RequestInit = {}, allowPrivate = false): Promise<Response> {
  let current = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // only the address that was asked for may be private; wherever it redirects to may not
    const blocked = blockedNetTarget(current, allowPrivate && hop === 0)
    if (blocked) throw new Error(blocked)
    const res = await fetchImpl(current, { ...init, redirect: 'manual' })
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
    if (!location) return res
    current = new URL(location, current).toString()
  }
  throw new Error(`too many redirects (>${MAX_REDIRECTS})`)
}

interface RequestRow {
  id: number
  method: string
  url: string
  headers: Record<string, string> | string | null
  body: string | null
  timeout_milliseconds: number
}

/** Outcome of one drained request, passed to the optional `onDeliver` callback. */
export interface NetDelivery {
  /** net.http_request_queue row id */
  id: number
  method: string
  url: string
  /** response status; undefined when the request failed before a reply */
  status?: number
  /** true if the request aborted on its timeout */
  timedOut: boolean
  /** failure reason (network error, blocked target, etc.); undefined on success */
  error?: string
}

/**
 * Sends what is in net.http_request_queue as soon as it is committed, several at a
 * time, and records the replies in net._http_response - the pg_net background
 * worker, in-process.
 */
export class NetService {
  private loop = new IntervalLoop()
  private unlisten: (() => Promise<void>) | null = null
  /** queue ids being sent */
  private sending = new Map<number, Promise<void>>()
  private looking: Promise<void> | null = null
  private lookAgain = false

  constructor(
    private db: Database,
    private fetchImpl: typeof fetch = fetch,
    /** how often to look at the queue (ms) while Postgres can't tell us about new requests */
    private tickMs = 500,
    private onDeliver?: (d: NetDelivery) => void
  ) {}

  /** Begin sending; no-op if already running. */
  start(): void {
    if (this.loop.running) return
    this.loop.start(this.tickMs, () => this.look())
    this.unlisten = onWakeup(this.db, 'bunbase_net', () => void this.look(), () => this.poll(SAFETY_POLL_MS))
  }

  private poll(ms: number): void {
    this.loop.every(ms, () => this.look())
  }

  /**
   * Stop sending and wait for the requests that are out before the caller
   * closes the database - the single connection busy-loops if closed
   * while a query is still queued.
   */
  async stop(): Promise<void> {
    const stopped = this.loop.stop()
    await this.unlisten?.()
    this.unlisten = null
    this.lookAgain = false
    await stopped
    await this.looking
    await Promise.all(this.sending.values())
  }

  /** Send everything queued now and wait for it (also callable directly in tests). */
  async tick(): Promise<void> {
    await this.look()
    await Promise.all(this.sending.values())
  }

  /** Start on queued requests, up to the limit; a call during another makes that one look once more. */
  private look(): Promise<void> {
    if (this.looking) {
      this.lookAgain = true
      return this.looking
    }
    this.looking = (async () => {
      do {
        this.lookAgain = false
        const free = MAX_IN_FLIGHT - this.sending.size
        if (free <= 0) return // whoever finishes looks again
        const { rows } = await this.db.query<RequestRow>(
          `select id, method, url, headers, body, timeout_milliseconds from net.http_request_queue
           where id <> all($1::bigint[]) order by id limit ${free}`,
          [[...this.sending.keys()]],
          { background: true }
        )
        for (const row of rows) this.sending.set(row.id, this.send(row, rows.length === free))
      } while (this.lookAgain)
    })()
      .catch(() => {}) // net.* not present (e.g. the pg-mem subset engine)
      .finally(() => (this.looking = null))
    return this.looking
  }

  /** @param more the queue may hold more than fitted, so look when this one is done */
  private async send(row: RequestRow, more: boolean): Promise<void> {
    try {
      await this.deliver(row)
    } catch (e) {
      // A malformed row must never poison the queue - dequeue it with the error recorded instead.
      const msg = e instanceof Error ? e.message : String(e)
      await this.record(row.id, null, null, null, null, false, msg)
      this.onDeliver?.({ id: row.id, method: row.method, url: row.url, timedOut: false, error: msg })
    } finally {
      const full = this.sending.size >= MAX_IN_FLIGHT
      this.sending.delete(row.id)
      if ((more || full) && this.loop.running) void this.look()
    }
  }

  private async deliver(row: RequestRow): Promise<void> {
    const headers =
      typeof row.headers === 'string' ? (JSON.parse(row.headers) as Record<string, string>) : row.headers ?? {}
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), row.timeout_milliseconds || 5000)

    let status: number | null = null
    let contentType: string | null = null
    let content: string | null = null
    let respHeaders: Record<string, string> | null = null
    let timedOut = false
    let errorMsg: string | null = null

    try {
      const hasBody = row.method !== 'GET' && row.method !== 'HEAD'
      // guardedFetch enforces the SSRF policy on the initial URL and every
      // redirect hop (a plain fetch would follow a 3xx into private space).
      const res = await guardedFetch(this.fetchImpl, row.url, {
        method: row.method,
        headers,
        body: hasBody ? row.body ?? undefined : undefined,
        signal: controller.signal,
      }, true)
      status = res.status
      contentType = res.headers.get('content-type')
      respHeaders = Object.fromEntries(res.headers.entries())
      content = await readCapped(res, MAX_RESPONSE_BYTES)
    } catch (e) {
      if (controller.signal.aborted) timedOut = true
      errorMsg = e instanceof Error ? e.message : String(e)
    } finally {
      clearTimeout(timer)
    }

    await this.record(row.id, status, contentType, respHeaders, content, timedOut, errorMsg)
    this.onDeliver?.({
      id: row.id,
      method: row.method,
      url: row.url,
      status: status ?? undefined,
      timedOut,
      error: errorMsg ?? undefined,
    })
  }

  /** Record the response and remove the request from the queue (best-effort). */
  private async record(
    id: number,
    status: number | null,
    contentType: string | null,
    respHeaders: Record<string, string> | null,
    content: string | null,
    timedOut: boolean,
    errorMsg: string | null
  ): Promise<void> {
    try {
      await this.db.query(
        `insert into net._http_response (id, status_code, content_type, headers, content, timed_out, error_msg)
         values ($1, $2, $3, $4::jsonb, $5, $6, $7) on conflict (id) do nothing`,
        [id, status, contentType, respHeaders ? JSON.stringify(respHeaders) : null, content, timedOut, errorMsg]
      )
      await this.db.query(`delete from net.http_request_queue where id = $1`, [id])
    } catch {
      // if recording fails, leave the row so the next tick retries
    }
  }
}

/** Read a response body as text, truncating at `maxBytes` to bound memory. */
async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return await res.text()
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (total < maxBytes) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.length
  }
  await reader.cancel().catch(() => {})
  let merged = new Uint8Array(Math.min(total, maxBytes))
  let offset = 0
  for (const c of chunks) {
    const take = Math.min(c.length, merged.length - offset)
    merged.set(c.subarray(0, take), offset)
    offset += take
    if (offset >= merged.length) break
  }
  return new TextDecoder().decode(merged)
}
