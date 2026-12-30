/**
 * pgvector for the PostgreSQL that the native engine downloads, which comes without it. The files are in assets/pgvector
 * (made by build.sh there). The single binary does not hold them: it downloads the one it needs from its release's tag.
 */
import { randomBytes } from '../../crypto.js'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { sha256Hex } from '../../crypto.js'
import { BUNBASE_VERSION } from '../../types.js'
import { IS_BINARY } from '../engine-packages.js'

const VERSION = '0.8.2'
/** The builds in assets/pgvector, with their checksums. */
const BUILDS: Record<string, string> = {
  'aarch64-apple-darwin': 'a671a8497529650810a190608321f7a21d8723e248c9fee8f5b7ca5bfd53b776',
  'aarch64-unknown-linux-gnu': '9bac83c53069a368dc0c33e0dd3ddfeb562586a72d2ac9fe4f2aedbed0e34aaa',
  'x86_64-apple-darwin': '91e73be4d3d637ce681a1bee8b8716ed25703c8188d74a0b4d89ec5219dad188',
  'x86_64-unknown-linux-gnu': 'd4e5e00ad0be724f3018a39dbc85cdd20e021646bb8dbc4f264578e76ffbdd45',
}
const FILES = new URL('../../../assets/pgvector/', import.meta.url)
const DOWNLOADS = `https://raw.githubusercontent.com/Fanom2813/bunbase/v${BUNBASE_VERSION}/assets/pgvector/`

async function readBuild(target: string): Promise<Uint8Array> {
  if (!IS_BINARY) return Bun.file(new URL(`${target}.tar.gz`, FILES)).bytes()
  const res = await fetch(`${DOWNLOADS}${target}.tar.gz`)
  if (!res.ok) throw new Error(`failed to download ${res.url}: HTTP ${res.status}`)
  const build = await res.bytes()
  if (sha256Hex(build) !== BUILDS[target]) throw new Error(`${res.url} is not the file it should be (wrong checksum)`)
  return build
}
const CONTROL = 'share/extension/vector.control'

/** Put pgvector into the PostgreSQL 17 in `dir`, unless it is there. Several processes may do so at once. */
export async function addPgvector(dir: string, target: string): Promise<void> {
  if (!BUILDS[target] || (existsSync(join(dir, CONTROL)) && existsSync(join(dir, `share/extension/vector--${VERSION}.sql`)))) return
  const tmp = join(dir, `.pgvector-${process.pid}-${randomBytes(4).toHex()}`)
  try {
    await new Bun.Archive(await readBuild(target)).extract(tmp)
    const files = readdirSync(tmp, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => join(f.parentPath, f.name).slice(tmp.length + 1))
    // the control file is what makes PostgreSQL offer the extension, so it comes last
    for (const f of files.sort((a, b) => Number(a === CONTROL) - Number(b === CONTROL))) {
      mkdirSync(dirname(join(dir, f)), { recursive: true })
      renameSync(join(tmp, f), join(dir, f))
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
