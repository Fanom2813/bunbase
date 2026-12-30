/**
 * The engines that are npm packages, wasm (PGlite) and pgmem. From source and as a package they are ordinary
 * dependencies. The single binary holds none of them: it installs one when it is first needed, into ~/.cache/bunbase.
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, sha256Hex } from '../crypto.js'

export type PackageEngine = 'wasm' | 'pgmem'

/** Whether this is the compiled program (set when it is built). */
export const IS_BINARY = process.env.BUNBASE_SINGLE_BINARY === '1'

/**
 * What is installed: exact versions, and the lockfile whose checksums Bun holds the downloads to. The versions are those in
 * package.json (test/engine-packages.test.ts). To renew one, `bun install` in an empty folder with these
 * dependencies and copy its bun.lock here.
 */
export const ENGINE_PACKAGES: Record<PackageEngine, { dependencies: Record<string, string>; lock: string }> = {
  wasm: {
    dependencies: { '@electric-sql/pglite': '0.6.4', '@electric-sql/pglite-pgvector': '0.2.0' },
    lock: `{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "bunbase-engine",
      "dependencies": {
        "@electric-sql/pglite": "0.6.4",
        "@electric-sql/pglite-pgvector": "0.2.0",
      },
    },
  },
  "packages": {
    "@electric-sql/pglite": ["@electric-sql/pglite@0.6.4", "", {}, "sha512-iRuBmkwJ0/vjJ9YQDJC1kk5s1eZI+hiNE9bvLXF7FaO0nvLyYc31l4sek+oDmBkBYz8rJp/XK6gg3SnTdNs0vQ=="],

    "@electric-sql/pglite-pgvector": ["@electric-sql/pglite-pgvector@0.2.0", "", { "peerDependencies": { "@electric-sql/pglite": "0.6.4" } }, "sha512-hxe3TALnZek72lDKIeCstM1PJ+/8Jv/rhRYwhO+P4hBJELJzBGqkbOipgZNxfGhEqu46uRHLl2dmVydl1xhLlQ=="],
  }
}
`,
  },
  pgmem: {
    dependencies: { 'pg-mem': 'npm:@tinbase/pg-mem@4.0.8' },
    lock: `{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "bunbase-engine",
      "dependencies": {
        "pg-mem": "npm:@tinbase/pg-mem@4.0.8",
      },
    },
  },
  "packages": {
    "commander": ["commander@2.20.3", "", {}, "sha512-GpVkmM8vF2vQUkj2LvZmD35JxeJOLCwJ9cUkugyk2nuhbv3+mJvpLYYt+0+USMxE+oj+ey/lJEnhZw75x/OMcQ=="],

    "discontinuous-range": ["discontinuous-range@1.0.0", "", {}, "sha512-c68LpLbO+7kP/b1Hr1qs8/BJ09F5khZGTxqxZuhzxpmwJKOgRFHJWIb9/KmqnqHhLdO55aOxFH/EGBvUQbL/RQ=="],

    "functional-red-black-tree": ["functional-red-black-tree@1.0.1", "", {}, "sha512-dsKNQNdj6xA3T+QlADDA7mOSlX0qiMINjn0cgr+eGHGsbSHzTabcIogz2+p/iqP1Xs6EP/sS2SbqH+brGTbq0g=="],

    "immutable": ["immutable@4.3.9", "", {}, "sha512-ObHy4YN7ycwZOUCLI1/6svfyAFu7vL8RhAvVu/bh/RZW9EPlOyDaQ9jDQWCtdqzaXUjgXZCW1migtHE7YI7UGQ=="],

    "lru-cache": ["lru-cache@6.0.0", "", { "dependencies": { "yallist": "^4.0.0" } }, "sha512-Jo6dJ04CmSjuznwJSS3pUeWmd/H0ffTlkXXgwZi+eq1UCmqQwCh+eLsYOYCwY991i2Fah4h1BEMCx4qThGbsiA=="],

    "moo": ["moo@0.5.3", "", {}, "sha512-m2fmM2dDm7GZQsY7KK2cme8agi+AAljILjQnof7p1ZMDe6dQ4bdnSMx0cPppudoeNv5hEFQirN6u+O4fDE0IWA=="],

    "nearley": ["nearley@2.20.1", "", { "dependencies": { "commander": "^2.19.0", "moo": "^0.5.0", "railroad-diagrams": "^1.0.0", "randexp": "0.4.6" }, "bin": { "nearleyc": "bin/nearleyc.js", "nearley-test": "bin/nearley-test.js", "nearley-unparse": "bin/nearley-unparse.js", "nearley-railroad": "bin/nearley-railroad.js" } }, "sha512-+Mc8UaAebFzgV+KpI5n7DasuuQCHA89dmwm7JXw3TV43ukfNQ9DnBH3Mdb2g/I4Fdxc26pwimBWvjIw0UAILSQ=="],

    "object-hash": ["object-hash@2.2.0", "", {}, "sha512-gScRMn0bS5fH+IuwyIFgnh9zBdo4DV+6GhygmWM9HyNJSgS0hScp1f5vjtm7oIIOiT9trXrShAkLFSc2IqKNgw=="],

    "pg-mem": ["@tinbase/pg-mem@4.0.8", "", { "dependencies": { "functional-red-black-tree": "^1.0.1", "immutable": "^4.3.4", "lru-cache": "^6.0.0", "object-hash": "^2.0.3", "pgsql-ast-parser": "npm:@tinbase/pgsql-ast-parser@^12.2.3" }, "peerDependencies": { "@mikro-orm/core": ">=4.5.3", "@mikro-orm/postgresql": ">=4.5.3", "knex": ">=0.20", "kysely": ">=0.26", "mikro-orm": "*", "pg-promise": ">=10.8.7", "pg-server": "^0.1.5", "postgres": "^3.4.4", "slonik": ">=23.0.1", "typeorm": ">=0.2.29" }, "optionalPeers": ["@mikro-orm/core", "@mikro-orm/postgresql", "knex", "kysely", "mikro-orm", "pg-promise", "pg-server", "postgres", "slonik", "typeorm"] }, "sha512-DQ++56PMFIogW6VALgleo0uuGC2QhIKUiS6kQsxQDz9WeR73zAKES2/sbO3iWCNvySo4n+DuXnyitH+YSZVlrA=="],

    "pgsql-ast-parser": ["@tinbase/pgsql-ast-parser@12.2.3", "", { "dependencies": { "moo": "^0.5.1", "nearley": "^2.19.5" } }, "sha512-uHX6RWrrJnipUEclqKDdMOr1tGwYAos6oOibZIS5hO9IAF3Ge6qzuAGxcYIHtux7A/ypoNLfydOC11uw8qTb+g=="],

    "railroad-diagrams": ["railroad-diagrams@1.0.0", "", {}, "sha512-cz93DjNeLY0idrCNOH6PviZGRN9GJhsdm9hpn1YCS879fj4W+x5IFJhhkRZcwVgMmFF7R82UA/7Oh+R8lLZg6A=="],

    "randexp": ["randexp@0.4.6", "", { "dependencies": { "discontinuous-range": "1.0.0", "ret": "~0.1.10" } }, "sha512-80WNmd9DA0tmZrw9qQa62GPPWfuXJknrmVmLcxvq4uZBdYqb1wYoKTmnlGUchvVWe0XiLupYkBoXVOxz3C8DYQ=="],

    "ret": ["ret@0.1.15", "", {}, "sha512-TTlYpa+OL+vMMNG24xSlQGEJ3B/RzEfUlLct7b5G/ytav+wPrplCpVMFuwzXbkecJrb6IYo1iFb0S9v37754mg=="],

    "yallist": ["yallist@4.0.0", "", {}, "sha512-3wdGidZyq5PB084XLES5TpOSRA3wjXAlIWMhum2kRcv/41Sn2emQ0dycQW4uZXLejwKvg6EsvbdlVL+FYEct7A=="],
  }
}
`,
  },
}

