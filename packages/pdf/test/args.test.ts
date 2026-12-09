import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { buildArgs, normalizeAllowedHosts, resolveExecutable } from '../src/args.ts'

describe('resolveExecutable', () => {
  it('prefers an explicit path over CHROME_PATH', () => {
    const found = resolveExecutable({
      executablePath: '/opt/chrome',
      env: { CHROME_PATH: '/env/chrome' },
      isExecutable: () => true,
    })
    assert.equal(found, '/opt/chrome')
  })

  it('reports FCT_E159 when an explicit path is not executable', () => {
    assert.throws(
      () => resolveExecutable({ executablePath: '/missing', isExecutable: () => false }),
      (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E159',
    )
  })

  it('searches PATH on Linux', () => {
    const found = resolveExecutable({
      platform: 'linux',
      env: { PATH: '/usr/bin:/bin' },
      isExecutable: path => path === '/bin/chromium',
    })
    assert.equal(found, '/bin/chromium')
  })

  it('reports FCT_E159 when nothing is installed', () => {
    assert.throws(
      () => resolveExecutable({ platform: 'darwin', env: {}, isExecutable: () => false }),
      (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E159',
    )
  })
})

describe('buildArgs', () => {
  const base = { profileDir: '/tmp/profile', sandbox: true, network: { kind: 'open' } } as const

  it('uses the pipe and a temporary profile, never a URL or HTML on argv', () => {
    const args = buildArgs(base)
    assert.ok(args.includes('--remote-debugging-pipe'))
    assert.ok(args.includes('--user-data-dir=/tmp/profile'))
    assert.ok(args.every(arg => !arg.includes('<html')))
  })

  it('adds --no-sandbox only when sandbox is false', () => {
    assert.ok(!buildArgs(base).includes('--no-sandbox'))
    assert.ok(buildArgs({ ...base, sandbox: false }).includes('--no-sandbox'))
  })

  it('blocks all host resolution when the network is blocked', () => {
    assert.ok(buildArgs({ ...base, network: { kind: 'blocked' } }).includes('--host-resolver-rules=MAP * ~NOTFOUND'))
  })

  it('allows only the listed hosts when an allowlist is given', () => {
    const args = buildArgs({ ...base, network: { kind: 'allowlist', hosts: ['api.example.com'] } })
    assert.ok(args.includes('--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE api.example.com'))
  })
})

describe('normalizeAllowedHosts', () => {
  it('requires a non-empty list', () => {
    assert.throws(() => normalizeAllowedHosts(undefined), /allowedHosts/)
    assert.throws(() => normalizeAllowedHosts([]), /allowedHosts/)
  })

  it('rejects entries that are not plain host names', () => {
    assert.throws(() => normalizeAllowedHosts(['a.com, EXCLUDE evil.com']), FactoriaError)
  })

  it('lower-cases valid hosts', () => {
    assert.deepEqual(normalizeAllowedHosts(['Example.COM']), ['example.com'])
  })
})
