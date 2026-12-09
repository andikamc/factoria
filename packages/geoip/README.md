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
