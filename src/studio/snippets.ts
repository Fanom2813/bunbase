/**
 * Studio's saved SQL queries: `supabase/snippets/*.sql`, as with the Supabase CLI,
 * with one level of folders. Ids are derived from the path the same way Studio's own
 * code derives them, because the browser works out some ids itself.
 */
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/** A request Studio should show as an error, with its status. */
export class StudioError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
  }
}

interface Entry {
  id: string
  name: string
  folder: string | null
  path: string
  createdAt: Date
}

const me = { id: 1, username: 'admin' }

/** Studio's `generateDeterministicUuid`. */
export function snippetId(parts: (string | null | undefined)[]): string {
  let seed = 0
  const input = parts.filter(Boolean).join('_')
  for (let i = 0; i < input.length; i++) seed = ((seed << 5) - seed + input.charCodeAt(i)) | 0
  seed = Math.abs(seed)
  const bytes = new Uint8Array(16)
  for (let i = 0; i < 16; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    bytes[i] = (seed >>> 16) & 0xff
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Buffer.from(bytes).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

const folderId = (name: string | null) => (name === null ? null : snippetId([name]))

function fileName(name: unknown): string {
  if (typeof name !== 'string' || !name || name.startsWith('.') || basename(name) !== name || /[\0\\]/.test(name)) {
    throw new StudioError(400, 'Invalid name: it cannot be empty, start with a dot or contain a slash')
  }
  return name
}

const isMissing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT'

export class Snippets {
  constructor(private dir: string) {}

  private async scan(): Promise<{ folders: string[]; files: Entry[] }> {
    const folders: string[] = []
    const files: Entry[] = []
    const read = async (folder: string | null): Promise<void> => {
      const dir = folder === null ? this.dir : join(this.dir, folder)
      const items = await readdir(dir, { withFileTypes: true }).catch((e) => {
        if (isMissing(e)) return [] // nothing saved yet
        throw e
      })
      await Promise.all(
        items.map(async (item) => {
          if (item.name.startsWith('.')) return
          if (item.isDirectory() && folder === null) {
            folders.push(item.name)
            await read(item.name)
          } else if (item.isFile() && item.name.endsWith('.sql')) {
            const path = join(dir, item.name)
            files.push({
              id: snippetId([folderId(folder), item.name]),
              name: item.name.slice(0, -4),
              folder,
              path,
              createdAt: (await stat(path)).birthtime,
            })
          }
        })
      )
    }
    await read(null)
    return { folders: folders.sort(), files }
  }

  private meta(e: Entry) {
    const at = e.createdAt.toISOString()
    return {
      id: e.id,
      inserted_at: at,
      updated_at: at,
      type: 'sql',
      name: e.name,
      description: '',
      favorite: false,
      visibility: 'user',
      project_id: 1,
      folder_id: folderId(e.folder),
      owner_id: 1,
      owner: me,
      updated_by: me,
    }
  }

  private async full(e: Entry) {
    const sql = await Bun.file(e.path).text()
    return { ...this.meta(e), content: { sql, content_id: crypto.randomUUID(), schema_version: '1.0' } }
  }

  private folder(name: string) {
    return { id: snippetId([name]), name, owner_id: 1, parent_id: null, project_id: 1 }
  }

  /** Names match in every folder when searching; otherwise only `folder` is listed. */
  private async page(q: URLSearchParams, folder: string | null) {
    const { files } = await this.scan()
    const limit = Number(q.get('limit') ?? 100)
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new StudioError(400, 'limit must be from 1 to 1000')
    const search = q.get('name')?.trim().toLowerCase()
    const list = files.filter((f) => (search ? f.name.toLowerCase().includes(search) : folderId(f.folder) === folder))
    const byName = (a: Entry, b: Entry) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())
    list.sort(q.get('sort_by') === 'name' ? byName : (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || byName(a, b))
    if (q.get('sort_order') !== 'asc') list.reverse()
    const after = list.findIndex((f) => f.id === q.get('cursor')) + 1
    const page = list.slice(after, after + limit)
    return { page, cursor: after + limit < list.length ? page.at(-1)?.id : undefined }
  }

  async list(q: URLSearchParams) {
    if (q.get('visibility') === 'project') return { data: [] } // shared queries are a hosted feature
    const { page, cursor } = await this.page(q, null)
    return { data: await Promise.all(page.map((f) => this.full(f))), cursor }
  }

  async listFolder(q: URLSearchParams, folder: string | null) {
    const { page, cursor } = await this.page(q, folder)
    const folders = folder === null ? (await this.scan()).folders.map((n) => this.folder(n)) : []
    return { data: { folders, contents: page.map((f) => this.meta(f)) }, cursor }
  }

  async count(name: string | null) {
    const { files } = await this.scan()
    if (name) return { count: files.filter((f) => f.name.toLowerCase().includes(name.trim().toLowerCase())).length }
    return { shared: 0, favorites: 0, private: files.length }
  }

  async get(id: string) {
    const found = (await this.scan()).files.find((f) => f.id === id)
    if (!found) throw new StudioError(404, 'Content not found.')
    return this.full(found)
  }

  /** Create the snippet, or change, rename or move the one with this id. */
  async save(body: { id?: string; name?: string; folder_id?: string | null; content?: { sql?: string } }) {
    const { files, folders } = await this.scan()
    const old = files.find((f) => f.id === body.id)
    const name = fileName(body.name ?? old?.name)
    let folder = old?.folder ?? null
    if (body.folder_id !== undefined) {
      folder = body.folder_id === null ? null : (folders.find((f) => snippetId([f]) === body.folder_id) ?? null)
      if (body.folder_id !== null && folder === null) throw new StudioError(404, 'Folder not found')
    }
    const path = join(this.dir, folder ?? '', `${name}.sql`)
    if (path !== old?.path && files.some((f) => f.path === path)) {
      throw new StudioError(400, `A query named "${name}" already exists there`)
    }
    await mkdir(dirname(path), { recursive: true })
    if (old && old.path !== path) await rename(old.path, path)
    if (body.content?.sql !== undefined || !old) await Bun.write(path, body.content?.sql ?? '')
    return this.get(snippetId([folderId(folder), `${name}.sql`]))
  }

  async remove(ids: string[]) {
    const { files } = await this.scan()
    for (const id of ids) {
      const found = files.find((f) => f.id === id)
      if (!found) throw new StudioError(404, 'Content not found.')
      await rm(found.path, { force: true })
    }
    return ids.map((id) => ({ id }))
  }

  async createFolder(name: unknown) {
    const folder = fileName(name)
    if ((await this.scan()).folders.includes(folder)) throw new StudioError(400, `Folder "${folder}" already exists`)
    await mkdir(join(this.dir, folder), { recursive: true })
    return this.folder(folder)
  }

  async renameFolder(id: string, name: unknown) {
    const { folders } = await this.scan()
    const old = folders.find((f) => snippetId([f]) === id)
    if (!old) throw new StudioError(404, 'Folder not found')
    const folder = fileName(name)
    if (folder === old) return this.folder(old)
    if (folders.includes(folder)) throw new StudioError(400, `Folder "${folder}" already exists`)
    await rename(join(this.dir, old), join(this.dir, folder))
    return this.folder(folder)
  }

  async removeFolders(ids: string[]) {
    const { folders } = await this.scan()
    for (const id of ids) {
      const name = folders.find((f) => snippetId([f]) === id)
      if (!name) throw new StudioError(404, 'Folder not found')
      await rm(join(this.dir, name), { recursive: true, force: true })
    }
    return {}
  }
}
