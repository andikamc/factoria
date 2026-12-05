# @factoria-js/geoip

Reads MaxMind DB (`.mmdb`) files in pure TypeScript and looks up the country and city of an IP address. Format 2.0,
no native add-on.

```ts
import { readGeoIp } from '@factoria-js/geoip'

const bytes = new Uint8Array([0xab, 0xcd, 0xef, 0x4d])
const fails = () => readGeoIp(bytes)
void fails
```

`openGeoIp(path)` reads the file for you. The reader exposes `metadata`, `lookup(ip)`, `country(ip, { locale })` and
`city(ip, { locale })`. A name missing in a locale is `undefined`, an IPv4 address is found through the IPv4-mapped
subtree of an IPv6 database, and an IPv6 address in an IPv4 database is never found.

`geoIp(reader, { locale, trustForwardedFor })` is route middleware that puts the city on `ctx.state.geo`.

A malformed file throws `FCT_E148`: every read is bounds-checked, a pointer to a pointer is refused and a pointer
chain stops after 16 hops, so a corrupted or hostile database fails the lookup instead of crashing the process.

Databases are not downloaded or updated here; use MaxMind's own tool with an account ID and licence key kept in the
environment.
