/** Addresses other people give us to call: only public ones over HTTPS, and only what their name was checked to mean. */
import { privateHost } from '../../net/address.js'

type Lookup = (host: string, opts: { all: true }) => Promise<{ address: string; family?: number }[]>
/** Every address of a name, from Bun's own resolver. */
const lookup: Lookup = (host) => Bun.dns.lookup(host, {})
let resolver: Lookup = lookup
/** Swap the DNS resolver (tests). */
export function setResolver(r: Lookup | null) {
  resolver = r ?? lookup
}

const refusal = (address: string): string =>
  `URL cannot resolve to ${/^127\.|^::1$|^::ffff:127\./.test(address) ? 'loopback addresses' : /^169\.254\.|^fe[89ab]/i.test(address) ? 'link-local addresses' : 'private network addresses'}`

/** Resolve a host once and require every address to be public. Literal addresses are checked as they are. */
async function publicAddresses(hostname: string): Promise<{ address: string; family: number }[] | string> {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (/^(localhost|.*\.localhost|127\.0\.0\.1|0\.0\.0\.0|::1?|)$/i.test(host)) return 'URL cannot point to localhost or loopback addresses'
  if (privateHost(host)) return refusal(host)
  if (/^[\d.]+$/.test(host) || host.includes(':')) return [{ address: host, family: host.includes(':') ? 6 : 4 }]
  let addrs: { address: string; family?: number }[]
  try {
    addrs = await resolver(host, { all: true })
  } catch {
    return 'Unable to resolve hostname'
  }
  if (!addrs.length) return 'Unable to resolve hostname'
  const hidden = addrs.find((x) => privateHost(x.address))
  if (hidden) return refusal(hidden.address)
  return addrs.map((x) => ({ address: x.address, family: x.family ?? (x.address.includes(':') ? 6 : 4) }))
}

/** utilities.ValidateOAuthURL: https, no private literal host, and every address the name resolves to is public. */
export async function checkUrlSafe(u: string): Promise<string | null> {
  let url: URL
  try {
    url = new URL(u)
  } catch {
    return 'Invalid URL format'
  }
  if (url.protocol !== 'https:') return 'URL must use HTTPS'
  if (!url.hostname) return 'URL must have a valid hostname'
  const r = await publicAddresses(url.hostname)
  return typeof r === 'string' ? r : null
}

/**
 * A fetch for a custom provider's endpoints. The name is resolved once, every address must be public, and the
 * request goes to that validated address itself (URL host = the IP, `Host` header and TLS `serverName` = the name,
 * so the certificate is still checked against the hostname): a second DNS answer cannot redirect it (DNS
 * rebinding). Redirects are never followed. Limit: the pinned form needs Bun's `tls.serverName`, and the request
 * body and headers must be given in `init` (a `Request` object contributes only its URL).
 */
export function publicFetch(base: typeof fetch, allowInsecure: boolean | undefined): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (allowInsecure) return noRedirect(base, u, u, init)
    let url: URL
    try {
      url = new URL(u)
    } catch {
      throw new Error(`refusing to call ${u}: Invalid URL format`)
    }
    if (url.protocol !== 'https:') throw new Error(`refusing to call ${u}: URL must use HTTPS`)
    const addrs = await publicAddresses(url.hostname)
    if (typeof addrs === 'string') throw new Error(`refusing to call ${u}: ${addrs}`)
    let last: unknown
    for (const a of addrs) {
      const pinned = new URL(u)
      pinned.hostname = a.family === 6 && !a.address.startsWith('[') ? `[${a.address}]` : a.address
      const headers = new Headers(init?.headers)
      headers.set('host', url.host)
      try {
        return await noRedirect(base, u, pinned.href, { ...init, headers, tls: { serverName: url.hostname.replace(/\.+$/, '') } } as RequestInit)
      } catch (e) {
        if (e instanceof RedirectRefused) throw e
        last = e // that address did not connect: try the next validated one
      }
    }
    throw last instanceof Error ? last : new Error(`could not connect to ${u}`)
  }) as typeof fetch
}

class RedirectRefused extends Error {}
async function noRedirect(base: typeof fetch, shown: string, target: string, init?: RequestInit): Promise<Response> {
  const res = await base(target, { ...init, redirect: 'manual' })
  if (res.status >= 300 && res.status < 400) throw new RedirectRefused(`refusing to follow a redirect from ${shown}`)
  return res
}
