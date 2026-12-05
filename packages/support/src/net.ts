/**
 * Host names, IP addresses and address lists, on `node:net` only.
 *
 * {@link isNonPublicAddress} is the SSRF check: it refuses every literal address a user-supplied URL must never
 * reach — loopback, private, link-local (including the cloud metadata address), CGNAT, multicast, reserved — and
 * every IPv6 form that embeds one of them, which is the part a hand-written check usually misses.
 */
import { isIP } from 'node:net'

/**
 * The lower-case host of a `Host` header value or a configured entry, without a port, brackets or a trailing dot.
 * `''` for a value that is not a host. Userinfo and paths are refused rather than parsed, so a URI cannot be
 * smuggled in where a host is expected.
 */
export function hostName(raw: string): string {
  let value = raw.trim().toLowerCase()
  if (value === '') return ''
  // `user@host` and `scheme://` are not host values.
  if (value.includes('@') || value.includes('/') || value.includes('\\')) return ''
  if (value.startsWith('[')) {
    const close = value.indexOf(']')
    if (close === -1) return ''
    const inside = value.slice(1, close)
    const after = value.slice(close + 1)
    if (after !== '' && !/^:\d{1,5}$/.test(after)) return ''
    return isIP(inside) === 6 ? inside : ''
  }
  const colon = value.lastIndexOf(':')
  if (colon !== -1) {
    const port = value.slice(colon + 1)
    if (!/^\d{1,5}$/.test(port)) return ''
    value = value.slice(0, colon)
  }
  if (value.endsWith('.')) value = value.slice(0, -1)
  if (value === '' || value.includes(':')) return ''
  return value
}

/**
 * Whether `name` (a {@link hostName} result) matches an entry. A leading `.` matches the domain and every subdomain
 * (`'.example.com'` matches `example.com` and `api.example.com`); any other entry matches exactly.
 */
export function matchHost(name: string, entries: readonly string[]): boolean {
  const host = name.toLowerCase()
  if (host === '') return false
  for (const raw of entries) {
    const entry = raw.toLowerCase()
    if (entry.startsWith('.')) {
      const domain = entry.slice(1)
      if (host === domain || host.endsWith(entry)) return true
      continue
    }
    if (host === entry) return true
  }
  return false
}

/**
 * `true` for `localhost`, `*.localhost`, `::1` and any address in `127.0.0.0/8`, including an IPv4-mapped loopback
 * such as `::ffff:127.0.0.1`. A host name that is neither is `false`: this answers "is this the local machine",
 * not "is this non-public", which {@link isNonPublicAddress} answers.
 */
export function isLoopbackHost(name: string): boolean {
  const host = name.toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (isIP(host) === 4) {
    const octets = parseIPv4(host)
    return octets !== undefined && octets[0] === 127
  }
  if (isIP(host) === 6) {
    const groups = expandIPv6(host)
    if (groups === undefined) return false
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return true
    // An IPv4-mapped loopback: ::ffff:127.x.x.x
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return g6 >> 8 === 127
    return false
  }
  return false
}

function parseIPv4(address: string): number[] | undefined {
  const parts = address.split('.')
  if (parts.length !== 4) return undefined
  const numbers: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const value = Number(part)
    if (value > 255) return undefined
    numbers.push(value)
  }
  return numbers
}

