/**
 * Studio's log and report pages, answered from what this process recorded
 * (events.ts). Hosted Supabase keeps these in a separate log service.
 */
import type { BunbaseBackend } from '../index.js'
import { isSqlState } from '../db/errors.js'
import { EventLog, postgresLogReader, type RequestEvent } from './events.js'
import { LogQueryError, translateLogQuery } from './logs-sql.js'
import { runReadOnly } from './sql.js'

interface Row {
  id: string
  timestamp: string
  event_message: string
  identifier: string
  function_id?: string
  metadata: unknown[]
}

const SERVICES: Record<string, string> = {
  auth_logs: '/auth/v1',
  storage_logs: '/storage/v1',
  realtime_logs: '/realtime/v1',
  postgrest_logs: '/rest/v1',
  function_edge_logs: '/functions/v1/',
}
const HEALTH = ['postgres_logs', 'auth_logs', 'function_edge_logs', 'storage_logs', 'realtime_logs', 'postgrest_logs', 'edge_logs', 'supavisor_logs', 'function_logs', 'etl_replication_logs']
const UNIT_MS = { minute: 60_000, hour: 3_600_000, day: 86_400_000 }
const INTERVALS: Record<string, [span: number, bucket: number]> = {
  '15min': [15 * UNIT_MS.minute, UNIT_MS.minute],
  '30min': [30 * UNIT_MS.minute, UNIT_MS.minute],
  '1hr': [UNIT_MS.hour, UNIT_MS.minute],
  '3hr': [3 * UNIT_MS.hour, UNIT_MS.minute * 5],
  '1day': [UNIT_MS.day, UNIT_MS.hour],
  '3day': [3 * UNIT_MS.day, UNIT_MS.hour],
  '7day': [7 * UNIT_MS.day, UNIT_MS.day],
}

const levelOf = (status: number) => (status >= 500 ? 'error' : status >= 400 ? 'warning' : 'info')
const functionName = (e: RequestEvent) => decodeURIComponent(e.path.split('/')[3] ?? '')
const isError = (severity: string) => /^(ERROR|FATAL|PANIC)$/.test(severity)

/** What Supabase Auth calls the thing this request did, for the Auth report. */
function authAction(path: string, search: string): string | undefined {
  if (path === '/signup') return 'user_signedup'
  if (path === '/recover') return 'user_recovery_requested'
  if (path !== '/token') return undefined
  return search.includes('grant_type=refresh_token') ? 'token_refreshed' : 'login'
}

export class StudioLogs {
  readonly events: EventLog
  /** the start of every id, so that ids of two runs differ */
  private prefix = crypto.randomUUID().slice(0, 24)

  constructor(private backend: BunbaseBackend) {
    const recording = backend.logs.events
    this.events = backend.logs.events ??= new EventLog()
    if (recording) return
    const { engine } = backend.db
    if (engine.onLog) engine.onLog(postgresLogReader(this.events))
    else this.recordErrors()
  }

  /** Whether this database can run the log queries (the pg-mem subset cannot). */
  get available(): boolean {
    return !this.backend.db.engine.minimalBootstrap
  }

  /** For a database whose own log is out of reach: note the errors it answers with. */
  private recordErrors(): void {
    const engine = this.backend.db.engine as unknown as Record<string, unknown>
    for (const name of ['query', 'queryRaw', 'queryAfter', 'exec', 'execMany', 'execText', 'transaction']) {
      const run = engine[name] as ((...args: unknown[]) => Promise<unknown> | undefined) | undefined
      if (typeof run !== 'function') continue
      engine[name] = (...args: unknown[]) => {
        const res = run.apply(engine, args)
        res?.catch((e: Record<string, string>) => {
          if (!isSqlState(e?.code)) return
          const query = name === 'queryAfter' ? args[1] : args[0]
          this.events.database({
            severity: e.severity ?? 'ERROR',
            message: e.message,
            code: e.code,
            detail: e.detail,
            hint: e.hint,
            query: typeof query === 'string' ? query : undefined,
          })
        })
        return res
      }
    }
  }

