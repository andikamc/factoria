import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { diagnose, envExampleKeys, envKeysSet, peerMismatches, factoriaVersions, versionBelow } from '../src/commands/doctor.ts'
import type { DoctorFinding } from '../src/commands/doctor.ts'

const project = (files: Readonly<Record<string, string>>): string => {
  const dir = mkdtempSync(join(tmpdir(), 'fct-doctor-'))
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, content)
  }
  return dir
}

const statusOf = (findings: readonly DoctorFinding[], id: string): string | undefined => findings.find((finding) => finding.id === id)?.status

describe('fct doctor', () => {
  it('compares versions by major, minor and patch', () => {
    assert.equal(versionBelow('26.13.9', '26.14.0'), true)
    assert.equal(versionBelow('26.14.0', '26.14.0'), false)
    assert.equal(versionBelow('27.0.0', '26.14.0'), false)
    assert.equal(versionBelow('26.2.0', '26.14.0'), true)
  })

  it('reads the versions the framework packages are on, and the keys an env file sets', () => {
    assert.deepEqual(factoriaVersions({ dependencies: { '@factoria-js/core': '^1.4.0', fastify: '^5' }, devDependencies: { '@factoria-js/testing': '1.4.0' } }), ['1.4.0', '1.4.0'])
    assert.deepEqual(envExampleKeys('# comment\nAPP_KEY=\nAPP_URL=\n\nDB=\n'), ['APP_KEY', 'APP_URL', 'DB'])
    const set = envKeysSet('APP_KEY=abc\nEMPTY=\nQUOTED=""\n# SKIPPED=1\n')
    assert.equal(set.has('APP_KEY'), true)
    assert.equal(set.has('EMPTY'), false, 'an empty value counts as missing')
    assert.equal(set.has('QUOTED'), false)
    assert.equal(set.has('SKIPPED'), false)
  })

  it('passes on a complete project', () => {
    const dir = project({
      'factoria.config.ts': 'export default {}',
      'package.json': JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { '@factoria-js/core': '^1.4.0', '@factoria-js/http': '^1.4.0' } }),
      'pnpm-lock.yaml': 'lockfileVersion: 9',
      '.env.example': 'APP_KEY=\nAPP_URL=\n',
      '.env': 'APP_KEY=secret\nAPP_URL=http://localhost\n',
    })
    try {
      const findings = diagnose({ cwd: dir, env: { APP_ENV: 'production', APP_KEY: 'secret', APP_DEBUG: 'false' }, nodeVersion: '26.14.0' })
      assert.deepEqual(findings.filter((finding) => finding.status !== 'pass').map((finding) => finding.id), [])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reports a project that would fail at boot or in production', () => {
    const dir = project({
      'factoria.config.ts': 'export default {}',
      'package.json': JSON.stringify({ name: 'app', dependencies: { '@factoria-js/core': '^1.3.0', '@factoria-js/http': '^1.4.0' } }),
      // http 1.4.0 was released against core ^1.4.0; core 1.3.0 is installed.
      'node_modules/@factoria-js/core/package.json': JSON.stringify({ name: '@factoria-js/core', version: '1.3.0' }),
      'node_modules/@factoria-js/http/package.json': JSON.stringify({ name: '@factoria-js/http', version: '1.4.0', peerDependencies: { '@factoria-js/core': '^1.4.0' } }),
      '.env.example': 'APP_KEY=\nDB_HOST=\n',
      '.env': 'APP_KEY=\n',
    })
    try {
      const findings = diagnose({ cwd: dir, env: { APP_ENV: 'production', APP_DEBUG: 'true' }, nodeVersion: '26.12.0' })
      assert.equal(statusOf(findings, 'node'), 'fail')
      assert.equal(statusOf(findings, 'factoria-versions'), 'warn', 'a peer range is not met')
      assert.equal(statusOf(findings, 'lockfile'), 'warn', 'no lockfile')
      assert.equal(statusOf(findings, 'env'), 'warn', 'APP_KEY and DB_HOST missing')
      assert.equal(statusOf(findings, 'app-key'), 'fail', 'empty APP_KEY in production')
      assert.equal(statusOf(findings, 'debug'), 'fail', 'debug on in production')
      const hintOf = (id: string) => findings.find((finding) => finding.id === id)?.hint ?? ''
      assert.match(hintOf('factoria-versions'), /fct upgrade|pnpm update/)
      assert.match(hintOf('env'), /fct env:check/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('accepts packages on different versions as long as every peer range is met', () => {
    const dir = project({
      'node_modules/@factoria-js/core/package.json': JSON.stringify({ name: '@factoria-js/core', version: '1.6.0' }),
      'node_modules/@factoria-js/http/package.json': JSON.stringify({ name: '@factoria-js/http', version: '1.7.0', peerDependencies: { '@factoria-js/core': '^1.6.0' } }),
      'node_modules/@factoria-js/ignition/package.json': JSON.stringify({ name: '@factoria-js/ignition', version: '1.0.0', peerDependencies: { '@factoria-js/core': '^1.6.0', '@factoria-js/http': '^1.7.0' } }),
    })
    try {
      assert.deepEqual(peerMismatches(dir), [], 'three packages, three versions, all in range')
      writeFileSync(join(dir, 'node_modules/@factoria-js/http/package.json'), JSON.stringify({ name: '@factoria-js/http', version: '1.6.0', peerDependencies: { '@factoria-js/core': '^1.6.0' } }))
      assert.deepEqual(peerMismatches(dir), ['@factoria-js/ignition needs @factoria-js/http ^1.7.0, installed 1.6.0'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reports a missing config as a failure, not a crash', () => {
    const dir = project({ 'package.json': JSON.stringify({ name: 'app' }) })
    try {
      const findings = diagnose({ cwd: dir, env: {} })
      assert.equal(statusOf(findings, 'config'), 'fail')
      assert.equal(statusOf(findings, 'package'), 'pass')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
