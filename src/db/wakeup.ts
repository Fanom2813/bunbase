import type { Database } from './database.js'

/** How often to look anyway once Postgres reports new work, in case the listening connection was lost. */
export const SAFETY_POLL_MS = 30_000

/** How long a test notification may take before the channel counts as deaf. */
const PROBE_MS = 2000

/**
 * Have Postgres call `wake` when there is work, through NOTIFY on `channel`.
 *
 * @param reliable called once a notification has come back, so the caller can stop
 *   polling. It never is where LISTEN does nothing, as behind some connection poolers.
 * @returns stops listening
 */
export function onWakeup(db: Database, channel: string, wake: () => void, reliable: () => void): () => Promise<void> {
  let stopped = false
  let proving = true
  const listening = (async () => {
    const off = await db.engine.listen(channel, () => {
      if (stopped) return
      if (proving) {
        proving = false
        reliable()
      }
      wake()
    })
    if (!stopped) await db.query(`select pg_notify($1, '')`, [channel])
    setTimeout(() => (proving = false), PROBE_MS).unref()
    return off
  })().catch(() => () => {}) // no LISTEN here: the caller keeps polling
  return async () => {
    stopped = true
    await (await listening)() // PGlite does this with a query, which must be over before it closes
  }
}