  private rows(table: string, from: number, to: number): Row[] {
    const within = <T extends { at: number }>(items: readonly T[]) => items.filter((e) => e.at >= from && e.at <= to)
    const row = (e: { seq: number; at: number }, event_message: string, metadata: object, function_id?: string): Row => ({
      id: this.prefix + e.seq.toString(16).padStart(12, '0'),
      timestamp: new Date(e.at).toISOString(),
      event_message,
      identifier: 'default',
      function_id,
      metadata: [metadata],
    })
    if (table === 'postgres_logs') {
      return within(this.events.postgres.all()).map((e) =>
        row(e, e.message, {
          parsed: [
            {
              error_severity: e.severity,
              sql_state_code: e.code ?? null,
              detail: e.detail ?? null,
              hint: e.hint ?? null,
              query: e.query ?? null,
              user_name: 'postgres',
              database_name: 'postgres',
            },
          ],
        })
      )
    }
    if (table === 'function_logs') {
      return within(this.events.functions.all()).map((e) =>
        row(e, e.message, { level: e.level, event_type: 'Log', function_id: e.name, deployment_id: e.name, version: '1' }, e.name)
      )
    }
    const service = SERVICES[table]
    if (table !== 'edge_logs' && !service) return []
    return within(this.events.requests.all())
      .filter((e) => !service || e.path.startsWith(service))
      .map((e) => {
        const line = `${e.method} | ${e.status} | ${e.headers.x_real_ip ?? '-'} | ${e.path}${e.search}`
        const ms = Math.round(e.ms * 1000) / 1000
        const request = { method: e.method, path: e.path, pathname: e.path, search: e.search || null, host: e.headers.host, headers: [e.headers] }
        const response = { status_code: e.status, origin_time: ms, headers: [e.resHeaders] }
        if (table === 'edge_logs') return row(e, `${line} | ${e.headers.user_agent ?? '-'}`, { request: [request], response: [response] })
        if (table === 'function_edge_logs') {
          const name = functionName(e)
          return row(e, line, { request: [request], response: [response], function_id: name, deployment_id: name, version: '1', execution_time_ms: ms }, name)
        }
        const path = e.path.slice(service.length) || '/'
        const entry = {
          level: levelOf(e.status),
          method: e.method,
          msg: 'request completed',
          path,
          status: String(e.status),
          duration: ms,
          error: e.resHeaders.x_sb_error_code,
          time: new Date(e.at).toISOString(),
        }
        if (table === 'auth_logs') {
          const action = e.status < 400 && e.method === 'POST' && authAction(path, e.search)
          const event = { ...entry, duration: Math.round(e.ms * 1e6), ...(action ? { auth_event: { action } } : {}) }
          return row(e, JSON.stringify(event), event)
        }
        return row(e, `${e.method} ${path}${e.search} ${e.status} ${ms}ms`, entry)
      })
  }

  /** One of Studio's `analytics/endpoints/<name>`. Failures are part of the answer, as in Supabase. */
  async endpoint(name: string, params: Record<string, any>): Promise<{ result: unknown[]; error: unknown }> {
    this.events.watched = true
    const time = (value: unknown, otherwise: number) => Date.parse(String(value ?? '')) || otherwise
    const from = time(params.iso_timestamp_start, 0)
    const to = time(params.iso_timestamp_end, Infinity)
    const result = (rows: unknown[]) => ({ result: rows, error: null })
    switch (name) {
      case 'logs.all':
        try {
          return result(await this.query(String(params.sql ?? ''), from, to))
        } catch (e) {
          const { code, message } = e as { code?: string; message: string }
          if (!code && !(e instanceof LogQueryError)) throw e
          return { result: [], error: { code: 400, status: 'INVALID_ARGUMENT', message, errors: [] } }
        }
      case 'service-health':
        return result(this.health(from, to, UNIT_MS[params.granularity as 'hour'] ?? UNIT_MS.hour))
      case 'usage.api-counts':
        return result(this.apiCounts(String(params.interval)))
      case 'functions.combined-stats':
        return result(this.functionStats(String(params.function_id), String(params.interval)))
      case 'auth.metrics':
        return result(await this.authMetrics())
      case 'usage.api-requests-count':
        return result([{ count: this.events.requests.all().length }])
    }
    return result([])
  }

