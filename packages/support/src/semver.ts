/**
 * Semantic versions: strict SemVer 2.0.0 parsing, precedence comparison and the major number. Dependency-free. The
 * precedence rules are the ones `satisfiesRange` in `@factoria-js/core` uses, and a test checks the two against shared cases.
 */

/** A parsed version. Numeric prerelease identifiers are numbers, the rest strings; `build` is kept but never compared. */
export interface SemverVersion {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly (string | number)[]
  readonly build: readonly string[]
}

/** Options of {@link parseSemver}. */
export interface ParseSemverOptions {
  /** Accepts a leading `v` or `=` and whitespace around the version, as range engines do. Default `false`. */
  readonly loose?: boolean
}

const NUMBER = '0|[1-9]\\d*'
const IDENTIFIER = `(?:${NUMBER}|\\d*[a-zA-Z-][0-9a-zA-Z-]*)`
const STRICT = new RegExp(
  `^(${NUMBER})\\.(${NUMBER})\\.(${NUMBER})(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?(?:\\+([0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*))?$`,
)

/**
 * Parses `major.minor.patch[-prerelease][+build]`. `undefined` when the text is not a SemVer version, or when a number
 * is too large to compare exactly. Strict by default; `{ loose: true }` also accepts a leading `v` or `=` and surrounding
 * whitespace (`v1.2.3`, ` =1.2.3 `).
 */
export function parseSemver(text: string, { loose = false }: ParseSemverOptions = {}): SemverVersion | undefined {
  const match = STRICT.exec(loose ? text.trim().replace(/^=?v?/, '') : text)
  if (match === null) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return undefined
  const prerelease = match[4] === undefined ? [] : match[4].split('.').map((id) => (/^\d+$/.test(id) && Number.isSafeInteger(Number(id)) ? Number(id) : id))
  const build = match[5] === undefined ? [] : match[5].split('.')
  return { major, minor, patch, prerelease, build }
}

/** SemVer §11.4 for one identifier: numeric identifiers compare by value, rank below alphanumeric ones, others in ASCII order. */
function compareIdentifier(a: string | number, b: string | number): number {
  const left = String(a)
  const right = String(b)
  const leftNumeric = /^\d+$/.test(left)
  const rightNumeric = /^\d+$/.test(right)
  if (leftNumeric && rightNumeric) return left.length !== right.length ? left.length - right.length : left < right ? -1 : left > right ? 1 : 0
  if (leftNumeric) return -1
  if (rightNumeric) return 1
  return left < right ? -1 : left > right ? 1 : 0
}

/** SemVer §11 precedence. A release ranks above its prereleases; build metadata is ignored. */
function comparePrecedence(a: SemverVersion, b: SemverVersion): -1 | 0 | 1 {
  const main = a.major - b.major || a.minor - b.minor || a.patch - b.patch
  if (main !== 0) return Math.sign(main) as -1 | 1
  if (a.prerelease.length === 0 || b.prerelease.length === 0) return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length === 0 ? 1 : -1
  for (let index = 0; index < Math.min(a.prerelease.length, b.prerelease.length); index++) {
    const diff = compareIdentifier(a.prerelease[index]!, b.prerelease[index]!)
    if (diff !== 0) return diff < 0 ? -1 : 1
  }
  // Every shared identifier is equal: the version with fewer identifiers ranks lower.
  return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length < b.prerelease.length ? -1 : 1
}

/**
 * Compares two strict SemVer versions by precedence: `-1` when `a` is lower, `0` when equal, `1` when higher. Build
 * metadata is ignored, so `1.0.0+a` and `1.0.0+b` are equal. Throws a `TypeError` naming the input that is not a version.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (left === undefined) throw new TypeError(`compareSemver: "${a}" is not a SemVer version`)
  if (right === undefined) throw new TypeError(`compareSemver: "${b}" is not a SemVer version`)
  return comparePrecedence(left, right)
}

/** The major number of a version, read loosely (see {@link parseSemver}). `undefined` when the text is not a version. */
export function majorOf(text: string): number | undefined {
  return parseSemver(text, { loose: true })?.major
}
