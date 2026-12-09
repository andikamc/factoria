import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isForbiddenAddress } from '../../http-client/src/ssrf.ts'
import { createAddressMatcher, expandIpv6, hostName, isLoopbackHost, isNonPublicAddress, matchHost, parseCidr } from '../src/net.ts'

describe('net: expandIpv6', () => {
  it('expands :: and keeps all eight groups', () => {
    assert.deepEqual(expandIpv6('::1'), [0, 0, 0, 0, 0, 0, 0, 1])
    assert.deepEqual(expandIpv6('2001:db8::'), [0x2001, 0xdb8, 0, 0, 0, 0, 0, 0])
    assert.deepEqual(expandIpv6('fe80:0:0:0:0:0:0:1'), [0xfe80, 0, 0, 0, 0, 0, 0, 1])
  })

  it('converts a dotted IPv4 tail to two groups', () => {
    assert.deepEqual(expandIpv6('::ffff:127.0.0.1'), [0, 0, 0, 0, 0, 0xffff, 0x7f00, 0x1])
  })

  it('is case-insensitive', () => {
    assert.deepEqual(expandIpv6('2001:DB8::AB'), [0x2001, 0xdb8, 0, 0, 0, 0, 0, 0xab])
  })

  it('returns undefined for text that is not an IPv6 address', () => {
    for (const text of ['', '1.2.3.4', '::1::2', '1:2:3:4:5:6:7:8:9', '2001:db8', 'gggg::1', '::1%eth0']) {
      assert.equal(expandIpv6(text), undefined, JSON.stringify(text))
    }
  })
})

describe('net: hostName (parity with ignition and inspector hostName)', () => {
  it('lowercases, strips the port, brackets and one trailing dot', () => {
    assert.equal(hostName('APP.Example.COM.'), 'app.example.com')
    assert.equal(hostName('example.com:8080'), 'example.com')
    assert.equal(hostName('[::1]:3000'), '::1')
    assert.equal(hostName('localhost.'), 'localhost')
    assert.equal(hostName('LOCALHOST'), 'localhost')
  })

  it('canonicalises IPv4 through the WHATWG parser', () => {
    assert.equal(hostName('127.1'), '127.0.0.1')
    assert.equal(hostName('0x7f.1'), '127.0.0.1')
  })

  it('compresses an IPv6 literal and maps an IPv4-mapped one to hex groups', () => {
    assert.equal(hostName('[::FFFF:127.0.0.1]'), '::ffff:7f00:1')
  })

  it('returns "" for values the parser rejects', () => {
    for (const raw of ['', 'a b', '[::1', '1.2.3.4:99999', '::1']) assert.equal(hostName(raw), '', JSON.stringify(raw))
  })

  it('refuses userinfo and path smuggling instead of parsing it', () => {
    assert.equal(hostName('evil.test@localhost'), '')
    assert.equal(hostName('localhost/x'), '')
    assert.equal(hostName('localhost%41'), '')
  })
})

describe('net: matchHost (allowedHosts parity with http kernel hostAllowed)', () => {
  it('matches an exact host, with a port, case-insensitively and with a trailing dot', () => {
    assert.equal(matchHost(hostName('app.example.com'), ['app.example.com']), true)
    assert.equal(matchHost(hostName('app.example.com:8080'), ['app.example.com']), true)
    assert.equal(matchHost(hostName('APP.Example.COM.'), ['app.example.com']), true)
  })

  it('matches a leading-dot entry against the domain and its subdomains, never a look-alike suffix', () => {
    assert.equal(matchHost(hostName('api.example.com'), ['.example.com']), true)
    assert.equal(matchHost(hostName('example.com'), ['.example.com']), true)
    assert.equal(matchHost(hostName('badexample.com'), ['.example.com']), false)
    assert.equal(matchHost(hostName('example.com.attacker.test'), ['.example.com']), false)
  })

  it('rejects an unlisted host', () => {
    assert.equal(matchHost(hostName('attacker.test'), ['app.example.com']), false)
  })

  it('matches an IPv6 literal entry against the bracketed Host, and normalises the entry like a request host', () => {
    assert.equal(matchHost(hostName('[::1]:3333'), ['::1']), true)
    assert.equal(matchHost(hostName('[::2]'), ['::1']), false)
    assert.equal(matchHost(hostName('[::1]:3333'), ['[::1]']), true)
    assert.equal(matchHost(hostName('[::1]:3333'), ['0:0:0:0:0:0:0:1']), true)
    assert.equal(matchHost(hostName('app.example.com'), ['App.Example.com.']), true)
  })

  it('never matches the empty (invalid) name', () => {
    assert.equal(matchHost('', ['']), false)
    assert.equal(matchHost('', ['.example.com']), false)
  })
})

