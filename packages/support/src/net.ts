/**
 * Host names and IP addresses: which Host a request may use, which addresses are public, and how an address
 * list (`trustProxy`, `allowedHosts`, registry CIDRs) matches an address. Built on `node:net` only.
 */
import { BlockList, isIP } from 'node:net'

/** Characters that never belong in a Host value: userinfo, paths, queries, fragments, percent-encoding, whitespace. */
const HOST_FORBIDDEN = /[\s/?#@\\%]/

/**
 * The host name of a Host / `:authority` value or a configured host entry: lowercase, no port, no brackets, one
 * trailing dot dropped, IPv4 canonical (`127.1` → `127.0.0.1`), IPv6 compressed. `''` when it is not a valid host.
 * Values with userinfo or a path are refused, not parsed: `evil.test@localhost` is not `localhost`.
 */
export function hostName(raw: string): string {
  if (typeof raw !== 'string' || HOST_FORBIDDEN.test(raw)) return ''
  let host: string
  try {
    // The WHATWG parser lowercases, strips the port and canonicalises IPv4.
    host = new URL(`http://${raw}`).hostname
  } catch {
    return ''
  }
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  return host.endsWith('.') ? host.slice(0, -1) : host
}

/** A configured entry normalised like a request host; a bare IPv6 entry (`::1`) is bracketed first. */
const entryName = (entry: string): string => (isIP(entry) === 6 ? hostName(`[${entry}]`) : hostName(entry))

/**
 * True when `name` (a `hostName()` result) is one of `entries`. A leading `.` matches the domain and its subdomains
 * (`.example.com` allows `example.com` and `a.example.com`, never `badexample.com`); other entries match exactly.
 */
export function matchHost(name: string, entries: readonly string[]): boolean {
  if (name === '') return false
  return entries.some((entry) => {
    if (entry.startsWith('.')) {
      const domain = entryName(entry.slice(1))
      return domain !== '' && (name === domain || name.endsWith(`.${domain}`))
    }
    const listed = entryName(entry)
    return listed !== '' && name === listed
  })
}

/** True for `localhost`, `*.localhost`, `::1`, 127.0.0.0/8 and IPv4-mapped loopback (`::ffff:127.x.x.x`). `name` is a `hostName()` result. */
export function isLoopbackHost(name: string): boolean {
  if (name === 'localhost' || name.endsWith('.localhost') || name === '::1') return true
  const family = isIP(name)
  if (family === 4) return name.startsWith('127.')
  if (family !== 6) return false
  const groups = expandIpv6(name)
  return groups !== undefined && isIPv4Mapped(groups) && groups[6]! >> 8 === 0x7f
}

/**
 * IPv4 space that must never be contacted on a user's behalf: "this network", private, CGNAT, loopback, link-local
 * (cloud metadata), IETF assignments, benchmarking, and multicast/reserved/broadcast (224.0.0.0/3).
 */
const IPV4_NON_PUBLIC = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
] as const) IPV4_NON_PUBLIC.addSubnet(network, prefix, 'ipv4')

/**
 * The eight 16-bit groups of an IPv6 address: `::` expanded, a dotted IPv4 tail converted, letters case-insensitive. A
 * zone id is not stripped, so pass the bare address. `undefined` when the text is not a valid IPv6 address.
 */
