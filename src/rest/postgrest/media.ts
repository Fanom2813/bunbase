/** Media types as PostgREST reads and writes them. */

export type MediaType =
  | { k: 'plain'; name: string }
  | { k: 'object'; strip: boolean }
  | { k: 'arrayStrip' }
  | { k: 'plan'; of: MediaType; format: 'json' | 'text'; options: string[] }

const PLAIN = new Set(['application/json', 'application/geo+json', 'text/csv', 'text/plain', 'text/xml', 'application/openapi+json', 'application/x-www-form-urlencoded'])
const PLAN_OPTIONS = ['analyze', 'verbose', 'settings', 'buffers', 'wal']

export const plain = (name: string): MediaType => ({ k: 'plain', name })
export const isPlain = (m: MediaType, name: string): boolean => m.k === 'plain' && m.name === name

export function parseMedia(text: string): MediaType {
  if (text === 'application/json' || text === '*/*') return plain(text)
  const m = /^([\p{L}\p{N}.*]+)\/([\p{L}\p{N}.*+-]+)/u.exec(text)
  if (!m) return plain(text)
  const params = new Map<string, string>()
  const param = /\s*;\s*([\p{L}\p{N}-]+)\s*=\s*(?:"([^"]*)"|([\p{L}\p{N}|-]+))/uy
  param.lastIndex = m[0].length
  for (let p = param.exec(text); p; p = param.exec(text)) params.set(p[1].toLowerCase(), p[2] ?? p[3])
  const name = `${m[1]}/${m[2]}`.toLowerCase()
  const strip = params.get('nulls') === 'stripped'
  switch (name) {
    case 'application/vnd.pgrst.plan':
    case 'application/vnd.pgrst.plan+text':
    case 'application/vnd.pgrst.plan+json': {
      const options = (params.get('options') ?? '').split('|')
      return { k: 'plan', of: parseMedia(params.get('for') ?? 'application/json'), format: name.endsWith('json') ? 'json' : 'text', options: PLAN_OPTIONS.filter((o) => options.includes(o)) }
    }
    case 'application/vnd.pgrst.object':
    case 'application/vnd.pgrst.object+json':
      return { k: 'object', strip }
    case 'application/vnd.pgrst.array':
    case 'application/vnd.pgrst.array+json':
      return strip ? { k: 'arrayStrip' } : plain('application/json')
  }
  return PLAIN.has(name) || name === '*/*' || name === 'application/octet-stream' ? plain(name) : plain(text)
}

export function mime(m: MediaType): string {
  switch (m.k) {
    case 'plain': return m.name
    case 'object': return `application/vnd.pgrst.object+json${m.strip ? ';nulls=stripped' : ''}`
    case 'arrayStrip': return 'application/vnd.pgrst.array+json;nulls=stripped'
    case 'plan': return `application/vnd.pgrst.plan+${m.format}; for="${mime(m.of)}"${m.options.length ? `; options=${m.options.join('|')}` : ''}`
  }
}
export const mediaKey = mime
/** The Content-Type for it: a charset for everything whose text PostgREST made. */
export const contentType = (m: MediaType): string => (m.k === 'plain' && !PLAIN.has(m.name) && m.name !== '*/*' ? m.name : `${mime(m)}; charset=utf-8`)

/** An Accept header's media types, the preferred first. */
export function parseAccept(header: string): MediaType[] {
  if (header === 'application/json' || header === '*/*') return [plain(header)]
  // a comma inside quotes does not separate
  const parts = header.match(/(?:"[^"]*"|[^",])+/g) ?? []
  return parts
    .map((p, i) => {
      const q = /;\s*q\s*=\s*([\d.]+)/i.exec(p)
      const text = p.replace(/;\s*q\s*=\s*[\d.]+/i, '').trim()
      // a more specific type goes first among equals
      return { text, q: q ? Number(q[1]) : 1, vague: text === '*/*' ? 2 : text.endsWith('/*') ? 1 : 0, i }
    })
    .filter((p) => p.text !== '')
    .sort((a, b) => b.q - a.q || a.vague - b.vague || a.i - b.i)
    .map((p) => parseMedia(p.text))
}
