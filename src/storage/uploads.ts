/**
 * Uploads in pieces that are not finished yet (resumable and S3 multipart), so that they go on after a restart.
 * The server works from its own copy in memory; this one is written along and read once, at the start.
 */
import type { Database } from '../db/database.js'

export interface StoredPiece {
  /** which piece of the upload it is */
  n: number
  /** where its bytes wait */
  staged: string
  size: number
  etag: string
  storedAt: Date
}
export interface StoredUpload<T> {
  id: string
  state: T
  startedAt: Date
  /** in order */
  pieces: StoredPiece[]
}
type Kind = 'tus' | 's3'

export class UploadStore {
  /** @param on off when the pieces themselves don't outlive the process */
  constructor(private db: Database, private on: boolean) {}

  async add(kind: Kind, id: string, state: unknown): Promise<void> {
    if (this.on) await this.db.query('insert into bunbase.uploads (id, kind, state) values ($1, $2, $3::text::jsonb)', [id, kind, JSON.stringify(state)])
  }

  /** Record a piece that is in storage, in place of an earlier one with its number. Does nothing if the upload is gone. */
  async piece(id: string, p: Omit<StoredPiece, 'storedAt'>): Promise<void> {
    if (!this.on) return
    await this.db.query(
      `insert into bunbase.upload_pieces (upload_id, n, staged, size, etag) select id, $2, $3, $4, $5 from bunbase.uploads where id = $1 for key share
       on conflict (upload_id, n) do update set staged = excluded.staged, size = excluded.size, etag = excluded.etag, stored_at = now()`,
      [id, p.n, p.staged, p.size, p.etag]
    )
  }

  /** Forget the pieces from number `n` on. */
  async trim(id: string, n: number): Promise<void> {
    if (this.on) await this.db.query('delete from bunbase.upload_pieces where upload_id = $1 and n >= $2', [id, n])
  }

  async drop(id: string): Promise<void> {
    if (this.on) await this.db.query('delete from bunbase.uploads where id = $1', [id])
  }

  async all<T>(kind: Kind): Promise<StoredUpload<T>[]> {
    if (!this.on) return []
    const { rows } = await this.db.query<{ id: string; state: T; started_at: string; pieces: (Omit<StoredPiece, 'storedAt'> & { stored_at: string })[] }>(
      `select u.id, u.state, u.started_at::text, coalesce((select json_agg(p order by p.n) from bunbase.upload_pieces p where p.upload_id = u.id), '[]') as pieces
       from bunbase.uploads u where u.kind = $1`,
      [kind]
    )
    return rows.map((r) => ({
      id: r.id, state: r.state, startedAt: new Date(r.started_at),
      pieces: r.pieces.map(({ n, staged, size, etag, stored_at }) => ({ n, staged, size: Number(size), etag, storedAt: new Date(stored_at) })),
    }))
  }
}
