/** What was typed: the command, its flags, and the folders they stand for. */
import { stateDir } from '../node/places.js'
import { join, resolve } from 'node:path'
import { parseArgs as parseNodeArgs } from 'node:util'
import { defaultEngine, engineByName, type EngineName } from '../default-engine.js'
import type { Places } from '../storage/storage-places.js'
import { DEFAULT_JWT_SECRET, type BucketSeed } from '../types.js'
import { readEngineChoice } from './engine.js'
import { readOwnSecret } from './own-secret.js'

// Native (embedded Postgres) is the default where it's supported - macOS/Linux
// on x64/arm64. Elsewhere (Windows) fall back to the WASM (PGlite) engine.
const DEFAULT_ENGINE = defaultEngine({ platform: process.platform, arch: process.arch })

function engineNamed(name: string, from: string): EngineName {
  const engine = engineByName(name)
  if (engine) return engine
  console.error(`${from} must be native, wasm, or memory, got: ${name}`)
  process.exit(1)
}

/** Parsed command + flags for one CLI invocation. */
export interface CliOptions {
  /** subcommand to run (defaults to `start`) */
  command: string
  /** positional args after the command, e.g. `db reset` → ['reset'] */
  positionals: string[]
  /** port to listen on for `start` */
  port: number
  /** nobody chose {@link port} */
  portIsDefault: boolean
  /** host/interface to bind */
  host: string
  /** project directory containing supabase/ */
  dir: string
  /**
   * Data directory as explicitly requested via `--data-dir`, or undefined to
   * use the engine's default. Read through {@link resolveDataDir} rather than
   * directly - the default is engine-dependent.
   */
  dataDir: string | undefined
  /** directory for storage object bytes */
  storageDir: string
  /** where object bytes live: this machine's disk, or an S3-compatible service */
  storage: 'local' | 's3'
  /** secret used to sign/verify JWTs */
  jwtSecret: string
  /** where {@link jwtSecret} comes from: `own` is the project's, made by `start --prod`; its API keys stay the same in production */
  secretFrom: 'given' | 'own' | 'default'
  /** `start --prod`: production mode, on the network, with a secret of the project's own */
  prod: boolean
  /** run the database in memory with no persistence */
  memory: boolean
  /** database engine: native embedded Postgres, wasm (PGlite), or pgmem (in-memory subset) */
  engine: EngineName
  /** nobody chose {@link engine}: no flag, no variable, no earlier choice for this project */
  engineIsDefault: boolean
  /** it was typed: `--engine` */
  engineTyped: boolean
  /** connect to an external Postgres instead of the embedded engine */
  databaseUrl?: string
  /** output migration name for `db diff -f`, if given */
  diffFile?: string
  /** archive path for `db export -o` */
  outFile?: string
  /** `db import --force`: replace an existing (stopped) database */
  force: boolean
  s3: boolean
  /** `functions deploy --url`: the server to send them to */
  url?: string
  /** `functions deploy --prune`: remove functions the project does not have */
  prune: boolean
  /** `start --foreground`: a server of its own in this terminal, without the manager */
  foreground: boolean
  storageDirGiven: boolean
  /** `link|start --project-ref`: a project of the manager on this computer */
  projectRef?: string
  /** `db pull|diff`, `gen types`: ask the linked project, or (`--local`) this folder's own database. Undefined when not said. */
  linked?: boolean
  /** `db push --dry-run` */
  dryRun: boolean
  /** `db push --yes`: do not ask */
  yes: boolean
  json?: boolean
  reveal?: boolean
  recursive?: boolean
  all?: boolean
  dataOnly?: boolean
  roleOnly?: boolean
  schema?: string
  /** `migration repair --status` */
  status?: string
  envFile?: string
  algorithm?: string
  role?: string
  sub?: string
  validFor?: string
}

