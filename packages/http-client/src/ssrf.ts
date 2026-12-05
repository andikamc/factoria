import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { FactoriaError } from '@factoria-js/core'
import type { HostResolver, ResolvedAddress } from './contracts.ts'

/** Default resolver: every A/AAAA record of the host, via `node:dns/promises`. */
export const defaultResolver: HostResolver = async (hostname) => {
  const records = await lookup(hostname, { all: true, verbatim: true })
  return records.map((record) => ({ address: record.address, family: record.family === 6 ? 6 : 4 }))
}

function formatSanitizedUrl(parsed: URL): string {
  if (parsed.origin !== 'null') return `${parsed.origin}${parsed.pathname}`
  return parsed.host !== '' || parsed.protocol === 'file:' ? `${parsed.protocol}//${parsed.host}${parsed.pathname}` : `${parsed.protocol}${parsed.pathname}`
}

/** Strips userinfo, query string, and fragment from a URL so secrets like `?sig=…` never leak into error metadata or logs. */
export function sanitizeUrl(input: URL | string): string {
  if (input instanceof URL) return formatSanitizedUrl(input)
  try {
    return formatSanitizedUrl(new URL(input))
  } catch {
    return input.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@?#]+@/i, '$1').split(/[?#]/, 1)[0] ?? input
  }
}

function refuse(url: string, reason: string): never {
  throw new FactoriaError('FCT_E106', `Outbound request refused: ${reason}.`, { meta: { url: sanitizeUrl(url), reason } })
}

function parseIPv4(address: string): number[] | undefined {
  const parts = address.split('.')
  if (parts.length !== 4) return undefined
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN))
  return octets.every((octet) => octet >= 0 && octet <= 255) ? octets : undefined
}

/** True for loopback, private, CGNAT, link-local, multicast, reserved and unspecified IPv4 addresses. */
export function isForbiddenIPv4(address: string): boolean {
  const octets = parseIPv4(address)
  if (octets === undefined) return true
  const [a = 0, b = 0, c = 0] = octets
  return (
    a === 0 || // 0.0.0.0/8 "this network"
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 CGNAT
    (a === 169 && b === 254) || // link-local, includes the 169.254.169.254 metadata service
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24 IETF protocol assignments
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    a >= 224 // multicast, reserved, broadcast
  )
}

/** Expands an IPv6 literal into eight 16-bit groups. Embedded dotted IPv4 tails are converted. */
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

/** True for loopback, unique-local, link-local, multicast, unspecified IPv6 and IPv6 forms that embed a forbidden IPv4. */
export function isForbiddenIPv6(address: string): boolean {
  const g = expandIPv6(address)
  if (g === undefined) return true
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g
  const firstFiveZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
  if (firstFiveZero && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true // :: and ::1
  if (firstFiveZero && g5 === 0xffff) return isForbiddenIPv4(ipv4FromGroups(g6, g7)) // ::ffff:a.b.c.d
  if (firstFiveZero && g5 === 0) return isForbiddenIPv4(ipv4FromGroups(g6, g7)) // deprecated IPv4-compatible ::a.b.c.d
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return isForbiddenIPv4(ipv4FromGroups(g6, g7)) // ::ffff:0:a.b.c.d IPv4-translated
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return isForbiddenIPv4(ipv4FromGroups(g6, g7)) // 64:ff9b::/96 NAT64
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return isForbiddenIPv4(ipv4FromGroups(g6, g7)) // 64:ff9b:1::/48 local-use NAT64
  if (g0 === 0x2002) return isForbiddenIPv4(ipv4FromGroups(g1, g2)) // 6to4
  if (g0 === 0x2001 && g1 === 0) return true // Teredo
  if (g0 === 0x2001 && g1 === 0xdb8) return true // 2001:db8::/32 documentation
  if ((g0 & 0xfe00) === 0xfc00) return true // fc00::/7
  if ((g0 & 0xffc0) === 0xfe80) return true // fe80::/10
  if ((g0 & 0xff00) === 0xff00) return true // ff00::/8
  return false
}

/** True when the literal IP address must never be contacted on behalf of a user. */
export function isForbiddenAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return isForbiddenIPv4(address)
  if (family === 6) return isForbiddenIPv6(address)
  return true
}

const stripBrackets = (hostname: string): string => (hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname)

/**
 * Syntactic checks that need no DNS: scheme, embedded credentials and literal IP hosts.
 * Returns the literal address when the host is one.
 */
export function assertUserUrlShape(url: URL): ResolvedAddress | undefined {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') refuse(url.href, `scheme "${url.protocol}" is not allowed`)
  if (url.username !== '' || url.password !== '') refuse(url.href, 'credentials in the URL are not allowed')
  const host = stripBrackets(url.hostname)
  if (host === '') refuse(url.href, 'the URL has no host')
  const family = isIP(host)
  if (family === 0) return undefined
  if (isForbiddenAddress(host)) refuse(url.href, `address ${host} is not a public address`)
  return { address: host, family: family === 6 ? 6 : 4 }
}

/**
 * Vets a user-supplied URL and returns the address the connection must be pinned to.
 * Every address the name resolves to has to be public, so a mixed answer is refused too.
 */
export async function vetUserUrl(url: URL, resolver: HostResolver = defaultResolver): Promise<ResolvedAddress> {
  const literal = assertUserUrlShape(url)
  if (literal !== undefined) return literal
  const host = stripBrackets(url.hostname)
  let addresses: readonly ResolvedAddress[]
  try {
    addresses = await resolver(host)
  } catch (cause) {
    throw new FactoriaError('FCT_E107', `Outbound request failed: could not resolve ${host}.`, { meta: { url: sanitizeUrl(url) }, cause })
  }
  const first = addresses[0]
  if (first === undefined) refuse(url.href, `${host} does not resolve to any address`)
  for (const entry of addresses) {
    if (isForbiddenAddress(entry.address)) refuse(url.href, `${host} resolves to the non-public address ${entry.address}`)
  }
  return first
}
