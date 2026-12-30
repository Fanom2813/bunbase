/** Strip surrounding double quotes and unescape; unquoted values pass through. */
export function unquote(s: string, allEscapes = false): string {
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s
  const body = s.slice(1, -1)
  return allEscapes ? body.replace(/\\(.)/gs, '$1') : body.replaceAll('\\"', '"')
}