const VALUE_FLAGS = ['port', 'host', 'dir', 'data-dir', 'storage-dir', 'storage', 'jwt-secret', 'database-url', 'db-pool', 'file', 'out', 'url', 'engine', 'project-ref', 'schema', 'status', 'env-file', 'algorithm', 'role', 'sub', 'valid-for'] as const
const SHORT = { p: 'port', f: 'file', o: 'out', h: 'help', s: 'schema', r: 'recursive' } as const

/** The flags, read with Bun's `util.parseArgs`. A flag that takes a value takes the next word as it, even one that starts with `-` (a secret can). */
function parseFlags(args: string[]) {
  const joined: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    const long = a.startsWith('--') ? a.slice(2) : (SHORT as Record<string, string>)[a.slice(1)]
    if (a.startsWith('-') && !a.includes('=') && (VALUE_FLAGS as readonly string[]).includes(long) && i + 1 < args.length) joined.push(`--${long}=${args[++i]}`)
    else joined.push(a.length === 2 && a[0] === '-' && (SHORT as Record<string, string>)[a[1]] ? `--${(SHORT as Record<string, string>)[a[1]]}` : a)
  }
  return parseNodeArgs({
    args: joined,
    allowPositionals: true,
    options: {
      port: { type: 'string' }, host: { type: 'string' }, dir: { type: 'string' }, 'data-dir': { type: 'string' }, 'storage-dir': { type: 'string' }, 'db-pool': { type: 'string' },
      storage: { type: 'string' }, 'jwt-secret': { type: 'string' }, 'database-url': { type: 'string' }, file: { type: 'string' }, out: { type: 'string' },
      url: { type: 'string' }, engine: { type: 'string' }, 'project-ref': { type: 'string' },
      linked: { type: 'boolean' }, local: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, yes: { type: 'boolean' }, typescript: { type: 'boolean' },
      schema: { type: 'string' }, status: { type: 'string' }, 'env-file': { type: 'string' }, algorithm: { type: 'string' }, role: { type: 'string' }, sub: { type: 'string' }, 'valid-for': { type: 'string' },
      json: { type: 'boolean' }, reveal: { type: 'boolean' }, recursive: { type: 'boolean' }, all: { type: 'boolean' }, 'data-only': { type: 'boolean' }, 'role-only': { type: 'boolean' },
      memory: { type: 'boolean' }, force: { type: 'boolean' }, s3: { type: 'boolean' }, prod: { type: 'boolean' }, prune: { type: 'boolean' }, foreground: { type: 'boolean' }, help: { type: 'boolean' },
    },
  })
}

/**
 * Parse argv (already sliced past `node cli.js`) into {@link CliOptions}. The
 * command defaults to the manager; env vars provide defaults for port, JWT secret,
 * and engine. Exits the process on an unknown flag or `--help`.
 */
