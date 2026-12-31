#!/usr/bin/env bun
/**
 * bunbase CLI - a Docker-free Supabase-compatible backend.
 *
 *   bunbase           the manager of all projects, in the browser
 *   bunbase start     start the server (applies pending migrations first)
 *   bunbase migrate   apply pending migrations and exit
 *   bunbase status    show applied migrations
 *   bunbase keys      print anon/service_role keys for the JWT secret
 */
import { startAgain } from './cli/again.js'
import { config, configPush } from './cli/config.js'
import { dbArchive, dbDiff, dbPristine, dbPull, dbReset, inspect } from './cli/db.js'
import { chooseEngine, engineCommand } from './cli/engine.js'
import { dbPush, init, link, linkedTypes, migration, readLink, unlink } from './cli/link.js'
import { placeHere, standsAlone, startHere } from './cli/local.js'
import { manage } from './cli/manager.js'
import { parseArgs, printHelp, resolveDataDir, type CliOptions } from './cli/options.js'
import { refuseIfServerRunning, refuseIfUnshareableServer } from './cli/running-server.js'
import { dbDump, dbQuery, functionsDelete, functionsDownload, functionsList, genKey, inspectRemote, isHosted, projects, pull, secrets, stop, storageFiles } from './cli/remote.js'
import { s3SettingsFromEnv } from './cli/settings.js'
import { service } from './cli/service.js'
import { runProject } from './cli/start.js'
import { createBackend, deriveS3Credentials, generateTypes } from './index.js'
import { deriveApiKeys, deriveOpaqueKeys } from './jwt.js'
import { hasPushedConfig } from './node/config-sync.js'
import { ConfigError } from './node/config-toml.js'
import { checkDeployToken, deployFunctions, newFunction } from './node/deploy-functions.js'
import { loadProjectConfig } from './node/load-config.js'
import { loadSupabaseProject } from './node/project.js'
import { BUNBASE_BUILD } from './types.js'

async function genTypes(opts: CliOptions): Promise<void> {
  // `bunbase gen types [typescript]` - emit a Supabase-shaped Database type to stdout
  if (opts.positionals[0] === 'signing-key' || opts.positionals[0] === 'bearer-jwt') return genKey(opts)
  // As Supabase: --schema a,b,c (ours too: --all), else the schemas the project exposes through its API
  const asked = (opts.schema ?? '').split(',').map((x) => x.trim()).filter(Boolean)
  const schemas = opts.all ? ['*'] : asked.length > 0 ? asked : (loadProjectConfig(opts.dir).api.schemas ?? ['public'])
  if (opts.linked) return void process.stdout.write(await linkedTypes(opts, schemas))
  const project = await loadSupabaseProject(opts.dir)
  const backend = await createBackend({
    migrations: project.migrations,
    seedSql: project.seedSql,
    jwtSecret: opts.jwtSecret,
    // stdout is the file the types go into (`> database.types.ts`): what the server says is for the terminal
    log: (m) => console.error(`  ${m}`),
  })
  try {
    process.stdout.write(await generateTypes(backend.db, schemas))
  } catch (e) {
    if ((e as { code?: string }).code !== 'EPIPE') throw e // `| head` closed the pipe: nothing more to write
  }
  await backend.close()
}

async function functions(opts: CliOptions): Promise<void> {
  const [sub, ...names] = opts.positionals
  if (sub === 'new' && names.length === 1) return void console.log(`  wrote ${await newFunction(opts.dir, names[0])}`)
  if (sub === 'list') return functionsList(opts)
  if (sub === 'delete') return functionsDelete(opts)
  if (sub === 'download') return functionsDownload(opts, names)
  if (sub !== 'deploy') {
    console.error('usage: bunbase functions list | download [name ...] | delete <name>\n       bunbase functions new <name>\n       bunbase functions deploy [name ...] [--url <server>] [--prune]')
    process.exit(1)
  }
  // a server that was named goes before the linked project
  const to = opts.url ? { url: opts.url, token: checkDeployToken(process.env.BUNBASE_DEPLOY_TOKEN) } : readLink(opts.dir)
  if (!to?.token) throw new ConfigError('functions deploy needs a linked project (bunbase link <its address>), or --url <server> with BUNBASE_DEPLOY_TOKEN set to the token that server was started with')
  const sent = await deployFunctions(opts.dir, { url: to.url, token: to.token }, names, loadProjectConfig(opts.dir).functions, opts.prune)
  console.log(`  deployed to ${to.url}: ${sent.join(', ')}`)
}

