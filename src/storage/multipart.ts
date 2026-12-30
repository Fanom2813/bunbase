/**
 * Reads an upload form (multipart/form-data) as it arrives, so a large file never
 * has to fit in memory. Not `formData()`: Bun's drops a file whose field name is
 * empty, which is how storage-js sends them.
 */
import { ApiError } from '../types.js'

export interface FormFile {
  contentType: string
  /** the file's bytes; valid only until `onFile` returns */
  chunks: AsyncIterable<Uint8Array>
}

const MAX_HEADERS = 16 * 1024
/** everything in the form except the file, together */
const MAX_FIELDS = 1024 * 1024

const invalid = (message: string): ApiError =>
  new ApiError(400, { statusCode: '400', error: 'invalid_request', message })

/**
 * Hands the form's file to `onFile` and returns its result with the text fields,
 * which may come before or after the file. `onFile` also gets those that came
 * before it, one entry per field sent, for a caller that must check them first.
 *
 * @throws ApiError 400 when the form is cut short or holds no file
 */
export async function readUploadForm<T>(
  body: AsyncIterable<Uint8Array>,
  boundary: string,
  onFile: (file: FormFile, before: [string, string][]) => Promise<T>
): Promise<{ file: T; fields: Map<string, string> }> {
  const source = body[Symbol.asyncIterator]()
  const delimiter = Buffer.from(`\r\n--${boundary}`)
  let buf: Buffer = Buffer.alloc(0)

  const more = async (): Promise<void> => {
    const { done, value } = await source.next()
    if (done) throw invalid('the multipart body ended early')
    const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk])
  }
  /** Everything up to `mark`, which is consumed too. */
  async function* until(mark: Buffer): AsyncGenerator<Uint8Array> {
    for (;;) {
      const at = buf.indexOf(mark)
      if (at !== -1) {
        const data = buf.subarray(0, at)
        buf = buf.subarray(at + mark.length)
        if (data.length > 0) yield data
        return
      }
      // the end of the buffer may be the start of the mark
      const safe = buf.length - mark.length + 1
      if (safe > 0) {
        const data = buf.subarray(0, safe)
        buf = buf.subarray(safe)
        yield data
      }
      await more()
    }
  }
  let total = 0
  const text = async (mark: Buffer, limit = MAX_FIELDS): Promise<string> => {
    const chunks: Uint8Array[] = []
    let size = 0
    total += 100 // so that a flood of empty parts ends too
    for await (const c of until(mark)) {
      chunks.push(c)
      total += c.length
      if ((size += c.length) > limit || total > MAX_FIELDS) throw invalid('the fields of the multipart body are too large')
    }
    if (total > MAX_FIELDS) throw invalid('the fields of the multipart body are too large')
    return Buffer.concat(chunks).toString('utf8')
  }

  const fields = new Map<string, string>()
  const before: [string, string][] = []
  let file: { result: T } | undefined
  await text(delimiter.subarray(2)) // anything before the first part
  for (;;) {
    while (buf.length < 2) await more()
    if (buf[0] === 0x2d && buf[1] === 0x2d) break // "--": the last boundary
    const headers = await text(Buffer.from('\r\n\r\n'), MAX_HEADERS)
    const disposition = headers.match(/content-disposition:[^\r\n]*/i)?.[0] ?? ''
    const contentType = headers.match(/content-type:[ \t]*([^\r\n]+)/i)?.[1]?.trim()
    if (!file && (/filename="/i.test(disposition) || contentType !== undefined)) {
      const chunks = until(delimiter)
      const result = await onFile({ contentType: contentType ?? 'application/octet-stream', chunks }, before)
      file = { result }
      for await (const _ of chunks); // onFile reads it all or throws
    } else {
      const value = await text(delimiter)
      const name = disposition.match(/[^a-z]name="([^"]*)"/i)?.[1] ?? ''
      fields.set(name, value)
      if (!file) before.push([name, value])
    }
  }
  if (!file) throw invalid('no file found in multipart body')
  return { file: file.result, fields }
}

const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+"
const MEDIA_TYPE = new RegExp(`^(${TOKEN})/(${TOKEN})((?:[ \\t]*;[ \\t]*${TOKEN}=(?:${TOKEN}|"(?:[^"\\\\\\r\\n]|\\\\.)*"))*)[ \\t]*;?$`)

/**
 * A client-supplied content type, strictly parsed: `type/subtype` with well-formed `; name=value` parameters (charset is
 * kept). Anything else (a comma list, a stray parameter, control characters) becomes application/octet-stream, so the
 * mime allow-list and the active-content guard always see one unambiguous value.
 */
export function normalizeContentType(raw: string | null | undefined): string {
  const m = MEDIA_TYPE.exec((raw ?? '').trim())
  if (!m) return 'application/octet-stream'
  // a well-formed value is kept as the client wrote it (charset and spacing included), minus a dangling ';'
  return (raw as string).trim().replace(/[ \t]*;$/, '')
}