export function parseArgs(argv: string[]): CliOptions {
  const args = [...argv]
  // Alone, or with nothing but where to listen, it is the manager. Other options are about one project, as `start` has them.
  const command = args[0] && !args[0].startsWith('-') ? args.shift()! : args.every((a, i) => /^(-p|--port|--host)(=|$)/.test(a) || /^(-p|--port|--host)$/.test(args[i - 1] ?? '')) ? 'manager' : 'start'
  const opts: CliOptions = {
    command,
    positionals: [],
    // deploy platforms inject PORT; BUNBASE_PORT wins if both are set
    port: parseInt(process.env.BUNBASE_PORT ?? process.env.PORT ?? '54321', 10),
    portIsDefault: !(process.env.BUNBASE_PORT ?? process.env.PORT),
    host: '127.0.0.1',
    dir: process.cwd(),
    dataDir: undefined,
    storageDir: '',
    storage: (process.env.BUNBASE_STORAGE as 'local' | 's3') || 'local',
    jwtSecret: DEFAULT_JWT_SECRET,
    secretFrom: 'default',
    prod: false,
    memory: false,
    engine: DEFAULT_ENGINE,
    engineIsDefault: false,
    engineTyped: false,
    databaseUrl: process.env.BUNBASE_DATABASE_URL || process.env.DATABASE_URL || undefined,
    force: false,
    s3: false,
    url: process.env.BUNBASE_DEPLOY_URL || undefined,
    prune: false,
    foreground: false,
    storageDirGiven: false,
    dryRun: false,
    yes: false,
  }
  let parsed: ReturnType<typeof parseFlags>
  try {
    parsed = parseFlags(args)
  } catch (e) {
    const option = /'([^']+)'/.exec((e as Error).message)?.[1] ?? (e as Error).message
    console.error(`unknown option: ${option}`)
    process.exit(1)
  }
  const { values, positionals } = parsed
  if (values.help) {
    printHelp()
    process.exit(0)
  }
  opts.positionals = positionals
  if (values.port !== undefined) {
    opts.port = parseInt(values.port, 10)
    opts.portIsDefault = false
  }
  if (values.prod) {
    opts.prod = true
    opts.host = '0.0.0.0'
    process.env.NODE_ENV = 'production'
  }
  if (values.host !== undefined) opts.host = values.host
  if (values.dir !== undefined) opts.dir = resolve(values.dir)
  if (values['data-dir'] !== undefined) opts.dataDir = resolve(values['data-dir'])
  if (values['storage-dir'] !== undefined) opts.storageDir = resolve(values['storage-dir'])
  if (values.storage !== undefined) opts.storage = values.storage as 'local' | 's3'
  const given = values['jwt-secret'] ?? (process.env.BUNBASE_JWT_SECRET || undefined)
  const own = given === undefined ? readOwnSecret(opts.dir) : undefined
  if (given !== undefined || own !== undefined) {
    opts.jwtSecret = (given ?? own)!
    opts.secretFrom = given === undefined ? 'own' : 'given'
  }
  if (values['database-url'] !== undefined) opts.databaseUrl = values['database-url']
  // the environment variable, if set, wins over the flag
  if (values['db-pool'] !== undefined) process.env.BUNBASE_DB_POOL_SIZE ||= values['db-pool']
  if (values.memory) opts.memory = true
  if (values.file !== undefined) opts.diffFile = values.file
  if (values.out !== undefined) opts.outFile = resolve(values.out)
  if (values.force) opts.force = true
  if (values.s3) opts.s3 = true
  if (values.url !== undefined) opts.url = values.url
  if (values.prune) opts.prune = true
  if (values.foreground) opts.foreground = true
  opts.storageDirGiven = values['storage-dir'] !== undefined
  if (values['project-ref'] !== undefined) opts.projectRef = values['project-ref']
  if (values.linked || values.local) opts.linked = !values.local
  if (values['dry-run']) opts.dryRun = true
  if (values.yes) opts.yes = true
  const { json, reveal, recursive, all, schema, status, algorithm, role, sub } = values
  Object.assign(opts, { json, reveal, recursive, all, schema, status, algorithm, role, sub, dataOnly: values['data-only'], roleOnly: values['role-only'], envFile: values['env-file'], validFor: values['valid-for'] })
  // an empty BUNBASE_ENGINE (`BUNBASE_ENGINE= bunbase start`) means unset
  if (values.engine !== undefined) {
    opts.engine = engineNamed(values.engine, '--engine')
    opts.engineTyped = true
  }
  else if (process.env.BUNBASE_ENGINE) opts.engine = engineNamed(process.env.BUNBASE_ENGINE, 'BUNBASE_ENGINE')
  else {
    const chosen = readEngineChoice(opts.dir)
    if (chosen) opts.engine = chosen
    else opts.engineIsDefault = true
  }
  if (opts.storage !== 'local' && opts.storage !== 's3') {
    console.error(`--storage must be local or s3, got: ${opts.storage}`)
    process.exit(1)
  }
  if (!opts.storageDir) opts.storageDir = join(stateDir(opts.dir), 'storage')
  return opts
}

