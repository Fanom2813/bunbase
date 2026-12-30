/**
 * A repeating background timer that does not keep the process alive. stop() also
 * waits for the run it last started, so a database close cannot race a queued query.
 */
export class IntervalLoop {
  private timer: ReturnType<typeof setInterval> | null = null
  private inFlight: Promise<unknown> | null = null

  get running(): boolean {
    return this.timer !== null
  }

  /** Call `run` every `ms`; `immediately` also starts one run now. */
  start(ms: number, run: () => Promise<unknown> | void, immediately = false): void {
    if (this.timer) return
    this.arm(ms, run)
    if (immediately) this.launch(run)
  }

  /** Change the interval and task of a running loop. */
  every(ms: number, run: () => Promise<unknown> | void): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.arm(ms, run)
  }

  private arm(ms: number, run: () => Promise<unknown> | void): void {
    this.timer = setInterval(() => this.launch(run), ms)
    this.timer.unref()
  }

  private launch(run: () => Promise<unknown> | void): void {
    const result = run()
    if (result) this.inFlight = result
  }

  /** Stop the timer and wait for the last run it started, if any. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.inFlight?.catch(() => {})
    this.inFlight = null
  }
}
