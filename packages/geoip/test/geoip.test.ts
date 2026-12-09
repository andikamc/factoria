import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { geoIp, readGeoIp } from '../src/index.ts'
import { buildMmdb, ipv4Bits, ipv6Bits } from './mmdb-writer.ts'

const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected

const countryDb = () =>
  buildMmdb({
    ipVersion: 6,
    databaseType: 'GeoLite2-Country',
    entries: [
      { bits: ipv4Bits('10.0.0.0').slice(0, 8), value: { country: { iso_code: 'XX', names: { en: 'Xanadu' } } } },
      { bits: `${'0'.repeat(96)}${ipv4Bits('192.0.2.0').slice(0, 24)}`, value: { country: { iso_code: 'DE', names: { en: 'Germany', de: 'Deutschland' } } } },
      { bits: `${'0'.repeat(96)}${ipv4Bits('8.8.8.0').slice(0, 24)}`, value: { country: { iso_code: 'US', names: { en: 'United States' } } } },
      { bits: ipv6Bits('2001:0db8:0000:0000:0000:0000:0000:0000').slice(0, 32), value: { country: { iso_code: 'NL', names: { en: 'Netherlands' } } } },
    ],
  })

describe('openGeoIp / readGeoIp', () => {
  it('reads the metadata', () => {
    const db = readGeoIp(countryDb())
    assert.equal(db.metadata.databaseType, 'GeoLite2-Country')
    assert.equal(db.metadata.ipVersion, 6)
    assert.equal(db.metadata.recordSize, 24)
    assert.equal(db.metadata.binaryFormat.major, 2)
    assert.equal(db.metadata.buildDate.getTime(), 1_700_000_000_000)
    assert.deepEqual(db.metadata.languages, ['en'])
    assert.deepEqual({ ...db.metadata.description }, { en: 'Test database' })
  })

  it('rejects a file with no metadata marker', () => {
    assert.throws(() => readGeoIp(Buffer.from('not a database')), code('FCT_E161'))
  })

  it('rejects metadata that is missing a required key', () => {
    const data = buildMmdb({ ipVersion: 4, entries: [], omitMetadata: ['node_count'] })
    assert.throws(() => readGeoIp(data), code('FCT_E161'))
  })

  it('rejects an unsupported record size and binary format version', () => {
    const base = { ipVersion: 4 as const, entries: [] }
    assert.throws(() => readGeoIp(buildMmdb({ ...base, rawMetadata: { node_count: { tag: 'u32', value: 0 } } })), code('FCT_E161'))
    const wrongMajor = buildMmdb({ ipVersion: 4, entries: [], rawMetadata: { node_count: { tag: 'u32', value: 0 }, record_size: { tag: 'u16', value: 24 }, ip_version: { tag: 'u16', value: 4 }, database_type: 'x', binary_format_major_version: { tag: 'u16', value: 3 }, binary_format_minor_version: { tag: 'u16', value: 0 }, build_epoch: { tag: 'u64', value: 0 }, description: {} } })
    assert.throws(() => readGeoIp(wrongMajor), code('FCT_E161'))
  })

  it('rejects a truncated file without crashing', () => {
    const full = countryDb()
    for (const length of [0, 10, 100, full.length >> 1, full.length - 20]) {
      assert.throws(() => readGeoIp(full.subarray(0, length)), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E161')
    }
  })
})

describe('lookup', () => {
  it('finds IPv4 addresses through the IPv4-in-IPv6 subtree', () => {
    const db = readGeoIp(countryDb())
    assert.equal(db.country('8.8.8.8')?.isoCode, 'US')
    assert.equal(db.country('8.8.8.8')?.name, 'United States')
  })

  it('returns undefined for an address that is not in the database', () => {
    const db = readGeoIp(countryDb())
    assert.equal(db.lookup('203.0.113.9'), undefined)
    assert.equal(db.country('203.0.113.9'), undefined)
  })

  it('finds IPv6 addresses', () => {
    const db = readGeoIp(countryDb())
    assert.equal(db.country('2001:db8::1')?.isoCode, 'NL')
    assert.equal(db.country('2001:db9::1'), undefined)
  })

  it('returns undefined for text that is not an IP address', () => {
    const db = readGeoIp(countryDb())
    assert.equal(db.lookup('not-an-ip'), undefined)
    assert.equal(db.lookup('1.2.3'), undefined)
  })

  it('follows pointers into the data section and localises names', () => {
    const db = readGeoIp(countryDb())
    assert.equal(db.country('192.0.2.7', { locale: 'de' })?.name, 'Deutschland')
    assert.equal(db.country('192.0.2.7', { locale: 'fr' })?.name, undefined)
  })

  it('decodes nested maps, arrays and every scalar type', () => {
    const value = {
      names: { en: 'Full' },
      list: [1, 'two', true],
      tags: { nested: { deep: 'yes' } },
      u16: { tag: 'u16', value: 65535 },
      u32: { tag: 'u32', value: 4_000_000_000 },
      u64: { tag: 'u64', value: 9_007_199_254_740_993n },
      u128: { tag: 'u128', value: 2n ** 100n },
      i32: { tag: 'i32', value: -5 },
      f64: { tag: 'f64', value: 1.5 },
      f32: { tag: 'f32', value: 0.25 },
      bytes: { tag: 'bytes', value: new Uint8Array([1, 2, 3]) },
      flag: false,
    }
    const db = readGeoIp(buildMmdb({ ipVersion: 4, entries: [{ bits: ipv4Bits('10.0.0.0').slice(0, 8), value }] }))
    const record = db.lookup('10.1.2.3')!
    assert.deepEqual(record['list'], [1, 'two', true])
    assert.deepEqual(JSON.parse(JSON.stringify(record['tags'])), { nested: { deep: 'yes' } })
    assert.equal(record['u16'], 65535)
    assert.equal(record['u32'], 4_000_000_000)
    assert.equal(record['u64'], 9_007_199_254_740_993n)
    assert.equal(record['u128'], 2n ** 100n)
    assert.equal(record['i32'], -5)
    assert.equal(record['f64'], 1.5)
    assert.equal(record['f32'], 0.25)
    assert.deepEqual(record['bytes'], new Uint8Array([1, 2, 3]))
    assert.equal(record['flag'], false)
    assert.equal(Object.getPrototypeOf(record), null)
  })

  it('resolves a pointer that refers to a shared value', () => {
    const db = readGeoIp(
      buildMmdb({
        ipVersion: 4,
        extras: [{ names: { en: 'Shared City' } }],
        entries: [
          { bits: ipv4Bits('10.0.0.0').slice(0, 8), value: { city: { tag: 'ptr', to: 0 } } },
          { bits: ipv4Bits('11.0.0.0').slice(0, 8), value: { city: { tag: 'ptr', to: 0 } } },
        ],
      }),
    )
    assert.equal(db.city('10.0.0.1')?.name, 'Shared City')
    assert.equal(db.city('11.0.0.1')?.name, 'Shared City')
  })

  it('supports 28 and 32 bit records', () => {
    for (const recordSize of [28, 32] as const) {
      const db = readGeoIp(buildMmdb({ ipVersion: 4, recordSize, entries: [{ bits: ipv4Bits('10.0.0.0').slice(0, 8), value: { country: { iso_code: 'AA' } } }] }))
      assert.equal(db.metadata.recordSize, recordSize)
      assert.equal(db.country('10.9.9.9')?.isoCode, 'AA')
      assert.equal(db.country('11.9.9.9'), undefined)
    }
  })

  it('rejects a corrupted data section without crashing', () => {
    const good = buildMmdb({ ipVersion: 4, entries: [{ bits: ipv4Bits('10.0.0.0').slice(0, 8), value: { names: { en: 'a' } } }] })
    let rejected = 0
    for (let i = 0; i < good.length; i++) {
      const bad = Buffer.from(good)
      bad[i] = (bad[i]! ^ 0xff) & 0xff
      try {
        const db = readGeoIp(bad)
        db.lookup('10.0.0.1')
      } catch (error) {
        assert.ok(isFactoriaError(error) ? error.code === 'FCT_E161' : false, `unexpected error at byte ${i}: ${String(error)}`)
        rejected += 1
      }
    }
    assert.ok(rejected > 0)
  })

  it('rejects a pointer loop instead of recursing forever', () => {
    const db = readGeoIp(
      buildMmdb({
        ipVersion: 4,
        extras: [{ tag: 'ptr', to: 0 }],
        entries: [{ bits: ipv4Bits('10.0.0.0').slice(0, 8), value: { tag: 'ptr', to: 0 } }],
      }),
    )
    assert.throws(() => db.lookup('10.0.0.1'), code('FCT_E161'))
  })
})

describe('city and geoIp middleware', () => {
  it('returns city, subdivisions and location', () => {
    const db = readGeoIp(
      buildMmdb({
        ipVersion: 4,
        databaseType: 'GeoIP2-City',
        entries: [
          {
            bits: ipv4Bits('10.0.0.0').slice(0, 8),
            value: {
              city: { names: { en: 'Berlin' } },
              postal: { code: '10115' },
              location: { latitude: 52.52, longitude: 13.405, time_zone: 'Europe/Berlin' },
              country: { iso_code: 'DE', names: { en: 'Germany' } },
              subdivisions: [{ iso_code: 'BE', names: { en: 'Berlin' } }],
            },
          },
        ],
      }),
    )
    const city = db.city('10.0.0.5')!
    assert.equal(city.name, 'Berlin')
    assert.equal(city.postalCode, '10115')
    assert.equal(city.timeZone, 'Europe/Berlin')
    assert.equal(city.latitude, 52.52)
    assert.equal(city.longitude, 13.405)
    assert.deepEqual(city.country, { isoCode: 'DE', name: 'Germany' })
    assert.deepEqual(city.subdivisions, [{ isoCode: 'BE', name: 'Berlin' }])
    assert.equal(db.city('11.0.0.5'), undefined)
  })

  it('sets ctx.state.geo from the client IP', async () => {
    const db = readGeoIp(countryDb())
    const middleware = geoIp(db)
    const ctx = { clientIp: '8.8.8.8', state: {} as Record<string, unknown> }
    const response = await middleware(ctx, () => new Response('ok'))
    assert.equal(await response.text(), 'ok')
    const geo = ctx.state['geo'] as { country?: { isoCode?: string } } | undefined
    assert.equal(geo?.country?.isoCode, 'US')
  })

  it('leaves ctx.state.geo unset when the client IP is unknown', async () => {
    const db = readGeoIp(countryDb())
    const ctx = { clientIp: undefined, state: {} as Record<string, unknown> }
    await geoIp(db)(ctx, () => new Response('ok'))
    assert.equal(ctx.state['geo'], undefined)
  })
})