/**
 * The data directory the selected engine actually uses, or undefined when there
 * is no directory to speak of (`--memory`, `--database-url`, or the in-memory
 * pgmem subset).
 *
 * The engines keep their clusters apart - native embedded Postgres in
 * `.bunbase/pgdata`, PGlite in `.bunbase/db` - so the default is
 * engine-dependent and every command has to agree on it. Resolving it here, in
 * one place, is what keeps `db reset` wiping the directory `start` later
 * reopens: when reset defaulted on its own it wiped and rebuilt `.bunbase/db`
 * while native `start` kept serving `.bunbase/pgdata`, so a reset reported
 * success without touching the live database (#76). An explicit `--data-dir`
 * wins for either engine; it used to be silently ignored by the native one.
 */
export function resolveDataDir(opts: CliOptions): string | undefined {
  if (opts.memory || opts.databaseUrl || opts.engine === 'pgmem') return undefined
  if (opts.dataDir) return opts.dataDir
  return join(stateDir(opts.dir), opts.engine === 'native' ? 'pgdata' : 'db')
}

/** Where each bucket's files go: its own `storage` in config.toml, else `--storage`. */
export function storagePlaces(opts: CliOptions, buckets: BucketSeed[] = []): Places {
  const own = buckets.flatMap((b) => (b.storage ? [[b.id, b.storage] as const] : []))
  return { default: opts.storage, buckets: Object.fromEntries(own) }
}

export function usesS3(places: Places): boolean {
  return places.default === 's3' || Object.values(places.buckets).includes('s3')
}

