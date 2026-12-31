/**
 * Extensions for the PostgreSQL that the native engine downloads, which comes without them: pgvector, and Supabase's
 * index_advisor with the hypopg it needs. The files are in assets/<bundle> (made by build.sh there). The single binary
 * does not hold them: it downloads the ones it needs from its release's tag.
 */
import { randomBytes } from '../../crypto.js'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { sha256Hex } from '../../crypto.js'
import { BUNBASE_VERSION } from '../../types.js'
import { IS_BINARY } from '../engine-packages.js'

interface Bundle {
  /** its folder in assets */
  name: string
  /** what is there once this version is, in share/extension: scripts, whose names hold the version, and control files */
  files: string[]
  /** the builds, with their checksums */
  builds: Record<string, string>
}
const BUNDLES: Bundle[] = [
  {
    name: 'pgvector',
    files: ['vector--0.8.2.sql', 'vector.control'],
    builds: {
      'aarch64-apple-darwin': 'a671a8497529650810a190608321f7a21d8723e248c9fee8f5b7ca5bfd53b776',
      'aarch64-unknown-linux-gnu': '9bac83c53069a368dc0c33e0dd3ddfeb562586a72d2ac9fe4f2aedbed0e34aaa',
      'x86_64-apple-darwin': '91e73be4d3d637ce681a1bee8b8716ed25703c8188d74a0b4d89ec5219dad188',
      'x86_64-unknown-linux-gnu': 'd4e5e00ad0be724f3018a39dbc85cdd20e021646bb8dbc4f264578e76ffbdd45',
    },
  },
  {
    name: 'index_advisor',
    files: ['hypopg--1.4.6.sql', 'hypopg.control', 'index_advisor--0.2.0--0.2.1.sql', 'index_advisor.control'],
    builds: {
      'aarch64-apple-darwin': '4d37a36677530b350e6cd2b03b4fd2699cacd1437d1a66036dd4bd927ed35e6a',
      'aarch64-unknown-linux-gnu': '0e9879a44c5b42ba909b4eefa6511a0df82f709c92ffa23936889711e003edc7',
      'x86_64-apple-darwin': '849c17096affbde8d4224c05ea4db672bd407863f2b86a7be2d89f58534dbe8c',
      'x86_64-unknown-linux-gnu': '32dd4cf379d84ca0de364f94eb785730057763a24ecd00aa4c607722342b6217',
    },
  },
]
const ASSETS = new URL('../../../assets/', import.meta.url)
const DOWNLOADS = `https://raw.githubusercontent.com/Fanom2813/bunbase/v${BUNBASE_VERSION}/assets/`

/** The server waits for them at its start, and works without. */
const DOWNLOAD_MS = 15_000

async function readBuild({ name, builds }: Bundle, target: string): Promise<Uint8Array> {
  const file = `${name}/${target}.tar.gz`
  if (!IS_BINARY) return Bun.file(new URL(file, ASSETS)).bytes()
  const res = await fetch(DOWNLOADS + file, { signal: AbortSignal.timeout(DOWNLOAD_MS) })
  if (!res.ok) throw new Error(`failed to download ${res.url}: HTTP ${res.status}`)
  const build = await res.bytes()
  if (sha256Hex(build) !== builds[target]) throw new Error(`${res.url} is not the file it should be (wrong checksum)`)
  return build
}

/** Put the extensions into the PostgreSQL 17 in `dir`, unless they are there. Several processes may do so at once. */
export async function addExtensions(dir: string, target: string, log?: (m: string) => void): Promise<void> {
  // (a folder we may not write to still has a working PostgreSQL)
  await Promise.all(BUNDLES.map((b) => add(b, dir, target).catch((e: Error) => log?.(`${b.name} was not added to ${dir}: ${e.message}`))))
}

async function add(bundle: Bundle, dir: string, target: string): Promise<void> {
  if (!bundle.builds[target] || bundle.files.every((f) => existsSync(join(dir, 'share/extension', f)))) return
  const tmp = join(dir, `.${bundle.name}-${process.pid}-${randomBytes(4).toHex()}`)
  try {
    await new Bun.Archive(await readBuild(bundle, target)).extract(tmp)
    const files = readdirSync(tmp, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => join(f.parentPath, f.name).slice(tmp.length + 1))
    // a control file is what makes PostgreSQL offer an extension, so they come last
    const last = (f: string) => Number(f.endsWith('.control'))
    for (const f of files.sort((a, b) => last(a) - last(b))) {
      mkdirSync(dirname(join(dir, f)), { recursive: true })
      renameSync(join(tmp, f), join(dir, f))
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
