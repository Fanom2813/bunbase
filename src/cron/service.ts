/**
 * In-process scheduler that runs the jobs recorded in cron.job - the execution
 * half of our pg_cron emulation (the cron.schedule()/unschedule() SQL functions
 * live in db/emulated.ts). Supports the cron expressions `Bun.cron.parse` takes
 * and pg_cron's "N seconds" form. Cron fields are matched in UTC, to match hosted
 * pg_cron (which runs in UTC). Runs due job commands as superuser and logs each
 * run to cron.job_run_details.
 */
import type { Database } from '../db/database.js'
import { onWakeup, SAFETY_POLL_MS } from '../db/wakeup.js'
import { IntervalLoop } from '../loop.js'

interface JobRow {
  jobid: number
  schedule: string
  command: string
  jobname: string | null
  active: boolean
}

/**
 * Runs the due jobs in cron.job as superuser, reading them again only when they change,
 * logging each run to cron.job_run_details - the execution half of the pg_cron
 * emulation.
 */
export class CronService {
  private loop = new IntervalLoop()
  private lastRun = new Map<number, number>() // jobid → epoch ms of last run
  private lastMinute = new Map<number, number>() // jobid → minute bucket last run
  private unlisten: (() => Promise<void>) | null = null
  /** Postgres says when cron.job changes, so the list can be kept */
  private told = false
  private jobs: { rows: JobRow[]; readAt: number } | null = null
  private changes = 0
  private invalid = new Set<string>() // schedules already warned about
  private running = false
  /** Postgres has proved it tells us about changes, so there is no polling: a timer is set for the next due job */
  private scheduled = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private pumping = false
  private again = false

  constructor(
    private db: Database,
    /** how often to check for due jobs (ms). Small so "N seconds" jobs are timely. */
    private tickMs = 1000,
    private now: () => Date = () => new Date()
  ) {}

  /** Begin checking for due jobs on the tick interval; no-op if already running. */
  start(): void {
    if (this.running) return
    this.running = true
    // Until a notification has come back, look every tick. After that nothing runs while no job is due.
    this.loop.start(this.tickMs, () => this.tick())
    const changed = () => {
      this.changes++
      this.jobs = null
      if (this.scheduled) void this.pump()
    }
    const reliable = () => {
      this.told = true
      this.scheduled = true
      void this.loop.stop()
      void this.pump()
    }
    this.unlisten = onWakeup(this.db, 'bunbase_cron', changed, reliable)
  }

  /** Run what is due, then sleep until the next job is. One at a time; a change meanwhile makes it look again. */
  private async pump(): Promise<void> {
    if (this.pumping) {
      this.again = true
      return
    }
    this.pumping = true
    this.timer && clearTimeout(this.timer)
    this.timer = null
    try {
      do {
        this.again = false
        await this.tick()
      } while (this.again && this.running)
    } finally {
      this.pumping = false
    }
    if (!this.running || !this.scheduled || this.timer) return
    this.timer = setTimeout(() => void this.pump(), this.untilNext())
    this.timer.unref()
  }

  /** Milliseconds until a job may be due; never longer than the safety look at cron.job. */
  private untilNext(): number {
    const now = this.now().getTime()
    let wait = SAFETY_POLL_MS
    for (const job of this.jobs?.rows ?? []) {
      const secs = job.schedule.match(/^(\d+)\s*seconds?$/i)
      const due = secs
        ? (this.lastRun.get(job.jobid) ?? 0) + Math.max(1, parseInt(secs[1], 10)) * 1000
        : (Math.floor(now / 60000) + 1) * 60000
      wait = Math.min(wait, due - now)
    }
    return Math.max(wait, 50)
  }

  private async activeJobs(): Promise<JobRow[]> {
    if (this.jobs && Date.now() - this.jobs.readAt < SAFETY_POLL_MS) return this.jobs.rows
    const { changes } = this
    const { rows } = await this.db.query<JobRow>(
      `select jobid, schedule, command, jobname, active from cron.job where active`,
      undefined,
      { background: true }
    )
    // not kept if they changed while we were reading
    if (this.told && changes === this.changes) this.jobs = { rows, readAt: Date.now() }
    return rows
  }

  /**
   * Stop the scheduler and wait for any in-flight tick to finish before the
   * caller closes the database - the single connection busy-loops if closed
   * while a job query is still queued.
   */
  async stop(): Promise<void> {
    this.running = false
    this.scheduled = false
    this.timer && clearTimeout(this.timer)
    this.timer = null
    const stopped = this.loop.stop()
    await this.unlisten?.()
    this.unlisten = null
    this.told = false
    this.jobs = null
    await stopped
    while (this.pumping) await Bun.sleep(5) // the run that was going when this was called
  }

  /** Run any due jobs once (also callable directly in tests). */
  async tick(): Promise<void> {
    let jobs: JobRow[]
    try {
      jobs = await this.activeJobs()
    } catch {
      return // cron.job not present yet
    }
    const now = this.now()
    for (const job of jobs) {
      if (this.isDue(job, now)) await this.run(job, now)
    }
  }

  private isDue(job: JobRow, now: Date): boolean {
    const secs = job.schedule.match(/^(\d+)\s*seconds?$/i)
    if (secs) {
      // floor at 1s so "0 seconds" (or a malformed 0) can't busy-loop every tick
      const interval = Math.max(1, parseInt(secs[1], 10)) * 1000
      const last = this.lastRun.get(job.jobid) ?? 0
      return now.getTime() - last >= interval
    }
    // minute-granularity: run at most once per matching minute
    const bucket = Math.floor(now.getTime() / 60000)
    if (this.lastMinute.get(job.jobid) === bucket) return false
    try {
      return cronMatches(job.schedule, now)
    } catch {
      if (!this.invalid.has(job.schedule)) {
        this.invalid.add(job.schedule)
        console.warn(`cron: job ${job.jobname ?? job.jobid} never runs, its schedule is not valid: ${job.schedule}`)
      }
      return false
    }
  }

  private async run(job: JobRow, now: Date): Promise<void> {
    this.lastRun.set(job.jobid, now.getTime())
    this.lastMinute.set(job.jobid, Math.floor(now.getTime() / 60000))
    const start = new Date()
    try {
      await this.db.query(job.command, undefined, { reset: true })
      await this.log(job, 'succeeded', null, start)
    } catch (e) {
      await this.log(job, 'failed', e instanceof Error ? e.message : String(e), start)
    }
  }

  private async log(job: JobRow, status: string, message: string | null, start: Date): Promise<void> {
    try {
      await this.db.query(
        `insert into cron.job_run_details (jobid, command, status, return_message, start_time, end_time)
         values ($1, $2, $3, $4, $5, now())`,
        [job.jobid, job.command, status, message, start.toISOString()]
      )
    } catch {
      // logging is best-effort
    }
  }
}

/**
 * Whether a cron expression matches the minute `date` falls in, in UTC like
 * hosted pg_cron. Also takes names (`MON-FRI`) and nicknames (`@hourly`).
 *
 * @throws if the expression is not valid cron
 */
export function cronMatches(expr: string, date: Date): boolean {
  const minute = Math.floor(date.getTime() / 60000) * 60000
  // parse() looks strictly after its start, so start just before the minute
  return Bun.cron.parse(expr, minute - 1, { tz: 'UTC' })?.getTime() === minute
}
