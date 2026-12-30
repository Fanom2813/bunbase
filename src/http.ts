/** Small helpers shared by the HTTP endpoints. */

/** JSON Response helper; status 204 sends no body. */
export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  })
}

/** Token from an `Authorization: Bearer ...` header, if it carries one. */
export function bearerToken(req: Request): string | undefined {
  return /^bearer\s+(.*)$/i.exec(req.headers.get('authorization') ?? '')?.[1] || undefined
}

/** The caller's API token: bearer header, then apikey header, then `?apikey=`. */
export function requestToken(req: Request, url: URL): string | undefined {
  // the gateway in front of Supabase turns a lone apikey into the bearer token
  return bearerToken(req) || req.headers.get('apikey') || url.searchParams.get('apikey') || undefined
}

/** Read a request body into bytes, throwing `tooLarge()` as soon as it passes `limit`. */
export async function readBody(req: Request, limit: number, tooLarge: () => unknown): Promise<Uint8Array> {
  if (Number(req.headers.get('content-length')) > limit) throw tooLarge()
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of req.body ?? []) {
    if ((size += chunk.byteLength) > limit) throw tooLarge()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
