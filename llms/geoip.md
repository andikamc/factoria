# @factoria-js/geoip

- **Version**: `1.1.0`
- **Directory**: `packages/geoip`
- **Description**: Factoria GeoIP: reads MaxMind DB (.mmdb) files to look up country and city by IP

## README

# @factoria-js/geoip

Reads MaxMind DB (`.mmdb`) files in pure TypeScript and looks up the country and city of an IP address. It follows the [MaxMind DB format 2.0](https://maxmind.github.io/MaxMind-DB/) and needs no native add-on.

## Install

```sh
pnpm add @factoria-js/geoip
```

## Usage

Open the database once when the process starts, then reuse the reader. The file is read into memory a single time.

```ts
import { openGeoIp } from '@factoria-js/geoip'

const geo = await openGeoIp('/var/lib/geoip/GeoLite2-City.mmdb')

const city = geo.city('8.8.8.8', { locale: 'en' })
console.log(city?.name, city?.country?.isoCode)
```

A country database gives only `country`; `city()` returns the same shape with the city fields left `undefined`.

### Middleware

`geoIp` sets `ctx.state.geo` to the city of the client IP for each request. When the client IP is unknown, `ctx.state.geo` is `undefined`.

<!-- no-test -->
```ts
import { geoIp, openGeoIp } from '@factoria-js/geoip'

const geo = await openGeoIp('/var/lib/geoip/GeoLite2-City.mmdb')
const withGeo = geoIp(geo, { locale: 'de' })

// Use `withGeo` in the middleware chain: it reads `ctx.clientIp` and writes `ctx.state.geo`.
```

### Reading a database that is already in memory

`readGeoIp` takes a buffer instead of a path. Tests use it with a small database built in memory.

```ts
import { readGeoIp } from '@factoria-js/geoip'
import { readFile } from '@factoria-js/support/fs/promises'

const geo = readGeoIp(await readFile('/var/lib/geoip/GeoLite2-Country.mmdb'))
console.log(geo.metadata.databaseType, geo.country('1.1.1.1')?.isoCode)
```

## API

| Export | Purpose |
| --- | --- |
| `openGeoIp(path)` | Reads a `.mmdb` file and returns a `GeoIpReader`. Throws `FCT_E161` when it cannot be read or is malformed. |
| `readGeoIp(data)` | The same for a `Uint8Array` already in memory. |
| `geoIp(reader, options?)` | Middleware that sets `ctx.state.geo` from the client IP. |

A `GeoIpReader` has:

- `metadata`: the database type, IP version, node count, record size, build date, languages and description.
- `lookup(ip)`: the raw record as a `MmdbRecord`, or `undefined` when the address is not in the database or is not an IP address.
- `country(ip, options?)`: a `GeoPlace` (`isoCode`, `name`) or `undefined`.
- `city(ip, options?)`: a `GeoCity` with `name`, `postalCode`, `timeZone`, `latitude`, `longitude`, `country` and `subdivisions`.

`options.locale` picks the language of the names (default `en`). A name missing in that locale is `undefined`.

An IPv6 address in an IPv4 database is never found. An IPv4 address in an IPv6 database is found through the IPv4-mapped subtree.

## Security

- The package does not download or update databases. Fetch them with MaxMind's [`geoipupdate`](https://github.com/maxmind/geoipupdate), which needs your account ID and license key. Keep those in the environment or a secret store, never in the source.
- A malformed file throws `FCT_E161`. The reader checks every read against the data section, rejects pointers to pointers, and stops pointer loops, so a corrupted or hostile file fails the lookup instead of crashing the process.
- Give the reader only IP addresses taken from the connection or a trusted proxy header. A client-supplied `X-Forwarded-For` value is not trustworthy unless your proxy sets it.

## License

The GeoLite2 databases are licensed by MaxMind under CC BY-SA 4.0 and require a free MaxMind account to download. Check the license terms before you redistribute a database or a derivative of it. This package contains no MaxMind data.

## Public entry point

`packages/geoip/src/index.ts`

```ts
/**
 * `@factoria-js/geoip`: reads MaxMind DB (`.mmdb`) files in pure TypeScript and looks up countries and cities by IP.
 * The format is MaxMind DB version 2.0: https://maxmind.github.io/MaxMind-DB/
 */
import { readFile } from '@factoria-js/support/fs/promises'
import { isIPv4, isIPv6 } from 'node:net'
import { FactoriaError } from '@factoria-js/core'
import { Decoder, invalid, isRecord } from './decoder.ts'
import type { MmdbRecord, MmdbValue } from './decoder.ts'

export type { MmdbRecord, MmdbValue } from './decoder.ts'

/** Marks the start of the metadata section; the last occurrence in the file is the real one. */
const MARKER = Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1')
/** Largest metadata section, marker included, allowed by the format. */
const MAX_METADATA = 128 * 1024
/** Zero bytes between the search tree and the data section. */
const SEPARATOR = 16
const DEFAULT_LOCALE = 'en'

/** The metadata of a database, read when it is opened. */
export interface GeoIpMetadata {
  /** Structure of the records, for example `GeoIP2-City` or `GeoLite2-Country`. */
  readonly databaseType: string
  /** `4` for an IPv4 database, `6` for an IPv6 database (which also holds IPv4 under `::/96`). */
  readonly ipVersion: number
  /** Nodes in the search tree. */
  readonly nodeCount: number
  /** Bits per search-tree record: 24, 28 or 32. */
  readonly recordSize: number
  /** When the database was built. */
  readonly buildDate: Date
  /** Locale codes the records may be localised into. */
  readonly languages: readonly string[]
  /** Description of the database per language code. */
  readonly description: Readonly<Record<string, string>>
  /** Version of the binary format; this reader accepts major version 2. */
  readonly binaryFormat: { readonly major: number; readonly minor: number }
}

/** A country or other named place: its ISO code and its name in the requested locale. */
export interface GeoPlace {
  /** ISO 3166 code, when the database has one. */
  readonly isoCode: string | undefined
  /** The name in the requested locale, or `undefined` when the database has none for it. */
  readonly name: string | undefined
}

/** A city lookup result. Fields are `undefined` when the database does not hold them. */
export interface GeoCity {
  readonly name: string | undefined
  readonly postalCode: string | undefined
  readonly timeZone: string | undefined
  readonly latitude: number | undefined
  readonly longitude: number | undefined
  readonly country: GeoPlace | undefined
  /** The subdivisions (states, provinces) from the most specific to the least. */
  readonly subdivisions: readonly GeoPlace[]
}

/** Options of the lookups that return names. */
export interface GeoIpOptions {
  /** Locale of the returned names, such as `en`, `de` or `pt-BR`. Default `en`. */
  readonly locale?: string
}

/** An open database. Lookups are synchronous and read the file that was loaded into memory. */
export interface GeoIpReader {
  /** The metadata read from the file. */
  readonly metadata: GeoIpMetadata
  /**
   * The raw record for `ip`, or `undefined` when the address is not in the database or is not an IP address.
   * An IPv6 address in an IPv4 database is never found. Throws `FCT_E161` when the record is malformed.
   */
  lookup(ip: string): MmdbRecord | undefined
  /** The country of `ip`, or `undefined` when the record has no country. */
  country(ip: string, options?: GeoIpOptions): GeoPlace | undefined
  /** The city of `ip` (a country database gives only `country`), or `undefined` when `ip` is not found. */
  city(ip: string, options?: GeoIpOptions): GeoCity | undefined
}

/** The part of a request context that `geoIp` reads and writes. */
export interface GeoIpContext {
  readonly clientIp: string | undefined
  state: Record<string, unknown>
}

/**
 * Opens a `.mmdb` file. The file is read once into memory. Throws `FCT_E161` when it cannot be read or is malformed.
 * Keep the returned reader for the life of the process; the file is not read again.
 */
export async function openGeoIp(path: string): Promise<GeoIpReader> {
  let data: Buffer
  try {
    data = await readFile(path)
  } catch (cause) {
    throw new FactoriaError('FCT_E161', `Invalid GeoIP database: ${path} could not be read.`, { cause, meta: { path } })
  }
  return readGeoIp(data)
}

/** Reads a database already in memory, such as a buffer built in a test. Throws `FCT_E161` when it is malformed. */
export function readGeoIp(data: Uint8Array): GeoIpReader {
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  const marker = buf.lastIndexOf(MARKER)
  if (marker === -1 || buf.length - marker > MAX_METADATA) invalid('no metadata section was found')
  const metaStart = marker + MARKER.length
  const metadata = readMetadata(new Decoder(buf, metaStart, buf.length).decode(metaStart).value)

  const { nodeCount, recordSize } = metadata
  const nodeBytes = (recordSize * 2) / 8
  const treeBytes = nodeBytes * nodeCount
  const dataStart = treeBytes + SEPARATOR
  if (dataStart > marker) invalid('the search tree is larger than the file')

  const side = (node: number, bit: 0 | 1): number => {
    const o = node * nodeBytes
    if (recordSize === 24) {
      const p = o + bit * 3
      return (buf[p]! << 16) | (buf[p + 1]! << 8) | buf[p + 2]!
    }
    if (recordSize === 32) return buf.readUInt32BE(o + bit * 4)
    if (bit === 0) return ((buf[o + 3]! & 0xf0) << 20) | (buf[o]! << 16) | (buf[o + 1]! << 8) | buf[o + 2]!
    return ((buf[o + 3]! & 0x0f) << 24) | (buf[o + 4]! << 16) | (buf[o + 5]! << 8) | buf[o + 6]!
  }

  /** The record a walk of `bits` ends at: a node below `nodeCount`, a data offset above it, or `undefined` when empty. */
  const locate = (bits: Uint8Array): number | undefined => {
    let node = 0
    for (let bit = 0; bit < bits.length * 8; bit++) {
      const next = side(node, (((bits[bit >> 3]! >> (7 - (bit & 7))) & 1) as 0 | 1))
      if (next === nodeCount) return undefined
      if (next > nodeCount) return next
      node = next
    }
    return invalid('the search tree ends before a data record')
  }

  const reader: GeoIpReader = {
    metadata,
    lookup(ip) {
      const bytes = addressBytes(ip)
      if (bytes === undefined) return undefined
      if (metadata.ipVersion === 4 && bytes.length === 16) return undefined
      const bits = metadata.ipVersion === 6 && bytes.length === 4 ? mappedIPv4(bytes) : bytes
      const found = locate(bits)
      if (found === undefined) return undefined
      if (found < nodeCount + SEPARATOR) invalid('a search-tree record points into the tree')
      const value = new Decoder(buf, dataStart, marker).decode(treeBytes + found - nodeCount).value
      if (!isRecord(value)) invalid('a record is not a map')
      return value
    },
    country(ip, options = {}) {
      const record = reader.lookup(ip)
      return record === undefined ? undefined : placeOf(record['country'], options.locale ?? DEFAULT_LOCALE)
    },
    city(ip, options = {}) {
      const record = reader.lookup(ip)
      return record === undefined ? undefined : cityOf(record, options.locale ?? DEFAULT_LOCALE)
    },
  }
  return reader
}

/** Middleware that sets `ctx.state.geo` to the city of the client IP (see `GeoIpReader.city`). */
export function geoIp(reader: GeoIpReader, options: GeoIpOptions = {}): (ctx: GeoIpContext, next: () => Response | Promise<Response>) => Promise<Response> {
  return async (ctx, next) => {
    ctx.state['geo'] = ctx.clientIp === undefined ? undefined : reader.city(ctx.clientIp, options)
    return next()
  }
}

function integerField(map: MmdbRecord, key: string): number {
  const value = map[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(`metadata ${key} is missing or not an unsigned integer`)
  return value
}

function stringField(map: MmdbRecord, key: string): string {
  const value = map[key]
  if (typeof value !== 'string') invalid(`metadata ${key} is missing or not a string`)
  return value
}

function readMetadata(value: MmdbValue): GeoIpMetadata {
  if (!isRecord(value)) invalid('the metadata is not a map')
  const recordSize = integerField(value, 'record_size')
  if (recordSize !== 24 && recordSize !== 28 && recordSize !== 32) invalid(`record_size ${recordSize} is not 24, 28 or 32`)
  const ipVersion = integerField(value, 'ip_version')
  if (ipVersion !== 4 && ipVersion !== 6) invalid(`ip_version ${ipVersion} is not 4 or 6`)
  const major = integerField(value, 'binary_format_major_version')
  if (major !== 2) invalid(`binary format major version ${major} is not 2`)
  const languages = value['languages'] ?? []
  if (!Array.isArray(languages) || !languages.every((language) => typeof language === 'string')) invalid('metadata languages is not a list of strings')
  const description = value['description'] ?? {}
  if (!isRecord(description) || !Object.values(description).every((text) => typeof text === 'string')) invalid('metadata description is not a map of strings')
  return {
    databaseType: stringField(value, 'database_type'),
    ipVersion,
    nodeCount: integerField(value, 'node_count'),
    recordSize,
    buildDate: new Date(integerField(value, 'build_epoch') * 1000),
    languages: languages as readonly string[],
    description: description as Readonly<Record<string, string>>,
    binaryFormat: { major, minor: integerField(value, 'binary_format_minor_version') },
  }
}

function nameIn(value: MmdbValue | undefined, locale: string): string | undefined {
  if (!isRecord(value) || !isRecord(value['names'])) return undefined
  const name = value['names'][locale]
  return typeof name === 'string' ? name : undefined
}

function textOf(value: MmdbValue | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function numberOf(value: MmdbValue | undefined): number | undefined {
  return typeof value === 'number' ? value : undefined
}

function placeOf(value: MmdbValue | undefined, locale: string): GeoPlace | undefined {
  if (!isRecord(value)) return undefined
  return { isoCode: textOf(value['iso_code']), name: nameIn(value, locale) }
}

function cityOf(record: MmdbRecord, locale: string): GeoCity {
  const location = isRecord(record['location']) ? record['location'] : undefined
  const postal = isRecord(record['postal']) ? record['postal'] : undefined
  const subdivisions = Array.isArray(record['subdivisions']) ? record['subdivisions'] : []
  return {
    name: nameIn(record['city'], locale),
    postalCode: textOf(postal?.['code']),
    timeZone: textOf(location?.['time_zone']),
    latitude: numberOf(location?.['latitude']),
    longitude: numberOf(location?.['longitude']),
    country: placeOf(record['country'], locale),
    subdivisions: subdivisions.flatMap((entry) => {
      const place = placeOf(entry, locale)
      return place === undefined ? [] : [place]
    }),
  }
}

/** The 4 or 16 bytes of an IP address, or `undefined` when the text is not an IP address. */
function addressBytes(ip: string): Uint8Array | undefined {
  if (isIPv4(ip)) return Uint8Array.from(ip.split('.'), Number)
  if (isIPv6(ip.split('%')[0]!)) return ipv6Bytes(ip)
  return undefined
}

/** `::a.b.c.d`, the form under which an IPv4 address is stored in an IPv6 database. */
function mappedIPv4(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(16)
  out.set(bytes, 12)
  return out
}

function groupsOf(part: string | undefined): string[] {
  return part === undefined || part === '' ? [] : part.split(':')
}

function ipv6Bytes(text: string): Uint8Array {
  const bare = text.split('%')[0]!
  let address = bare
  if (bare.includes('.')) {
    const cut = bare.lastIndexOf(':') + 1
    const v4 = bare.slice(cut).split('.').map(Number)
    address = `${bare.slice(0, cut)}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`
  }
  const parts = address.split('::')
  const head = groupsOf(parts[0])
  const tail = groupsOf(parts[1])
  const fill = parts.length === 2 ? 8 - head.length - tail.length : 0
  const all = [...head, ...Array<string>(fill).fill('0'), ...tail]
  const out = new Uint8Array(16)
  all.forEach((group, index) => {
    const value = Number.parseInt(group, 16)
    out[index * 2] = value >> 8
    out[index * 2 + 1] = value & 0xff
  })
  return out
}
```