describe('net: isLoopbackHost (parity with ignition and inspector isLoopback)', () => {
  it('accepts localhost, *.localhost, ::1 and 127.0.0.0/8', () => {
    for (const name of ['localhost', 'app.localhost', '::1', '127.0.0.1', '127.255.255.254']) assert.equal(isLoopbackHost(name), true, name)
  })

  it('accepts IPv4-mapped loopback, and refuses a look-alike name or a non-loopback address', () => {
    assert.equal(isLoopbackHost('::ffff:7f00:1'), true)
    assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true)
    for (const name of ['127.evil.test', 'localhost.evil.test', 'dev.test.attacker.test', '192.168.1.10', '::ffff:c0a8:10a', '::2']) {
      assert.equal(isLoopbackHost(name), false, name)
    }
  })
})

describe('net: isNonPublicAddress (union of http-client and database classifiers)', () => {
  it('refuses loopback, private, CGNAT, link-local, unique-local, multicast and unspecified addresses', () => {
    const forbidden = [
      '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '100.64.0.1', '100.127.255.255',
      '169.254.169.254', '0.0.0.0', '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1',
      '::ffff:7f00:1', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '64:ff9b::a00:1', '224.0.0.1', '240.0.0.1', '198.18.0.1',
    ]
    for (const address of forbidden) assert.equal(isNonPublicAddress(address), true, address)
  })

  it('allows public addresses, including the boundaries of the private ranges', () => {
    const allowed = ['93.184.216.34', '8.8.8.8', '172.15.0.1', '172.32.0.1', '100.63.0.1', '2606:4700:4700::1111', '2606:2800:220:1::1', '64:ff9b::5db8:d822', '::ffff:0:5db8:d822']
    for (const address of allowed) assert.equal(isNonPublicAddress(address), false, address)
  })

  it('refuses IPv4-translated ::ffff:0:a.b.c.d, the form the http-client classifier refuses and the database one allows', () => {
    for (const address of ['::ffff:0:7f00:1', '::ffff:0:a9fe:a9fe', '::ffff:0:a00:1']) assert.equal(isNonPublicAddress(address), true, address)
  })

  it('refuses the IPv4-compatible ::a.b.c.d that the database classifier allows', () => {
    for (const address of ['::7f00:1', '::127.0.0.1', '::10.0.0.1']) assert.equal(isNonPublicAddress(address), true, address)
  })

  it('judges NAT64 local-use 64:ff9b:1::/48 by the IPv4 in its last 32 bits, and refuses 64:ff9b:1:1::/48 that the http-client one allows', () => {
    for (const address of ['64:ff9b:1::a9fe:a9fe', '64:ff9b:1::7f00:1', '64:ff9b:1::a00:1', '64:ff9b:1:1::a00:1']) assert.equal(isNonPublicAddress(address), true, address)
    assert.equal(isNonPublicAddress('64:ff9b:1::5db8:d822'), false, 'public 93.184.216.34 stays allowed')
  })

  it('judges 6to4 (2002::/16) and Teredo (2001::/32) addresses', () => {
    assert.equal(isNonPublicAddress('2002:7f00:1::'), true, '6to4 embedding 127.0.0.1')
    assert.equal(isNonPublicAddress('2002:0a00:0001::'), true, '6to4 embedding 10.0.0.1')
    assert.equal(isNonPublicAddress('2002:5db8:d822::'), false, '6to4 embedding a public address')
    assert.equal(isNonPublicAddress('2001:0:4136:e378:8000:63bf:3fff:fdd2'), true, 'Teredo is refused: the client is obfuscated')
  })

  it('refuses the site-local fec0::/10 that the http-client classifier allows', () => {
    assert.equal(isNonPublicAddress('fec0::1'), true)
  })

  it('refuses a zone-scoped address (fe80::1%eth0) as link-local, and any non-IP value', () => {
    assert.equal(isNonPublicAddress('fe80::1%eth0'), true)
    assert.equal(isNonPublicAddress('2606:4700:4700::1111%eth0'), true, 'a zone id is refused even on a public address')
    assert.equal(isNonPublicAddress('example.com'), true)
    assert.equal(isNonPublicAddress(''), true)
  })

  it('agrees with the http-client classifier on a table of addresses it refuses', () => {
    // Every address here is refused by one of the two classifiers; the union must refuse all of them.
    const addresses = [
      '127.0.0.1', '10.0.0.1', '100.64.0.1', '169.254.169.254', '192.0.0.5', '198.18.0.1', '224.0.0.1', '0.0.0.0',
      '::', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:0:7f00:1', '::ffff:0:a9fe:a9fe', '::7f00:1',
      '64:ff9b::a00:1', '64:ff9b:1::a00:1', '64:ff9b:1:1::a00:1', '2002:7f00:1::', '2001:0:4136:e378:8000:63bf:3fff:fdd2',
      'fc00::1', 'fe80::1', 'fec0::1', 'ff02::1',
    ]
    for (const address of addresses) {
      assert.equal(isNonPublicAddress(address), true, address)
      if (!isForbiddenAddress(address)) assert.equal(isNonPublicAddress(address), true, `union refuses what the database one refuses: ${address}`)
    }
  })
})