/** Print usage (commands + options) to stdout. */
export function printHelp(): void {
  console.log(`bunbase - Supabase-compatible backend, no Docker (embedded Postgres / PGlite)

Usage: bunbase [command] [options]

  bunbase    open the manager in the browser: create, pause and delete projects, and give them
             domains. They are kept in ~/.bunbase (BUNBASE_HOME). Takes --port (54320) and --host.

Commands, in the folder of a project (its supabase/; the data is kept in ~/.bunbase too):
  init       make the supabase/ folder of a project (link does so too)
  start      start the project in the background; all projects are at the address of the manager
  migrate    apply pending supabase/migrations/*.sql and exit
  status     list applied migrations
  version    print the version of bunbase
  keys       print anon and service_role keys (--s3: the S3 access key, secret and region instead)
  gen types  print a TypeScript Database type for the schemas the API exposes (--schema a,b, or --all; --linked: the linked project's)
  service    keep Bunbase running: install | status | logs | uninstall (systemd, launchd)
  engine     show the project's database engine
  engine install <native|wasm|memory>
             download an engine and use it for this project
  db reset   wipe the database + storage and re-run migrations and seed
  db diff    print DDL for schema changes not yet in migrations (-f <name> to write a migration;
             --linked: those of the linked project)
  db pull    write the current schema delta as a migration and mark it applied ([name] optional).
             In a linked folder that is the project's, with the migrations it ran; --local: this folder's
  db export  write the database, roles and stored files to an archive (-o <file>, native engine)
  db import  create the database from an archive (<file>; --force replaces a stopped one)
  db pristine
             report whether the database still holds only what migrations and seed
             put there (exit 0 when it does, 3 when it does not)
  functions new <name>
             write a first edge function to supabase/functions/<name>/index.ts
  functions deploy [name ...]
             send edge functions (all, or those named) to the linked project, or to --url <its URL> with
             the same BUNBASE_DEPLOY_TOKEN here and there. --prune removes those the project does not have
  storage sync
             move files to where the settings say, after changing a bucket's storage
  inspect    per-table row counts and on-disk size

To work on a project that runs somewhere else, as with the Supabase CLI:
  link <address>
             link this folder to it. The address and the access token it asks for are in Studio, under
             Connect > CLI (or BUNBASE_ACCESS_TOKEN). A project of this computer: --project-ref <ref>
  unlink     forget it
  migration new <name>
             write an empty migration to supabase/migrations
  migration list
             which migrations are here, and which the project ran
  db push    run the migrations it does not have yet (--dry-run only lists them, --yes does not ask)
  config push
             change the project's settings to those of supabase/config.toml. It shows what differs and
             asks first (--dry-run only shows it, --yes does not ask)
  config pull
             bring the project's settings into supabase/config.toml, comments kept (--dry-run, --yes)
  config diff
             show what config push would change
  config validate
             check supabase/config.toml
  pull       config pull, db pull and functions download, one after the other
  migration up
             the same as migrate: run this folder's migrations on its own database
  migration fetch
             write the migrations the project ran into supabase/migrations
  migration repair --status applied|reverted <version ...>
             correct which migrations the project believes it ran. No SQL is run
  db query "<sql>"
             run SQL on the project (-f <file>; --json)
  db dump    print the project's schema as SQL (--data-only, --role-only, -s <schemas>, -f <file>)
  functions list, functions download [name ...], functions delete <name>
  secrets list, secrets set NAME=value ... (--env-file <file>), secrets unset NAME ... (--all)
             what the project's functions find in process.env
  storage ls|cp|mv|rm
             its files, as ss:///bucket/path (-r for a whole folder)
  seed buckets
             make the buckets of supabase/config.toml there
  projects list, projects api-keys (--reveal)
  inspect db <report>
             db-stats, table-sizes, index-usage, unused-indexes, locks, ... (without a name it lists them)
  db pull, db diff --linked, gen types --linked and functions deploy work with it too

  gen signing-key, gen bearer-jwt
             a key to sign tokens with; a token for a role, signed with this folder's secret
  stop       stop this folder's project. --all: every project, and Bunbase itself

Options:
      --foreground      start: a server of its own in this terminal, for a container. No manager; it keeps its
                        data in <dir>/.bunbase. So do --prod, --memory, --data-dir and --database-url
      --prod            start for real use: on the network, in production mode, with a secret
                        made at the first start and kept in <dir>/.bunbase/jwt-secret
  -p, --port <n>        port to listen on (default 54321; also BUNBASE_PORT/PORT env)
      --host <host>     host to bind (default 127.0.0.1; 0.0.0.0 with --prod)
      --dir <path>      project directory containing supabase/ (default cwd)
      --data-dir <path> database data directory (default <dir>/.bunbase/pgdata
                        for the native engine, <dir>/.bunbase/db for wasm)
      --storage <where> local (default) or s3: keep files in Amazon S3, Cloudflare R2, ...
                        Per bucket: storage = "s3" under [storage.buckets.<name>] in config.toml
                        (S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_ENDPOINT, S3_REGION)
      --storage-dir <p> storage files directory (default <dir>/.bunbase/storage)
      --jwt-secret <s>  JWT secret (or BUNBASE_JWT_SECRET env var)
                        A new project signs users' tokens with an ES256 key of its own;
                        BUNBASE_JWT_ALG=HS256 signs them with this secret instead

S3 endpoint (env; served at /storage/v1/s3, keys act as service_role):
  BUNBASE_S3_ACCESS_KEY_ID      access key id    } set both, or neither: then the
  BUNBASE_S3_SECRET_ACCESS_KEY  secret key       } Supabase CLI's local keys with the
                                                   default JWT secret, else keys derived
                                                   from the JWT secret (bunbase keys)
  BUNBASE_S3_REGION             region reported to clients (default local)
  BUNBASE_S3_ENABLED=false      turn it off (also [storage.s3_protocol] enabled = false)

CDN in front (env): its copy of a file is cleared when the file changes
  BUNBASE_CLOUDFLARE_ZONE_ID    } Cloudflare; the token needs only the
  BUNBASE_CLOUDFLARE_API_TOKEN  } permission Zone > Cache Purge
  CDN_PURGE_ENDPOINT_URL, CDN_PURGE_ENDPOINT_KEY   your own endpoint, as Supabase calls it

Email (env):
  BUNBASE_RESEND_API_KEY  deliver auth emails through Resend; without it they land
                          in the dev inbox at /inbox and are never sent
  BUNBASE_MAIL_FROM       sender for Resend, e.g. "My App <noreply@example.com>"
  BUNBASE_RESEND_ENDPOINT send through a Resend-compatible gateway instead of
                          api.resend.com (a platform gateway that holds the real
                          key and meters each tenant)

SMTP (env, mirroring GOTRUE_SMTP_*):
  BUNBASE_SMTP_HOST         mail server to send through - any SMTP provider
  BUNBASE_SMTP_PORT         default 587
  BUNBASE_SMTP_USER
  BUNBASE_SMTP_PASS
  BUNBASE_SMTP_ADMIN_EMAIL  address mail is sent from
  BUNBASE_SMTP_SENDER_NAME  display name beside it

A project overrides all of the above with [auth.email.smtp] in
supabase/config.toml (host, port, user, pass, admin_email, sender_name).

SMS (env, filling any [auth.sms.twilio] field the project left empty):
  BUNBASE_SMS_TWILIO_ACCOUNT_SID
  BUNBASE_SMS_TWILIO_AUTH_TOKEN
  BUNBASE_SMS_TWILIO_MESSAGE_SERVICE_SID
  BUNBASE_SMS_TWILIO_API_URL  a Twilio-compatible gateway instead of
                              api.twilio.com (a platform gateway that holds
                              the real credential and meters each tenant)
  BUNBASE_SMS_TEST_OTP        test phone numbers, "<number>:<code>,..."; never
                              texted, the code always verifies (a project adds
                              its own under [auth.sms.test_otp])

Phone auth itself is switched on by [auth.sms] enable_signup = true. Without
credentials the codes land in the dev inbox at /inbox and are never sent.
  BUNBASE_SITE_URL        public URL of the APP: the default redirect for
                          emailed links (overrides config.toml auth.site_url
                          and the bound address)
  BUNBASE_API_EXTERNAL_URL
                          public URL of THIS SERVER, which emailed links are
                          built on and tokens are issued by. Defaults to the
                          site URL. GOTRUE_API_EXTERNAL_URL and API_EXTERNAL_URL
                          are accepted too.
  BUNBASE_URI_ALLOW_LIST  comma-separated redirect targets to allow in addition
                          to config.toml auth.additional_redirect_urls (globs,
                          e.g. https://app.example.com/**)
  BUNBASE_STORAGE_QUOTA_BYTES
                          most bytes all stored objects together may take;
                          writes past it get a 413 storage_quota_exceeded
                          (overrides config.toml storage.quota; a quota set
                          with PUT /admin/v1/storage wins over both)
      --memory          in-memory database (no persistence, wasm engine only)
      --engine <e>      native (embedded Postgres, default on macOS/Linux),
                        wasm (PGlite - default on Windows), or
                        memory (in-memory subset - no RLS, cron, or
                        pgmq; local dev / preview only). Left out: what the
                        project chose before, else the first start asks
      --database-url <url>  connect to an external Postgres you already run
                        (postgres://user:pass@host:5432/db; or DATABASE_URL env).
                        Treated as shared: bootstrap runs idempotently.
                        Add ?sslmode=verify-full to encrypt the connection.
                        BUNBASE_DB_POOL_SIZE sets how many connections to use.
      --db-pool <n>     most database connections open at once (BUNBASE_DB_POOL_SIZE
                        wins if set; then [db] pool_size in
                        config.toml). Default: your CPU count, 2 to 6 (at most 3 under
                        2 GB of RAM). They open when needed and close after 20 s idle.
`)
}
