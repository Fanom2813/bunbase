import { afterAll, setDefaultTimeout } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Many tests start a server or a database. A test that needs longer says so itself.
setDefaultTimeout(60_000)

// `bunbase start` in a test serves by itself, not through the manager of whoever runs the tests.
process.env.BUNBASE_FOREGROUND = '1'

// Each test file, and every process it starts, gets its own temp folder that is
// deleted afterwards. A full run would otherwise leave gigabytes of databases.
// The name is short because a Unix socket path may not exceed about 104 characters.
const shared = tmpdir()
const own = mkdtempSync(join(shared, 'tbt-'))
process.env.TMPDIR = own
afterAll(() => {
  process.env.TMPDIR = shared
  rmSync(own, { recursive: true, force: true, maxRetries: 3 })
})