/** The 16-bit groups of an IPv6 address, or `undefined` when it does not parse. Handles `::`, a zone id and `a.b.c.d`. */
function expandIPv6(address: string): number[] | undefined {
  let text = address.toLowerCase()
  const zone = text.indexOf('%')
  if (zone !== -1) text = text.slice(0, zone)
  const dotted = text.lastIndexOf('.')
  if (dotted !== -1) {
    const colon = text.lastIndexOf(':')
    const v4 = parseIPv4(text.slice(colon + 1))
    if (v4 === undefined) return undefined
    const [a = 0, b = 0, c = 0, d = 0] = v4
    text = `${text.slice(0, colon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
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

const ipv4FromGroups = (high: number, low: number): string => `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`

/** True for a private, loopback, link-local, CGNAT, multicast, reserved or otherwise non-public IPv4 address. */
export function isNonPublicIPv4(address: string): boolean {
  const octets = parseIPv4(address)
  if (octets === undefined) return true
  const [a = 0, b = 0] = octets
  if (a === 0) return true // 0.0.0.0/8 "this network"
  if (a === 10) return true // private
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true // loopback
  if (a === 169 && b === 254) return true // link-local, including 169.254.169.254 metadata
  if (a === 172 && b >= 16 && b <= 31) return true // private
  if (a === 192 && b === 0) return true // 192.0.0.0/24 IETF protocol assignments and 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true // private
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51) return true // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0) return true // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true // multicast, reserved and broadcast
  return false
}

/** True for a non-public IPv6 address, including every form that embeds a non-public IPv4 address. */
export function isNonPublicIPv6(address: string): boolean {
  const groups = expandIPv6(address)
  if (groups === undefined) return true
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups
  const firstFiveZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
  if (firstFiveZero && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true // :: and ::1
  if (firstFiveZero && g5 === 0xffff) return isNonPublicIPv4(ipv4FromGroups(g6, g7)) // ::ffff:a.b.c.d
  if (firstFiveZero && g5 === 0) return isNonPublicIPv4(ipv4FromGroups(g6, g7)) // deprecated IPv4-compatible ::a.b.c.d
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return isNonPublicIPv4(ipv4FromGroups(g6, g7)) // ::ffff:0:a.b.c.d IPv4-translated
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return isNonPublicIPv4(ipv4FromGroups(g6, g7)) // 64:ff9b::/96 NAT64
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return isNonPublicIPv4(ipv4FromGroups(g6, g7)) // 64:ff9b:1::/48 local-use NAT64
  if (g0 === 0x2002) return isNonPublicIPv4(ipv4FromGroups(g1, g2)) // 6to4
  if (g0 === 0x2001 && g1 === 0) return true // Teredo
  if (g0 === 0x2001 && g1 === 0xdb8) return true // 2001:db8::/32 documentation
  if ((g0 & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
  if ((g0 & 0xffc0) === 0xfe80) return true // fe80::/10 link local
  if ((g0 & 0xff00) === 0xff00) return true // ff00::/8 multicast
  return false
}

/**
 * The SSRF check: `true` when a connection to this literal address must be refused. A value that is not an IP
 * address is refused too, so a caller can pass a hostname and get the safe answer.
 */
export function isNonPublicAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return isNonPublicIPv4(address)
  if (family === 6) return isNonPublicIPv6(address)
  return true
}

/**
 * A matcher for an address list: `true` when the address falls inside one of the CIDR ranges, or equals a literal.
 * An address and a range of different families never match, and a malformed range is skipped rather than throwing,
 * so a bad entry in a configuration file disables only that entry.
 */
export function createAddressMatcher(ranges: readonly string[]): (address: string) => boolean {
  const parsed = ranges.map((range) => {
    const slash = range.indexOf('/')
    const base = (slash === -1 ? range : range.slice(0, slash)).trim()
    const bits = slash === -1 ? undefined : Number(range.slice(slash + 1))
    return { base, bits, family: isIP(base) }
  })
  return (address: string): boolean => {
    const family = isIP(address)
    if (family === 0) return false
    for (const { base, bits, family: baseFamily } of parsed) {
      if (baseFamily !== family || baseFamily === 0) continue
      if (family === 4) {
        const left = parseIPv4(base)
        const right = parseIPv4(address)
        if (left === undefined || right === undefined) continue
        if (bits === undefined) {
          if (ipv4ToNumber(left) === ipv4ToNumber(right)) return true
          continue
        }
        if (!Number.isInteger(bits) || bits < 0 || bits > 32) continue
        const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
        if (((ipv4ToNumber(left) & mask) >>> 0) === ((ipv4ToNumber(right) & mask) >>> 0)) return true
        continue
      }
      const left = expandIPv6(base)
      const right = expandIPv6(address)
      if (left === undefined || right === undefined) continue
      if (bits === undefined) {
        if (compareIPv6(left, right) === 0) return true
        continue
      }
      if (!Number.isInteger(bits) || bits < 0 || bits > 128) continue
      if (prefixMatches(left, right, bits)) return true
    }
    return false
  }
}

/** Whether the first `bits` bits of two 16-bit-group addresses are equal. */
function prefixMatches(left: readonly number[], right: readonly number[], bits: number): boolean {
  let remaining = bits
  for (let index = 0; index < 8; index++) {
    if (remaining <= 0) return true
    const width = Math.min(16, remaining)
    const mask = width === 16 ? 0xffff : (0xffff << (16 - width)) & 0xffff
    if ((left[index]! & mask) !== (right[index]! & mask)) return false
    remaining -= width
  }
  return true
}

const ipv4ToNumber = (octets: readonly number[]): number => ((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0

function compareIPv6(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < 8; index++) {
    if (a[index]! !== b[index]!) return a[index]! < b[index]! ? -1 : 1
  }
  return 0
}
