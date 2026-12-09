import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { satisfiesRange } from '../../core/src/plugins.ts'
import { compareSemver, majorOf, parseSemver } from '../src/semver.ts'

describe('semver: parseSemver', () => {
  it('parses a strict version with prerelease and build', () => {
    assert.deepEqual(parseSemver('1.2.3-alpha.1+build.5'), { major: 1, minor: 2, patch: 3, prerelease: ['alpha', 1], build: ['build', '5'] })
  })

  it('keeps numeric prerelease identifiers as numbers', () => {
    assert.deepEqual(parseSemver('2.0.0-rc.10')?.prerelease, ['rc', 10])
  })

  it('refuses what strict SemVer 2.0.0 refuses', () => {
    for (const text of ['v1.2.3', '=1.2.3', ' 1.2.3 ', '1.2', '1.2.3.4', '01.2.3', '1.02.3', '1.2.3-01', '1.2.3-', '1.2.3+', 'x.y.z', '', '1.2.3-a..b']) {
      assert.equal(parseSemver(text), undefined, JSON.stringify(text))
    }
  })

  it('accepts a leading v or = and surrounding whitespace when loose', () => {
    assert.deepEqual(parseSemver('v1.2.3', { loose: true }), { major: 1, minor: 2, patch: 3, prerelease: [], build: [] })
    assert.deepEqual(parseSemver('  =1.2.3-beta  ', { loose: true })?.prerelease, ['beta'])
    assert.equal(parseSemver('vv1.2.3', { loose: true }), undefined)
  })

  it('refuses a number too large to compare exactly', () => {
    assert.equal(parseSemver('9007199254740993.0.0'), undefined)
  })
})

describe('semver: compareSemver precedence (SemVer 2.0.0 §11)', () => {
  const ordered = [
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-alpha.beta',
    '1.0.0-beta',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '1.0.0-rc.1',
    '1.0.0',
    '2.0.0',
    '2.1.0',
    '2.1.1',
  ]

  it('orders the SemVer §11 example chain', () => {
    for (let i = 0; i < ordered.length - 1; i++) {
      assert.equal(compareSemver(ordered[i]!, ordered[i + 1]!), -1, `${ordered[i]} < ${ordered[i + 1]}`)
      assert.equal(compareSemver(ordered[i + 1]!, ordered[i]!), 1)
    }
  })

  it('ranks a release above its prereleases and numeric below alphanumeric identifiers', () => {
    assert.equal(compareSemver('1.0.0', '1.0.0-0'), 1)
    assert.equal(compareSemver('1.0.0-1', '1.0.0-alpha'), -1)
    assert.equal(compareSemver('1.0.0-alpha', '1.0.0-alpha.0'), -1)
  })

  it('compares numeric identifiers by value, not by text', () => {
    assert.equal(compareSemver('1.0.0-2', '1.0.0-10'), -1)
    assert.equal(compareSemver('1.0.0-9007199254740991', '1.0.0-9007199254740990'), 1)
  })

  it('ignores build metadata', () => {
    assert.equal(compareSemver('1.0.0+a', '1.0.0+b'), 0)
    assert.equal(compareSemver('1.0.0-rc.1+build', '1.0.0-rc.1'), 0)
  })

  it('compares major, minor and patch numerically', () => {
    assert.equal(compareSemver('10.0.0', '9.9.9'), 1)
    assert.equal(compareSemver('1.10.0', '1.9.0'), 1)
    assert.equal(compareSemver('1.0.10', '1.0.9'), 1)
  })

  it('throws a TypeError naming a non-version', () => {
    assert.throws(() => compareSemver('1.0', '1.0.0'), (error: unknown) => error instanceof TypeError && error.message.includes('"1.0"'))
    assert.throws(() => compareSemver('1.0.0', 'v2'), (error: unknown) => error instanceof TypeError && error.message.includes('"v2"'))
  })
})

describe('semver: agrees with core satisfiesRange on shared cases', () => {
  // Core's satisfiesRange, without includePrerelease, matches a prerelease only against a comparator set naming a
  // prerelease on the same major.minor.patch. Where that gate does not apply, each operator must agree with compareSemver.
  const pairs: [string, string][] = [
    ['1.0.0-alpha', '1.0.0-alpha.1'],
    ['1.0.0-alpha.1', '1.0.0-alpha.beta'],
    ['1.0.0-alpha.beta', '1.0.0-beta'],
    ['1.0.0-beta.2', '1.0.0-beta.11'],
    ['1.0.0-beta.11', '1.0.0-rc.1'],
    ['2.0.0-1', '2.0.0-alpha'],
    ['1.0.0', '1.0.1'],
    ['1.0.0', '1.0.0+build.7'],
    ['10.0.0', '9.9.9'],
    ['1.10.0', '1.9.0'],
  ]
  for (const [a, b] of pairs) {
    it(`${a} vs ${b}`, () => {
      const order = compareSemver(a, b)
      assert.equal(satisfiesRange(a, `>=${b}`), order >= 0, `>=${b}`)
      assert.equal(satisfiesRange(a, `<=${b}`), order <= 0, `<=${b}`)
      assert.equal(satisfiesRange(a, `>${b}`), order > 0, `>${b}`)
      assert.equal(satisfiesRange(a, `<${b}`), order < 0, `<${b}`)
      assert.equal(satisfiesRange(a, `=${b}`), order === 0, `=${b}`)
    })
  }

  it('gates a prerelease against a release on the same version, as core does', () => {
    // Precedence says 1.0.0-rc.1 < 1.0.0, but core matches no operator here: the set names no prerelease.
    assert.equal(compareSemver('1.0.0-rc.1', '1.0.0'), -1)
    for (const range of ['<1.0.0', '<=1.0.0', '>=1.0.0', '>1.0.0', '=1.0.0']) {
      assert.equal(satisfiesRange('1.0.0-rc.1', range), false, range)
    }
  })
})

describe('semver: majorOf', () => {
  it('reads the major number, loosely', () => {
    assert.equal(majorOf('1.4.2'), 1)
    assert.equal(majorOf('v12.0.0'), 12)
    assert.equal(majorOf(' =3.0.0-beta '), 3)
  })

  it('is undefined for text that is not a version', () => {
    assert.equal(majorOf('latest'), undefined)
    assert.equal(majorOf('1.2'), undefined)
    assert.equal(majorOf(''), undefined)
  })
})