  private async query(sql: string, from: number, to: number): Promise<Record<string, unknown>[]> {
    if (!sql.trim()) return []
    const translated = translateLogQuery(sql)
    const tables = JSON.stringify(translated.tables.map((t) => this.rows(t, from, to)))
    const list = await runReadOnly(this.backend.db, 'bunbase.read_logs($1, $2::text::jsonb)', [translated.sql, tables])
    for (const row of list) {
      for (const key in row) {
        const value = row[key]
        if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+\+00:00$/.test(value)) row[key] = Date.parse(value) * 1000
      }
    }
    return list
  }

  private health(from: number, to: number, unit: number) {
    const buckets = new Map<number, Record<string, { ok: number; warning: number; error: number; total: number }>>()
    const add = (at: number, table: string, level: 'ok' | 'warning' | 'error') => {
      if (at < from || at > to) return
      const start = Math.floor(at / unit) * unit
      let bucket = buckets.get(start)
      if (!bucket) {
        bucket = Object.fromEntries(HEALTH.map((t) => [t, { ok: 0, warning: 0, error: 0, total: 0 }]))
        buckets.set(start, bucket)
      }
      bucket[table][level]++
      bucket[table].total++
    }
    for (const e of this.events.requests.all()) {
      const level = e.status >= 500 ? 'error' : e.status >= 400 ? 'warning' : 'ok'
      add(e.at, 'edge_logs', level)
      const service = Object.keys(SERVICES).find((t) => e.path.startsWith(SERVICES[t]))
      if (service) add(e.at, service, level)
    }
    for (const e of this.events.postgres.all()) add(e.at, 'postgres_logs', isError(e.severity) ? 'error' : e.severity === 'WARNING' ? 'warning' : 'ok')
    for (const e of this.events.functions.all()) add(e.at, 'function_logs', e.level === 'error' ? 'error' : e.level === 'warning' ? 'warning' : 'ok')
    return [...buckets].sort(([a], [b]) => a - b).map(([at, bucket]) => ({ timestamp: new Date(at).toISOString(), ...bucket }))
  }

  /** Requests of the last `interval`, in time slots, oldest first. */
  private slots(interval: string, keep: (e: RequestEvent) => boolean): [string, RequestEvent[]][] {
    const [span, unit] = INTERVALS[interval] ?? INTERVALS['1day']
    const slots = new Map<number, RequestEvent[]>()
    for (const e of this.events.requests.all()) {
      if (e.at < Date.now() - span || !keep(e)) continue
      const at = Math.floor(e.at / unit) * unit
      slots.set(at, [...(slots.get(at) ?? []), e])
    }
    return [...slots].map(([at, list]) => [new Date(at).toISOString(), list])
  }

  private apiCounts(interval: string) {
    const count = (list: RequestEvent[], prefix: string) => list.filter((e) => e.path.startsWith(prefix)).length
    return this.slots(interval, () => true).map(([timestamp, list]) => ({
      timestamp,
      total_auth_requests: count(list, '/auth/v1'),
      total_storage_requests: count(list, '/storage/v1'),
      total_rest_requests: count(list, '/rest/v1'),
      total_realtime_requests: count(list, '/realtime/v1'),
    }))
  }

  private functionStats(id: string, interval: string) {
    const [, unit] = INTERVALS[interval] ?? INTERVALS['1day']
    const mine = (e: RequestEvent) => e.path.startsWith('/functions/v1/') && functionName(e) === id
    return this.slots(interval, mine).map(([timestamp, list]) => {
      const start = Date.parse(timestamp)
      const logs = this.events.functions.all().filter((l) => l.name === id && l.at >= start && l.at < start + unit)
      const status = (n: number) => list.filter((e) => Math.floor(e.status / 100) === n).length
      const level = (name: string) => logs.filter((l) => l.level === name).length
      const times = list.map((e) => e.ms)
      return {
        timestamp,
        requests_count: list.length,
        success_count: status(2),
        redirect_count: status(3),
        client_err_count: status(4),
        server_err_count: status(5),
        log_count: logs.length,
        log_info_count: level('info') + level('log'),
        log_warn_count: level('warning'),
        log_error_count: level('error'),
        avg_execution_time: times.reduce((a, b) => a + b, 0) / times.length,
        max_execution_time: Math.max(...times),
        // functions share this process, so their own CPU and memory use are not known
        avg_cpu_time_used: 0,
        max_cpu_time_used: 0,
        avg_memory_used: 0,
      }
    })
  }

  private async authMetrics() {
    const day = UNIT_MS.day
    const now = Date.now()
    const { rows } = await this.backend.db.query<{ current: number; previous: number }>(
      `select count(*) filter (where last_sign_in_at >= now() - interval '1 day')::int as current,
              count(*) filter (where last_sign_in_at < now() - interval '1 day')::int as previous
       from auth.users where last_sign_in_at >= now() - interval '2 days'`
    )
    return (['current', 'previous'] as const).map((period, i) => {
      const requests = this.events.requests.all().filter((e) => e.at > now - day * (i + 1) && e.at <= now - day * i)
      const auth = requests.filter((e) => e.path.startsWith('/auth/v1'))
      const errors = (list: RequestEvent[]) => list.filter((e) => e.status >= 400).length
      const ok = (path: string) => auth.filter((e) => e.path === path && e.method === 'POST' && e.status < 400).length
      return {
        period,
        active_users: rows[0]?.[period] ?? 0,
        api_total_requests: requests.length,
        api_error_requests: errors(requests),
        auth_total_requests: auth.length,
        auth_total_errors: errors(auth),
        password_reset_requests: ok('/auth/v1/recover'),
        sign_up_count: ok('/auth/v1/signup'),
      }
    })
  }
}
