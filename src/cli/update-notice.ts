/** Tells once, at start, that a newer version is out. */

/** True when `candidate` is a higher version than `current`. */
export function isNewerVersion(candidate: string, current: string): boolean {
  try {
    return Bun.semver.order(candidate, current) > 0
  } catch {
    return false // not a version
  }
}

/**
 * The npm package to check for updates. Null until bunbase is published: the
 * npm name `bunbase` is an unrelated project, and must never be suggested.
 */
const NPM_PACKAGE = null as string | null

/**
 * Print one line when a newer bunbase has been published.
 *
 * Deliberately a notice and not a self-updater: replacing a running binary means
 * an atomic swap, signature checks, and a way to ship an install that cannot
 * repair itself. This is the part that carries most of the value - you find out -
 * with none of that surface.
 *
 * Never allowed to affect the command it is attached to. It is not awaited before
 * the server serves, it times out quickly, and every failure path is silent:
 * offline, a proxy, a slow registry and a garbled response all just mean no
 * notice. Skipped under CI and NODE_ENV=production, where nobody is reading
 * startup chatter, and suppressible with BUNBASE_NO_UPDATE_CHECK=1.
 */
export async function printUpdateNotice(current: string): Promise<void> {
  if (!NPM_PACKAGE) return
  if (process.env.BUNBASE_NO_UPDATE_CHECK || process.env.CI || process.env.NODE_ENV === 'production') return
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 1500)
    timer.unref() // a pending check must not hold the process open
    // No abbreviated-metadata accept header: that content type applies to the
    // full packument and makes /latest answer with an empty body, which then
    // failed to parse and was swallowed by the catch below - the check silently
    // never worked.
    const res = await fetch(`https://registry.npmjs.org/${NPM_PACKAGE}/latest`, { signal: controller.signal })
    clearTimeout(timer)
    if (!res.ok) return
    const body = (await res.json()) as { version?: unknown }
    const latest = typeof body.version === 'string' ? body.version : null
    if (!latest || !isNewerVersion(latest, current)) return
    console.log(
      `\n  A newer bunbase is available: ${current} \u2192 ${latest}\n` +
        `    bun add -g ${NPM_PACKAGE}@latest\n` +
        `    Set BUNBASE_NO_UPDATE_CHECK=1 to silence this.\n`
    )
  } catch {
    // offline, blocked, slow, or unparseable - a version notice is never worth
    // surfacing an error for
  }
}
