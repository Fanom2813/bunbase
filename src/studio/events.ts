/**
 * What the server did recently, kept in memory for Studio's log pages. One small
 * record per request; Supabase's log tables are worked out from these only when a
 * log page asks (logs.ts), so recording costs a request next to nothing.
 */

export interface RequestEvent {
  seq: number
  at: number
  ms: number
  method: string
  path: string
  search: string
  status: number
  headers: Record<string, string>
  resHeaders: Record<string, string>
}

export interface PostgresEvent {
  seq: number
  at: number
  severity: string
  message: string
  code?: string
  detail?: string
  hint?: string
  query?: string
}

export interface FunctionEvent {
  seq: number
  at: number
  name: string
  level: string
  message: string
}

/** Never kept: Studio shows a request's headers, and these are credentials. */
const REQUEST_HEADERS = ['host', 'user-agent', 'x-client-info', 'x-real-ip', 'x-forwarded-for', 'cf-connecting-ip', 'referer', 'content-type', 'content-length', 'prefer', 'range']
const RESPONSE_HEADERS = ['content-type', 'content-length', 'content-range', 'x-sb-error-code', 'cache-control']
const SECRET_PARAM = /([?&](?:apikey|token|access_token|refresh_token|code|token_hash|secret)=)[^&]*/gi
const MAX_TEXT = 10_000

const pick = (headers: Headers, names: string[]): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const name of names) {
    const value = headers.get(name)
    if (value !== null) out[name.replaceAll('-', '_')] = value
  }
  return out
}

/** The newest `cap` items. */
class Ring<T extends { seq: number }> {
  private items: T[] = []
  constructor(private cap: number) {}

  push(item: T): void {
    this.items.push(item)
    // dropping a tenth at a time keeps this cheap
    if (this.items.length > this.cap * 1.1) this.items = this.items.slice(-this.cap)
  }

  all(): readonly T[] {
    return this.items
  }
}

/** Requests kept for Studio's log pages: about 1.8 KB each, so 1,000 are about 2 MB. */
const KEPT_REQUESTS = 1000

export class EventLog {
  /** Requests are noted from the first time a log page asks, so a server nobody looks at keeps none. */
  watched = false
  readonly requests = new Ring<RequestEvent>(KEPT_REQUESTS)
  readonly postgres = new Ring<PostgresEvent>(2000)
  readonly functions = new Ring<FunctionEvent>(2000)
  private seq = 0

  request(req: Request, url: URL, res: Response, ms: number): void {
    this.requests.push({
      seq: ++this.seq,
      at: Date.now(),
      ms,
      method: req.method,
      path: url.pathname,
      search: url.search && url.search.slice(0, MAX_TEXT).replace(SECRET_PARAM, '$1***'),
      status: res.status,
      headers: pick(req.headers, REQUEST_HEADERS),
      resHeaders: pick(res.headers, RESPONSE_HEADERS),
    })
  }

  database(event: Omit<PostgresEvent, 'seq' | 'at'>): PostgresEvent {
    const item = { ...event, message: event.message.slice(0, MAX_TEXT), query: event.query?.slice(0, MAX_TEXT), seq: ++this.seq, at: Date.now() }
    this.postgres.push(item)
    return item
  }

  function(name: string, level: string, message: string): void {
    this.functions.push({ seq: ++this.seq, at: Date.now(), name, level, message: message.slice(0, MAX_TEXT) })
  }
}

const SEVERITIES = /^(DEBUG\d?|LOG|INFO|NOTICE|WARNING|ERROR|FATAL|PANIC|DETAIL|HINT|STATEMENT|CONTEXT|QUERY):\s+(.*)$/

/** From wiping a connection before it is reused (pg-pool.ts), after nearly every script. */
const OWN_NOISE = /^there is no transaction in progress$/

/** Reads the PostgreSQL server's own log (its stderr) into `events`. */
export function postgresLogReader(events: EventLog): (chunk: string) => void {
  let rest = ''
  const last = new Map<string, PostgresEvent>()
  /** where a continuation line belongs */
  let open: { event: PostgresEvent; field: 'message' | 'detail' | 'hint' | 'query' } | null = null
  return (chunk) => {
    const lines = (rest + chunk).split('\n')
    rest = lines.pop()!.slice(-MAX_TEXT)
    for (const line of lines) {
      const [, pid, body] = line.match(/^\d{4}-\d\d-\d\d [\d:.]+ \S+ \[(\d+)\] (.*)$/) ?? []
      if (!pid) {
        if (open && line.startsWith('\t')) {
          open.event[open.field] = `${open.event[open.field] ?? ''}\n${line.slice(1)}`.slice(0, MAX_TEXT)
        }
        continue
      }
      const [, kind, text] = body.replace(/^.*?(?=[A-Z]+\d?:\s)/, '').match(SEVERITIES) ?? []
      open = null
      if (!kind) continue
      const field = ({ DETAIL: 'detail', HINT: 'hint', STATEMENT: 'query' } as const)[kind as 'DETAIL']
      if (OWN_NOISE.test(text)) continue
      const event = last.get(pid)
      if (field) {
        if (!event) continue
        event[field] = text
        open = { event, field }
      } else if (kind !== 'CONTEXT' && kind !== 'QUERY') {
        const added = events.database({ severity: kind, message: text })
        if (last.size > 200) last.clear()
        last.set(pid, added)
        open = { event: added, field: 'message' }
      }
    }
  }
}
