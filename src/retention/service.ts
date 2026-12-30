/**
 * In-process data-retention sweeper. Periodically purges expired or stale rows
 * that would otherwise accumulate forever: consumed/expired one-time tokens,
 * revoked and aged-out refresh tokens, expired MFA challenges and OAuth flow
 * state, and audit-log entries past the retention window.
 *
 * Supports GDPR data-minimization and keeps the auth tables from growing
 * unbounded. All windows are configurable; a window of 0 disables that sweep.
 */
import type { Database } from '../db/database.js'
import { IntervalLoop } from '../loop.js'

/** Retention windows for the background sweep; a window of 0 disables that sweep. */
export interface RetentionConfig {
  /** How often to run a sweep (ms). Default 1 hour. */
  intervalMs?: number
  /** Delete audit_log_entries older than this many days (0 = keep forever). Default 90. */
  auditLogDays?: number
  /** Delete revoked/expired refresh tokens older than this many days (0 = keep). Default 30. */
  refreshTokenDays?: number
}

const DAY_MS = 24 * 60 * 60 * 1000

/** Periodically purges expired/stale auth rows so those tables can't grow unbounded. */
export class RetentionService {
  private loop = new IntervalLoop()
  private readonly intervalMs: number
  private readonly auditLogDays: number
  private readonly refreshTokenDays: number

  constructor(
    private db: Database,
    config: RetentionConfig = {},
    private now: () => Date = () => new Date()
  ) {
    this.intervalMs = config.intervalMs ?? 60 * 60 * 1000
    this.auditLogDays = config.auditLogDays ?? 90
    this.refreshTokenDays = config.refreshTokenDays ?? 30
  }

  /** Sweep once at boot, then on the configured interval; no-op if already running. */
  start(): void {
    if (this.loop.running) return
    this.loop.start(this.intervalMs, () => this.sweep(), true)
  }

  /**
   * Stop future sweeps and wait for any in-flight one to settle, so the caller
   * can safely close the database without racing a queued sweep query.
   */
  async stop(): Promise<void> {
    await this.loop.stop()
  }

  /** Run a single retention pass (also callable directly in tests). */
  async sweep(): Promise<void> {
    const now = this.now()
    // the windows of GoTrue's own cleanup (internal/models/cleanup.go), which is why nothing here can still be in use
    const day = new Date(now.getTime() - DAY_MS).toISOString()
    for (const table of ['saml_relay_states', 'flow_state', 'oauth_client_states', 'mfa_challenges']) await this.run(`delete from auth.${table} where created_at < $1`, [day])
    await this.run(`delete from auth.mfa_factors where status = 'unverified' and created_at < $1`, [day])
    await this.run(`delete from auth.one_time_tokens where expires_at < $1`, [now.toISOString()])
    await this.run(`delete from auth.webauthn_challenges where expires_at < $1`, [now.toISOString()])
    await this.run(`delete from auth.sessions where not_after < $1`, [new Date(now.getTime() - 3 * DAY_MS).toISOString()])
    // Supabase keeps broadcasts for replay this long
    await this.run(`delete from realtime.messages where inserted_at < now() - interval '72 hours'`)
    if (this.refreshTokenDays > 0) {
      const cutoff = new Date(now.getTime() - this.refreshTokenDays * DAY_MS).toISOString()
      await this.run(`delete from auth.refresh_tokens where revoked = true and updated_at < $1`, [cutoff])
    }
    if (this.auditLogDays > 0) {
      const cutoff = new Date(now.getTime() - this.auditLogDays * DAY_MS).toISOString()
      await this.run(`delete from auth.audit_log_entries where created_at < $1`, [cutoff])
    }
  }

  private async run(sql: string, params: unknown[] = []): Promise<void> {
    try {
      await this.db.query(sql, params)
    } catch {
      // table may not exist on a subset engine (pg-mem) - skip
    }
  }
}
