/**
 * Semver reading: parse, compare and satisfy the range forms a lockfile and a `package.json` use. No dependencies.
 *
 * The supported ranges are the ones a manifest writes: `1.2.3`, `^1.2.3`, `~1.2.3`, `>=1.2.3 <2`, `1.x`, `1.2.*`,
 * `*`, an exact `=`, and `||` alternatives. That is deliberately less than the full semver grammar; a range outside
 * it throws rather than being guessed at.
 */

/** A parsed version: the three numbers plus the pre-release identifiers. Build metadata is dropped, as semver orders it last. */
export interface SemVer {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly (string | number)[]
  /** The original text, so a caller can print what it was given. */
  readonly raw: string
}

const VERSION = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

/**
 * Parses `1.2.3`, `1.2.3-beta.1` or `1.2.3+build`. A missing minor or patch is read as `0`, so the range forms `1`
 * and `~1.2` parse the way a manifest writes them. Throws a `TypeError` for anything else.
 */
export function parseVersion(text: string): SemVer {
  const match = VERSION.exec(text.trim())
  if (match === null) throw new TypeError(`"${text}" is not a semantic version.`)
  const prerelease = match[4] === undefined ? [] : match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
  return { major: Number(match[1]), minor: Number(match[2] ?? 0), patch: Number(match[3] ?? 0), prerelease, raw: text.trim() }
}

function comparePrerelease(left: readonly (string | number)[], right: readonly (string | number)[]): number {
  if (left.length === 0 && right.length === 0) return 0
  // A version without a pre-release outranks one with it.
  if (left.length === 0) return 1
  if (right.length === 0) return -1
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index++) {
    const a = left[index]
    const b = right[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    if (a === b) continue
    const aNumeric = typeof a === 'number'
    const bNumeric = typeof b === 'number'
    if (aNumeric && bNumeric) return a < b ? -1 : 1
    // A numeric identifier always ranks lower than an alphanumeric one.
    if (aNumeric) return -1
    if (bNumeric) return 1
    return a < b ? -1 : 1
  }
  return 0
}

/** Orders two versions: `-1`, `0` or `1`. Build metadata is ignored, as semver specifies. */
export function compareVersions(left: string | SemVer, right: string | SemVer): number {
  const a = typeof left === 'string' ? parseVersion(left) : left
  const b = typeof right === 'string' ? parseVersion(right) : right
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1
  return comparePrerelease(a.prerelease, b.prerelease)
}

/** One comparator of a range: an operator and a version. */
interface Comparator {
  readonly operator: '<' | '<=' | '>' | '>=' | '='
  readonly version: SemVer
}

function comparatorsOf(part: string): Comparator[] {
  const text = part.trim()
  if (text === '' || text === '*' || text === 'latest') return []
  if (text.startsWith('^')) return caret(parseVersion(text.slice(1)))
  if (text.startsWith('~')) return tilde(parseVersion(text.slice(1)))
  // A bare or wildcard version: `1`, `1.2`, `1.x`, `1.2.*`, `1.2.3`. A missing part is a wildcard over that part.
  const plain = /^(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/.exec(text)
  if (plain !== null) {
    const major = Number(plain[1])
    const minor = plain[2]
    const patch = plain[3]
    const minorWild = minor === undefined || minor === 'x' || minor === 'X' || minor === '*'
    const patchWild = patch === undefined || patch === 'x' || patch === 'X' || patch === '*'
    if (minorWild) {
      return [
        { operator: '>=', version: parseVersion(`${major}.0.0`) },
        { operator: '<', version: parseVersion(`${major + 1}.0.0`) },
      ]
    }
    if (patchWild) {
      return [
        { operator: '>=', version: parseVersion(`${major}.${Number(minor)}.0`) },
        { operator: '<', version: parseVersion(`${major}.${Number(minor) + 1}.0`) },
      ]
    }
    return [{ operator: '=', version: parseVersion(text) }]
  }
  // A list of comparators separated by spaces is an AND: `>=1.2.3 <2.0.0`.
  const parts = text.split(/\s+/).filter(Boolean)
  if (parts.length > 1) return parts.flatMap(comparatorsOf)
  const match = /^(<=|>=|<|>|=)?(.+)$/.exec(text)
  if (match === null) throw new TypeError(`"${part}" is not a semantic version range.`)
  const operator = (match[1] ?? '=') as Comparator['operator']
  return [{ operator, version: parseVersion(match[2]!) }]
}

function caret(version: SemVer): Comparator[] {
  // ^1.2.3 is >=1.2.3 <2.0.0; ^0.2.3 is >=0.2.3 <0.3.0; ^0.0.3 is >=0.0.3 <0.0.4.
  let upper: SemVer
  if (version.major > 0) upper = parseVersion(`${version.major + 1}.0.0`)
  else if (version.minor > 0) upper = parseVersion(`0.${version.minor + 1}.0`)
  else upper = parseVersion(`0.0.${version.patch + 1}`)
  return [{ operator: '>=', version }, { operator: '<', version: upper }]
}

function tilde(version: SemVer): Comparator[] {
  // ~1.2.3 is >=1.2.3 <1.3.0; ~1 is >=1.0.0 <2.0.0.
  return [{ operator: '>=', version }, { operator: '<', version: parseVersion(`${version.major}.${version.minor + 1}.0`) }]
}

function satisfiesComparator(version: SemVer, comparator: Comparator): boolean {
  const order = compareVersions(version, comparator.version)
  switch (comparator.operator) {
    case '<':
      return order < 0
    case '<=':
      return order <= 0
    case '>':
      return order > 0
    case '>=':
      return order >= 0
    case '=':
      return order === 0
  }
}

/**
 * Whether `version` satisfies `range`. A range is one or more `||` alternatives, and an alternative is a space-
 * separated list of comparators that all have to hold. Throws a `TypeError` for a range form it does not support,
 * rather than answering wrong.
 */
export function satisfies(version: string | SemVer, range: string): boolean {
  const parsed = typeof version === 'string' ? parseVersion(version) : version
  return range.split('||').some((alternative) => comparatorsOf(alternative).every((comparator) => satisfiesComparator(parsed, comparator)))
}