describe('net: parseCidr', () => {
  it('parses an exact IPv4 and IPv6 address with the full prefix', () => {
    assert.deepEqual(parseCidr('203.0.113.7'), { address: '203.0.113.7', prefix: 32, family: 4 })
    assert.deepEqual(parseCidr('::1'), { address: '::1', prefix: 128, family: 6 })
  })

  it('parses a CIDR', () => {
    assert.deepEqual(parseCidr('10.20.0.0/16'), { address: '10.20.0.0', prefix: 16, family: 4 })
    assert.deepEqual(parseCidr('fd00:abcd::/32'), { address: 'fd00:abcd::', prefix: 32, family: 6 })
  })

  it('accepts an IPv4-mapped network whose prefix is at least 96', () => {
    assert.deepEqual(parseCidr('::ffff:10.0.0.0/104'), { address: '::ffff:10.0.0.0', prefix: 104, family: 6 })
  })

  it('refuses the CVE-2026-92395 trap: an IPv4-mapped or IPv4-translated network with an IPv4-sized prefix', () => {
    assert.throws(() => parseCidr('::ffff:10.0.0.0/8'), TypeError)
    assert.throws(() => parseCidr('::ffff:10.0.0.0/32'), TypeError)
    assert.throws(() => parseCidr('::ffff:0:10.0.0.0/8'), TypeError)
  })

  it('the trap message tells the user the IPv4 form and the IPv6 form', () => {
    assert.throws(() => parseCidr('::ffff:10.0.0.0/8'), /Write "10\.0\.0\.0\/8" for IPv4, or "::ffff:10\.0\.0\.0\/104" for IPv6/)
  })

  it('refuses a prefix out of range, garbage, a leading zero and a zone id', () => {
    for (const entry of ['10.0.0.0/33', '::1/129', '10.0.0.0/-1', '10.0.0.0/08', '10.0.0.0/', '10.0.0.0/x', 'not an ip', '', 'db.example.com/24', 'fe80::1%eth0']) {
      assert.throws(() => parseCidr(entry), TypeError, JSON.stringify(entry))
    }
  })
})

describe('net: createAddressMatcher', () => {
  it('matches exact IPs and CIDRs', () => {
    const match = createAddressMatcher(['10.20.0.0/16', 'fd00:abcd::/32', '203.0.113.7'])
    assert.equal(match('10.20.3.4'), true)
    assert.equal(match('fd00:abcd:1::5'), true)
    assert.equal(match('203.0.113.7'), true)
    assert.equal(match('10.21.0.1'), false)
    assert.equal(match('fd00:abce::1'), false)
    assert.equal(match('203.0.113.8'), false)
  })

  it('an IPv4-mapped IPv6 address matches IPv4 rules', () => {
    const match = createAddressMatcher(['10.0.0.9'])
    assert.equal(match('::ffff:10.0.0.9'), true)
    assert.equal(match('::FFFF:0A00:0009'), true)
    assert.equal(match('::ffff:10.0.0.10'), false)
  })

  it('an IPv4 address matches IPv6 rules written as mapped form', () => {
    const match = createAddressMatcher(['::ffff:10.0.0.0/104'])
    assert.equal(match('10.1.2.3'), true)
    assert.equal(match('::ffff:10.1.2.3'), true)
    assert.equal(match('11.0.0.1'), false)
  })

  it('a non-mapped IPv6 address never matches an IPv4 rule', () => {
    const match = createAddressMatcher(['10.0.0.0/8'])
    assert.equal(match('::a00:1'), false)
    assert.equal(match('64:ff9b::a00:1'), false)
  })

  it('refuses a trap-width mapped network at creation, and a zone id in an entry', () => {
    assert.throws(() => createAddressMatcher(['::ffff:10.0.0.0/8']), TypeError)
    assert.throws(() => createAddressMatcher(['fe80::1%eth0']), TypeError)
    assert.throws(() => createAddressMatcher(['10.0.0.0/8', 'garbage']), TypeError)
  })

  it('a zone-scoped or non-IP argument never matches', () => {
    const match = createAddressMatcher(['fe80::/10'])
    assert.equal(match('fe80::1%eth0'), false)
    assert.equal(match('example.com'), false)
  })
})
