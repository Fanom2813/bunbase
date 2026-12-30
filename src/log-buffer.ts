/**
 * In-memory ring buffer of recent server log lines, surfaced in the Studio
 * "Logs" pane (and available as backend.logs). Captures request lines and the
 * internal log() output (migrations, mail, webhooks, cron). Dev convenience -
 * bounded, never persisted.
 */
import type { EventLog } from './studio/events.js'

/** Severity derived from response status (or passed explicitly by internal log calls). */
export type LogLevel = 'info' | 'warn' | 'error'

/** One buffered log line. */
export interface LogEntry {
  /** ISO timestamp when pushed. */
  ts: string
  level: LogLevel
  msg: string
}

/** Bounded FIFO of the most recent {@link LogEntry} lines; oldest are dropped past `cap`. */
export class LogBuffer {
  /** set while Studio runs: also keep structured events, for its log pages */
  events?: EventLog
  private entries: { at: number; level: LogLevel; msg: string }[] = []
  constructor(private cap = 500) {}

  /** Append a line, evicting the oldest once over capacity. */
  push(msg: string, level: LogLevel = 'info'): void {
    this.entries.push({ at: Date.now(), level, msg })
    if (this.entries.length > this.cap) this.entries.splice(0, this.entries.length - this.cap)
  }

  /** Most recent first. */
  list(limit = 200): LogEntry[] {
    return this.entries
      .slice(-limit)
      .reverse()
      .map(({ at, level, msg }) => ({ ts: new Date(at).toISOString(), level, msg }))
  }

  /** Drop all buffered lines. */
  clear(): void {
    this.entries = []
  }
}