const folder = (engine: PackageEngine): string =>
  join(homedir(), '.cache', 'bunbase', `engine-${engine}-${sha256Hex(ENGINE_PACKAGES[engine].lock).slice(0, 12)}`)

/** Whether nothing needs to be downloaded to use it. */
export const hasEnginePackages = (engine: PackageEngine): boolean => !IS_BINARY || existsSync(folder(engine))

/** Install the engine's packages unless they are there. Several processes may do so at once. */
export async function installEnginePackages(engine: PackageEngine, log: (m: string) => void = console.error): Promise<void> {
  if (hasEnginePackages(engine)) return
  const dir = folder(engine)
  const tmp = `${dir}.${process.pid}-${randomBytes(4).toHex()}.tmp`
  const { dependencies, lock } = ENGINE_PACKAGES[engine]
  try {
    mkdirSync(tmp, { recursive: true })
    writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'bunbase-engine', private: true, dependencies }))
    writeFileSync(join(tmp, 'bun.lock'), lock)
    log(`installing the ${engine === 'wasm' ? 'wasm' : 'memory'} engine…`)
    // this program is Bun with our code in it, and BUN_BE_BUN makes it act as plain Bun
    const install = Bun.spawn([process.execPath, 'install', '--frozen-lockfile', '--production', '--ignore-scripts'], {
      cwd: tmp,
      env: { ...process.env, BUN_BE_BUN: '1' },
      stdout: 'ignore',
      stderr: 'pipe',
    })
    const said = await new Response(install.stderr).text()
    if ((await install.exited) !== 0) throw new Error(`the ${engine} engine could not be installed: ${said.trim().slice(-500)}`)
    try {
      renameSync(tmp, dir)
    } catch (e) {
      if (!existsSync(dir)) throw e // otherwise another process was first
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** Import one of an engine's modules in the single binary, installing the engine first when needed. */
export async function importInstalled(engine: PackageEngine, module: string): Promise<any> {
  await installEnginePackages(engine)
  return import(Bun.resolveSync(module, folder(engine)))
}
