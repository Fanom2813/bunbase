/**
 * Studio's static files as one file: a small index, then every file compressed on
 * its own. A request reads only its own slice, so nothing is held in memory.
 */
import { promisify } from 'node:util'
import { brotliCompress, brotliDecompress, constants } from 'node:zlib'

const MAGIC = 'BBSTUDIO1'
const compress = promisify(brotliCompress)
const decompress = promisify(brotliDecompress)

/** path → [offset after the index, stored bytes, 1 when brotli-compressed] */
type Index = Record<string, [number, number, 0 | 1]>

/** Pack `files`. `quality` is brotli's: 11 is smallest, 5 is quick. */
export async function writePack(files: Map<string, Uint8Array>, quality: number): Promise<Uint8Array> {
  const index: Index = {}
  const bodies: Uint8Array[] = []
  const entries = [...files].sort(([a], [b]) => (a < b ? -1 : 1))
  const packed = await Promise.all(
    entries.map(([, body]) =>
      compress(body, {
        params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_SIZE_HINT]: body.length },
      })
    )
  )
  let offset = 0
  entries.forEach(([path, body], i) => {
    const smaller = packed[i].length < body.length * 0.95 // images don't shrink
    const stored = smaller ? packed[i] : body
    index[path] = [offset, stored.length, smaller ? 1 : 0]
    bodies.push(stored)
    offset += stored.length
  })
  const head = Buffer.from(JSON.stringify(index))
  return Buffer.concat([Buffer.from(`${MAGIC}${String(head.length).padStart(10)}`), head, ...bodies])
}

/** An opened pack. */
export class StudioPack {
  private constructor(
    private file: Blob,
    private index: Index,
    private start: number
  ) {}

  static async open(file: Blob): Promise<StudioPack> {
    const lead = MAGIC.length + 10
    const head = await file.slice(0, lead).text()
    if (!head.startsWith(MAGIC)) throw new Error('not a Studio pack')
    const size = Number(head.slice(MAGIC.length))
    return new StudioPack(file, JSON.parse(await file.slice(lead, lead + size).text()), lead + size)
  }

  has(path: string): boolean {
    return Object.hasOwn(this.index, path)
  }

  /** The first path that starts and ends like this: names under assets/ carry a hash. */
  find(start: string, end: string): string | undefined {
    return Object.keys(this.index).find((p) => p.startsWith(start) && p.endsWith(end))
  }

  /** The file's bytes, still brotli-compressed when `brotli` is true and it is stored that way. */
  async read(path: string, brotli: boolean): Promise<{ body: Blob | Uint8Array; encoding?: 'br' }> {
    const [offset, length, compressed] = this.index[path]
    const slice = this.file.slice(this.start + offset, this.start + offset + length)
    if (!compressed) return { body: slice }
    if (brotli) return { body: slice, encoding: 'br' }
    return { body: await decompress(await slice.bytes()) }
  }
}
