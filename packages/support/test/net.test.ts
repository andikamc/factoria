import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createAddressMatcher,
  hostName,
  isLoopbackHost,
  isNonPublicAddress,
  matchHost,
} from '../src/net.ts'

test('hostName strips the port, brackets and a trailing dot, and refuses userinfo or a path', () => {
  assert.equal(hostName('Api.Example.com:8443'), 'api.example.com')
  assert.equal(hostName('[2001:db8::1]:443'), '2001:db8::1')
  assert.equal(hostName('example.com.'), 'example.com')
  assert.equal(hostName('user@example.com'), '')
  assert.equal(hostName('https://example.com/x'), '')
})

test('matchHost matches a leading dot as the domain and its subdomains', () => {
  assert.equal(matchHost('api.example.com', ['.example.com']), true)
  assert.equal(matchHost('example.com', ['.example.com']), true)
  assert.equal(matchHost('evilexample.com', ['.example.com']), false)
  assert.equal(matchHost('api.example.com', ['example.com']), false)
})

test('every IPv6 form that embeds a private IPv4 address is refused', () => {
  // The two forms the earlier classifier missed.
  assert.equal(isNonPublicAddress('::ffff:0:127.0.0.1'), true, 'IPv4-translated loopback')
  assert.equal(isNonPublicAddress('64:ff9b:1::169.254.169.254'), true, 'NAT64 local-use metadata')
  assert.equal(isNonPublicAddress('::ffff:169.254.169.254'), true, 'IPv4-mapped metadata')
  assert.equal(isNonPublicAddress('64:ff9b::10.0.0.1'), true, 'NAT64 well-known private')
  assert.equal(isNonPublicAddress('2002:7f00:1::'), true, '6to4 loopback')
  assert.equal(isNonPublicAddress('fd00:ec2::254'), true, 'AWS IMDS IPv6')
  assert.equal(isNonPublicAddress('fe80::1'), true, 'link local')
  assert.equal(isNonPublicAddress('::1'), true, 'loopback')
  assert.equal(isNonPublicAddress('2001:db8::1'), true, 'documentation')
})

test('a public address is allowed and a non-address is refused', () => {
  assert.equal(isNonPublicAddress('93.184.216.34'), false)
  assert.equal(isNonPublicAddress('2606:2800:220:1:248:1893:25c8:1946'), false)
  assert.equal(isNonPublicAddress('example.com'), true, 'a hostname is not an address')
})

test('every private, loopback, link-local, CGNAT and reserved IPv4 range is refused', () => {
  for (const address of ['0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '198.18.0.1', '224.0.0.1', '255.255.255.255']) {
    assert.equal(isNonPublicAddress(address), true, address)
  }
  assert.equal(isNonPublicAddress('8.8.8.8'), false)
})

test('isLoopbackHost covers localhost, its subdomains and loopback literals', () => {
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('app.localhost'), true)
  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('::1'), true)
  assert.equal(isLoopbackHost('example.com'), false)
})

test('createAddressMatcher matches CIDR ranges for both families', () => {
  const trusted = createAddressMatcher(['10.0.0.0/8', '192.168.0.0/16', 'fd00::/8'])
  assert.equal(trusted('10.1.2.3'), true)
  assert.equal(trusted('11.1.2.3'), false)
  assert.equal(trusted('192.168.5.5'), true)
  assert.equal(trusted('fd12::1'), true)
  const exact = createAddressMatcher(['203.0.113.7'])
  assert.equal(exact('203.0.113.7'), true)
  assert.equal(exact('203.0.113.8'), false)
})