async function keys(opts: CliOptions): Promise<void> {
  // Same derivation as the server: deterministic in dev (stable across runs,
  // demo-identical with the default secret), unique per run in production unless the project has its own secret.
  const { anonKey, serviceRoleKey } = await deriveApiKeys(
    opts.jwtSecret,
    process.env.NODE_ENV === 'production' && opts.secretFrom !== 'own' ? 'unique' : 'deterministic'
  )
  // `bunbase keys` output is a contract: scripts read the service_role key from its LAST
  // line. The S3 credentials are a separate listing (`bunbase keys --s3`) so it stays so.
  if (opts.s3) {
    const s3 = await deriveS3Credentials(opts.jwtSecret, s3SettingsFromEnv())
    console.log('S3 access key id:')
    console.log(s3.accessKeyId)
    console.log('\nS3 secret access key:')
    console.log(s3.secretAccessKey)
    console.log('\nS3 region:')
    console.log(s3.region)
    return
  }
  const { publishableKey, secretKey } = deriveOpaqueKeys(opts.jwtSecret)
  console.log(`publishable key:\n${publishableKey}\n\nsecret key:\n${secretKey}\n`)
  console.log('anon key:')
  console.log(anonKey)
  console.log('\nservice_role key:')
  console.log(serviceRoleKey)
}

async function storageSync(opts: CliOptions): Promise<void> {
  if (opts.positionals[0] !== 'sync') return storageFiles(opts)
  refuseIfServerRunning(resolveDataDir(opts), 'storage sync')
  refuseIfUnshareableServer(opts, 'storage sync')
  await runProject(opts)
}

type Command = (opts: CliOptions) => Promise<void>
const DB: Record<string, Command> = { query: dbQuery, dump: dbDump, diff: dbDiff, pull: dbPull, push: dbPush, export: dbArchive, import: dbArchive, pristine: dbPristine, reset: dbReset }

async function db(opts: CliOptions): Promise<void> {
  const sub = opts.positionals[0]
  if (!Object.hasOwn(DB, sub ?? '')) {
    console.error(`unknown db subcommand: ${sub ?? '(none)'} (supported: reset, diff, pull, push, query, dump, export, import, pristine)`)
    process.exit(1)
  }
  await DB[sub](opts)
}

async function start(opts: CliOptions): Promise<void> {
  if (!standsAlone(opts)) return startHere(opts)
  await chooseEngine(opts)
  try {
    await runProject(opts)
  } catch (e) {
    if (!hasPushedConfig(opts.dir)) throw e
    // the next start takes the old settings back
    console.error(e)
    process.emit('exit', 1) // what stops the database
    startAgain()
  }
}

async function seed(opts: CliOptions): Promise<void> {
  if (opts.positionals[0] !== 'buckets') throw new ConfigError('usage: bunbase seed buckets')
  await configPush(opts, (path) => path[0] === 'storage' && path[1] === 'buckets')
}

const COMMANDS: Record<string, Command> = { manager: manage, service, init, link, unlink, migration, config, pull, secrets, projects, stop, seed, start, engine: engineCommand, migrate: runProject, status: runProject, storage: storageSync, db, inspect: (opts) => (opts.positionals[0] === 'db' ? inspectRemote(opts) : inspect(opts)), gen: genTypes, functions, keys }

/** Commands that make the project's database, or choose what it is made with, before its first start. */
const makesData = ({ command, positionals: [sub] }: CliOptions): boolean =>
  command === 'migrate' || (command === 'migration' && sub === 'up') || (command === 'db' && (sub === 'reset' || sub === 'import')) || (command === 'engine' && sub === 'install')

async function main(): Promise<void> {
  if (['--version', '-v', 'version'].includes(process.argv[2])) return console.log(BUNBASE_BUILD)
  let opts = parseArgs(process.argv.slice(2))
  if (!Object.hasOwn(COMMANDS, opts.command)) {
    if (isHosted(opts.command)) throw new ConfigError(`"${opts.command}" is about Supabase's hosted service, so Bunbase does not have it. To work on a project: bunbase link <its address>`)
    console.error(`unknown command: ${opts.command}`)
    printHelp()
    process.exit(1)
  }
  if (makesData(opts)) {
    await placeHere(opts)
    opts = parseArgs(process.argv.slice(2)) // the places may be others now
  }
  await COMMANDS[opts.command](opts)
}

main().catch((e) => {
  console.error(e instanceof ConfigError ? `\n  \u2716 ${e.message}\n` : e)
  process.exit(1)
})
