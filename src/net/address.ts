/** Which addresses belong to this machine or a private network: nobody outside may make the server call them. */

/** The eight 16-bit groups of an IPv6 literal (any spelling, dotted tail included), or null when it is not one. */
function groups6(h: string): number[] | null {
  let host = h
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host)
  if (dotted) host = host.slice(0, dotted.index) + ((+dotted[1] << 8) | +dotted[2]).toString(16) + ':' + ((+dotted[3] << 8) | +dotted[4]).toString(16)
  const halves = host.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null
  const all = [...head, ...Array(fill).fill('0'), ...tail].map((x) => (/^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN))
  return all.length === 8 && all.every((n) => !Number.isNaN(n)) ? all : null
}

/** An IPv4 address that is not globally routable. */
function privateV4(a: number, b: number, c: number): boolean {
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 192 && b === 0 && c <= 2) || (a === 192 && b === 88 && c === 99) || (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)
  )
}

/** Loopback, private, link-local, unique-local, CGNAT, documentation, translation (NAT64, 6to4, Teredo), IPv4-mapped addresses and local names. */
export function privateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (h === '' || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h)
  if (v4) return privateV4(+v4[1], +v4[2], +v4[3])
  if (!h.includes(':')) return false
  const g = groups6(h)
  if (!g) return true // not an address we can reason about
  const [a, b, c] = g
  if (g.every((x) => x === 0) || (g.slice(0, 7).every((x) => x === 0) && g[7] === 1)) return true // :: and ::1
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return true // ::ffff:v4 (mapped), ::v4 (compatible)
  if (a === 0x64 && b === 0xff9b) return true // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
  if (a === 0x2002) return true // 6to4
  if (a === 0x2001 && (b === 0 || b === 0xdb8)) return true // Teredo, documentation
  if (a === 0x3fff && b < 0x1000) return true // documentation 3fff::/20
  if (a === 0x100 && b === 0 && c === 0 && g[3] === 0) return true // discard 100::/64
  if ((a & 0xfe00) === 0xfc00 || (a & 0xffc0) === 0xfe80 || (a & 0xffc0) === 0xfec0 || (a & 0xff00) === 0xff00) return true // ULA, link-local, site-local, multicast
  return (a & 0xe000) !== 0x2000 // only 2000::/3 is global unicast
}