export function expandIpv6(address: string): number[] | undefined {
  let text = address.toLowerCase()
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (dotted !== null) {
    const octets = dotted[1]!.split('.').map(Number)
    if (octets.some((octet) => octet > 255)) return undefined
    const [a = 0, b = 0, c = 0, d = 0] = octets
    text = `${text.slice(0, -dotted[1]!.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return undefined
  const head = halves[0] === '' || halves[0] === undefined ? [] : halves[0].split(':')
  const tail = halves.length === 2 && halves[1] !== '' && halves[1] !== undefined ? halves[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined
  const groups = [...head, ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => '0'), ...tail]
  const values = groups.map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : Number.NaN))
  return values.length === 8 && values.every((value) => !Number.isNaN(value)) ? values : undefined
}

/** `::ffff:a.b.c.d` (IPv4-mapped) in groups form. */
const isIPv4Mapped = (g: readonly number[]): boolean => g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff

/** `::ffff:0:a.b.c.d` (IPv4-translated) in groups form. */
const isIPv4Translated = (g: readonly number[]): boolean => g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0

/** The dotted IPv4 that the last 32 bits of an IPv6 address carry. */
const ipv4Of = (high: number, low: number): string => `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`

/**
 * True when an IPv6 address is non-public. Forms that embed an IPv4 address are judged by that IPv4 address; Teredo,
 * fec0::/10 (site-local) and every zone-less address in fc00::/7, fe80::/10 and ff00::/8 are refused outright.
 */
function isNonPublicIPv6(address: string): boolean {
  const g = expandIpv6(address)
  if (g === undefined) return true
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g
  // ::, ::1 and the deprecated IPv4-compatible ::a.b.c.d
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return IPV4_NON_PUBLIC.check(ipv4Of(g6, g7), 'ipv4')
  if (isIPv4Mapped(g) || isIPv4Translated(g)) return IPV4_NON_PUBLIC.check(ipv4Of(g6, g7), 'ipv4')
  // NAT64: 64:ff9b::/96 and the RFC 8215 local-use 64:ff9b:1::/48, judged by the IPv4 in the last 32 bits
  if (g0 === 0x64 && g1 === 0xff9b && (g2 === 1 || (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0))) return IPV4_NON_PUBLIC.check(ipv4Of(g6, g7), 'ipv4')
  if (g0 === 0x2002) return IPV4_NON_PUBLIC.check(ipv4Of(g1, g2), 'ipv4') // 6to4: the IPv4 in bits 16–47
  if (g0 === 0x2001 && g1 === 0) return true // Teredo: the client address is obfuscated, so every Teredo address is refused
  if ((g0 & 0xfe00) === 0xfc00) return true // fc00::/7 unique-local
  if ((g0 & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true // fec0::/10 deprecated site-local
  if ((g0 & 0xff00) === 0xff00) return true // ff00::/8 multicast
  return false
}

/**
 * The SSRF classifier: true when a connection to this literal address must be refused. Refuses the union of the
 * http-client and database registry classifiers. A zone-scoped address (`fe80::1%eth0`) is refused as link-local, and
 * anything that is not an IP address is refused.
 */
export function isNonPublicAddress(address: string): boolean {
  if (typeof address !== 'string' || address.includes('%')) return true
  const family = isIP(address)
  if (family === 4) return IPV4_NON_PUBLIC.check(address, 'ipv4')
  if (family === 6) return isNonPublicIPv6(address)
  return true
}

/**
 * An IP address or CIDR: `10.0.0.0/8`, `fd00::/8`, or an exact address (prefix 32 or 128). Refuses a prefix out of
 * range, garbage, zone ids, and an IPv4-mapped or IPv4-translated IPv6 network with a prefix below 96: that would
 * match almost every IPv6 address (`::ffff:10.0.0.0/8` trusts the whole internet).
 */
export function parseCidr(entry: string): { readonly address: string; readonly prefix: number; readonly family: 4 | 6 } {
  if (typeof entry !== 'string') throw new TypeError(`CIDR entry must be a string, got ${typeof entry}`)
  const slash = entry.indexOf('/')
  const address = slash === -1 ? entry : entry.slice(0, slash)
  if (address.includes('%')) throw new TypeError(`"${entry}": zone ids (such as fe80::1%eth0) are not allowed in an address list`)
  const family = isIP(address)
  if (family === 0) throw new TypeError(`"${entry}" is not an IP address or CIDR`)
  const max = family === 4 ? 32 : 128
  const text = slash === -1 ? String(max) : entry.slice(slash + 1)
  if (!/^(0|[1-9]\d{0,2})$/.test(text) || Number(text) > max) throw new TypeError(`"${entry}" has an invalid prefix length (0 to ${max})`)
  const prefix = Number(text)
  if (family === 6 && prefix < 96) {
    const groups = expandIpv6(address)
    if (groups !== undefined && (isIPv4Mapped(groups) || isIPv4Translated(groups))) {
      const v4 = ipv4Of(groups[6]!, groups[7]!)
      throw new TypeError(
        `"${entry}" is an IPv4-mapped network with an IPv4-sized prefix and would trust almost every address. ` +
          `Write "${v4}/${prefix}" for IPv4, or "::ffff:${v4}/${prefix + 96}" for IPv6.`,
      )
    }
  }
  return { address, prefix, family: family === 4 ? 4 : 6 }
}

/** The IPv4 dotted form of an IPv4-mapped IPv6 address, or undefined. */
function mappedIPv4(address: string): string | undefined {
  const groups = expandIpv6(address)
  return groups !== undefined && isIPv4Mapped(groups) ? ipv4Of(groups[6]!, groups[7]!) : undefined
}

/**
 * A matcher over `entries` (IPs and CIDRs). An IPv4-mapped IPv6 address matches IPv4 rules, and an IPv4 address
 * matches the same rules written as mapped IPv6 (`::ffff:10.0.0.0/104`). Throws a TypeError for an invalid entry.
 * A zone-scoped or non-IP argument never matches.
 */
export function createAddressMatcher(entries: readonly string[]): (address: string) => boolean {
  const v4 = new BlockList()
  const v6 = new BlockList()
  for (const entry of entries) {
    const { address, prefix, family } = parseCidr(entry)
    if (family === 4) {
      v4.addSubnet(address, prefix, 'ipv4')
      continue
    }
    const mapped = mappedIPv4(address)
    if (mapped !== undefined && prefix >= 96) v4.addSubnet(mapped, prefix - 96, 'ipv4')
    else v6.addSubnet(address, prefix, 'ipv6')
  }
  return (address: string): boolean => {
    if (typeof address !== 'string' || address.includes('%')) return false
    const family = isIP(address)
    if (family === 4) return v4.check(address, 'ipv4')
    if (family !== 6) return false
    const mapped = mappedIPv4(address)
    if (mapped !== undefined) return v4.check(mapped, 'ipv4') || v6.check(address, 'ipv6')
    return v6.check(address, 'ipv6')
  }
}
