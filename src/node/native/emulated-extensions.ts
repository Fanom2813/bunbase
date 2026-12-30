import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Supabase's `pg_cron`, `pg_net`, `supabase_vault` and `pgmq` are plain SQL in Bunbase (the schemas cron, net, vault and pgmq), with
 * no C extension behind them. Postgres lists an extension in `pg_available_extensions` and lets `create extension` take it only
 * if it finds its description files, so these are put where it looks: a control file and an empty script, each a few lines. Then
 * Studio's Extensions page shows them, and `create extension pg_cron` works anywhere, not only in a migration.
 */
const EMULATED: { name: string; version: string; comment: string }[] = [
  { name: 'pg_cron', version: '1.6', comment: 'Job scheduler for PostgreSQL (in Bunbase as SQL: the cron schema)' },
  { name: 'pg_net', version: '0.14.0', comment: 'Async HTTP (in Bunbase as SQL: the net schema)' },
  { name: 'supabase_vault', version: '0.3.1', comment: 'Supabase Vault Extension (in Bunbase as SQL: the vault schema)' },
  { name: 'pgmq', version: '1.5.1', comment: 'A lightweight message queue (in Bunbase as SQL: the pgmq schema)' },
]

/** Put their description files into a downloaded PostgreSQL, unless they are there. A folder we may not write to is left as it is. */
export function addEmulatedExtensions(pgDir: string): void {
  try {
    const dir = join(pgDir, 'share', 'extension')
    if (!existsSync(dir)) return
    for (const { name, version, comment } of EMULATED) {
      const control = join(dir, `${name}.control`)
      if (existsSync(control)) continue
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${name}--${version}.sql`), `-- ${comment}\n`)
      writeFileSync(control, `comment = '${comment}'\ndefault_version = '${version}'\nrelocatable = true\n`)
    }
  } catch {
    // they stay unlisted, and a migration that asks for them is still let through
  }
}
