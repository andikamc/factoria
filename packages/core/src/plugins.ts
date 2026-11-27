import { FACTORIA_API_VERSION } from './contracts.ts'
import type {
  AppEnvironment,
  Plugin,
  PluginDefinition,
  PluginEntry,
  PluginFactory,
  PluginScope,
  Provider,
  ProviderDefinition,
  StandardSchemaV1,
  ValidationIssue,
} from './contracts.ts'
import { FactoriaError } from './errors.ts'

/**
 * Declares a plugin. Nothing is validated here: the config schema runs when the app registers
 * the plugin, and a factory that is never listed in `factoria.config.ts` does nothing.
 */
export function definePlugin<Input = undefined, C = Input>(definition: PluginDefinition<Input, C>): PluginFactory<Input, C> {
  const requires = Object.freeze({
    factoria: definition.requires?.factoria ?? '*',
    plugins: Object.freeze([...(definition.requires?.plugins ?? [])]),
  })
  const factory = (options?: Input): Plugin<C> => ({
    kind: 'plugin',
    name: definition.name,
    requires,
    definition: definition as unknown as PluginDefinition<unknown, C>,
    options,
  })
  return Object.defineProperty(factory, 'pluginName', { value: definition.name, enumerable: true }) as PluginFactory<Input, C>
}

/** Declares a provider: an app-level plugin that receives the `AppContext`. */
export function defineProvider(definition: ProviderDefinition): Provider {
  return { kind: 'provider', name: definition.name, definition }
}

function toIssue(issue: StandardSchemaV1.Issue): ValidationIssue {
  const segments = (issue.path ?? []).map((segment) => String(typeof segment === 'object' ? segment.key : segment))
  const escaped = segments.map((segment) => segment.replaceAll('~', '~0').replaceAll('/', '~1'))
  return { pointer: ['#', 'config', ...escaped].join('/'), detail: issue.message }
}

/**
 * Runs the plugin's Standard Schema against the options given to its factory (async schemas
 * allowed) and returns the parsed config. Failures are FCT_E024, prefixed with `[name]`.
 */
export async function validatePluginConfig(plugin: Plugin): Promise<unknown> {
  const schema = plugin.definition.config
  if (schema === undefined) return plugin.options
  let result: StandardSchemaV1.Result<unknown>
  try {
    result = await schema['~standard'].validate(plugin.options)
  } catch (error) {
    throw new FactoriaError('FCT_E024', `[${plugin.name}] Invalid plugin config: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    })
  }
  if (result.issues !== undefined) {
    const issues = result.issues.map(toIssue)
    const summary = issues.map((issue) => `${issue.pointer.slice('#/config/'.length) || '(root)'}: ${issue.detail}`).join('; ')
    throw new FactoriaError('FCT_E024', `[${plugin.name}] Invalid plugin config: ${summary}`, { issues })
  }
  return result.value
}

// ─────────────────────────────────────────────────────────────────────────────
// Small semver range checker (no dependency), following node-semver without includePrerelease:
// ^ ~ < <= > >= = exact, x-ranges, *, AND by space, || (OR), hyphen ranges, and prereleases
// compared per SemVer 2.0.0 §11. Build metadata is ignored. Ranges desugar to comparator sets
// the way node-semver does (e.g. `^1.2.3` → `>=1.2.3 <2.0.0-0`).
// ─────────────────────────────────────────────────────────────────────────────

interface SemVer {
  readonly major: number
  readonly minor: number
  readonly patch: number
  /** Prerelease identifiers; empty for a release. */
  readonly pre: readonly string[]
}

type Operator = '<' | '<=' | '>' | '>=' | '='

interface Comparator {
  readonly operator: Operator
  readonly version: SemVer
}

/** A version where `x` / `*` / missing parts are left unspecified; `pre` is kept only when all three are numbers. */
interface PartialVersion {
  readonly major: number | undefined
  readonly minor: number | undefined
  readonly patch: number | undefined
  readonly pre: readonly string[]
}

/** `major[.minor[.patch]][-prerelease][+build]`; each part a number without leading zeros, or x / X / *. */
const PARTIAL_PATTERN =
  /^v?(0|[1-9]\d*|[xX*])(?:\.(0|[1-9]\d*|[xX*]))?(?:\.(0|[1-9]\d*|[xX*]))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

/** A version part: `undefined` for x / missing, `null` when too large to compare safely. */
function part(value: string | undefined): number | undefined | null {
  if (value === undefined || /^[xX*]/.test(value)) return undefined
  const number = Number(value)
  return Number.isSafeInteger(number) ? number : null
}

const isWild = (value: string | undefined): boolean => value !== undefined && /^[xX*]$/.test(value)
const isNumber = (value: string | undefined): boolean => value !== undefined && !isWild(value)

function parsePartial(text: string): PartialVersion | undefined {
  const match = PARTIAL_PATTERN.exec(text)
  if (match === null) return undefined
  // Like node-semver, a wildcard may only be followed by wildcards: `1.x.3` and `*.2` are invalid.
  if ((isWild(match[1]) && (isNumber(match[2]) || isNumber(match[3]))) || (isWild(match[2]) && isNumber(match[3]))) return undefined
  const major = part(match[1])
  const minor = major === undefined ? undefined : part(match[2])
  const patch = minor === undefined ? undefined : part(match[3])
  if (major === null || minor === null || patch === null) return undefined
  const pre = match[4] === undefined ? [] : match[4].split('.')
  // SemVer §9: numeric identifiers must not have leading zeros.
  if (pre.some((id) => isNumeric(id) && id.length > 1 && id.startsWith('0'))) return undefined
  // Like node-semver, a prerelease on an x-range (`1.x-beta`) is dropped.
  return { major, minor, patch, pre: patch === undefined ? [] : pre }
}

/** A concrete version to test. `1` and `1.2` read as `1.0.0` and `1.2.0`; x-parts are rejected. */
function parseVersion(text: string): SemVer | undefined {
  const trimmed = text.trim()
  if (/[xX*]/.test(trimmed.split(/[-+]/)[0] ?? '')) return undefined
  const partial = parsePartial(trimmed)
  if (partial === undefined || partial.major === undefined) return undefined
  return { major: partial.major, minor: partial.minor ?? 0, patch: partial.patch ?? 0, pre: partial.pre }
}

const isNumeric = (id: string): boolean => id !== '' && !/\D/.test(id)

/** SemVer §11.4: numeric < alphanumeric; numbers compare numerically, the rest in ASCII order. */
function compareIdentifiers(a: string, b: string): number {
  const aNumeric = isNumeric(a)
  const bNumeric = isNumeric(b)
  if (aNumeric && bNumeric) return a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0
  if (aNumeric) return -1
  if (bNumeric) return 1
  return a < b ? -1 : a > b ? 1 : 0
}

function compareVersions(a: SemVer, b: SemVer): number {
  const main = a.major - b.major || a.minor - b.minor || a.patch - b.patch
  if (main !== 0) return main
  // A release ranks above any of its prereleases.
  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const diff = compareIdentifiers(a.pre[i] ?? '', b.pre[i] ?? '')
    if (diff !== 0) return diff
  }
  // Every shared identifier is equal: fewer fields rank lower.
  return a.pre.length - b.pre.length
}

const ver = (major: number, minor: number, patch: number, pre: readonly string[] = []): SemVer => ({ major, minor, patch, pre })
const comparator = (operator: Operator, at: SemVer): Comparator => ({ operator, version: at })
/** `<x.y.z-0` sits below every prerelease of `x.y.z`, as node-semver's upper bounds do. */
const ZERO = ['0']
/** Matches nothing (node-semver's `<0.0.0-0`). */
const NOTHING: readonly Comparator[] = [comparator('<', ver(0, 0, 0, ZERO))]

function desugarCaret({ major, minor, patch, pre }: PartialVersion): Comparator[] {
  if (major === undefined) return []
  if (minor === undefined) return [comparator('>=', ver(major, 0, 0)), comparator('<', ver(major + 1, 0, 0, ZERO))]
  if (patch === undefined) {
    const high = major === 0 ? ver(0, minor + 1, 0, ZERO) : ver(major + 1, 0, 0, ZERO)
    return [comparator('>=', ver(major, minor, 0)), comparator('<', high)]
  }
  const high = major > 0 ? ver(major + 1, 0, 0, ZERO) : minor > 0 ? ver(0, minor + 1, 0, ZERO) : ver(0, 0, patch + 1, ZERO)
  return [comparator('>=', ver(major, minor, patch, pre)), comparator('<', high)]
}

function desugarTilde({ major, minor, patch, pre }: PartialVersion): Comparator[] {
  if (major === undefined) return []
  if (minor === undefined) return [comparator('>=', ver(major, 0, 0)), comparator('<', ver(major + 1, 0, 0, ZERO))]
  return [comparator('>=', ver(major, minor, patch ?? 0, pre)), comparator('<', ver(major, minor + 1, 0, ZERO))]
}

function desugarPrimitive(operator: Operator | '', { major, minor, patch, pre }: PartialVersion): readonly Comparator[] {
  if (major === undefined) return operator === '<' || operator === '>' ? NOTHING : []
  if (minor !== undefined && patch !== undefined) return [comparator(operator === '' ? '=' : operator, ver(major, minor, patch, pre))]
  // An x-range with an operator rounds to the edge of the unspecified series.
  const next = minor === undefined ? ver(major + 1, 0, 0) : ver(major, minor + 1, 0)
  const belowNext = ver(next.major, next.minor, next.patch, ZERO)
  switch (operator) {
    case '>':
      return [comparator('>=', next)]
    case '>=':
      return [comparator('>=', ver(major, minor ?? 0, 0))]
    case '<':
      return [comparator('<', ver(major, minor ?? 0, 0, ZERO))]
    case '<=':
      return [comparator('<', belowNext)]
    default:
      // `1.x`, `1.2.x`, `=1.x`
      return [comparator('>=', ver(major, minor ?? 0, 0)), comparator('<', belowNext)]
  }
}

function desugarHyphen(from: PartialVersion, to: PartialVersion): Comparator[] {
  const low = from.major === undefined ? [] : [comparator('>=', ver(from.major, from.minor ?? 0, from.patch ?? 0, from.pre))]
  if (to.major === undefined) return low
  if (to.minor === undefined) return [...low, comparator('<', ver(to.major + 1, 0, 0, ZERO))]
  if (to.patch === undefined) return [...low, comparator('<', ver(to.major, to.minor + 1, 0, ZERO))]
  return [...low, comparator('<=', ver(to.major, to.minor, to.patch, to.pre))]
}

/** One `||` branch → its AND-ed comparators (empty = any release); `undefined` when unparseable. */
function parseComparatorSet(text: string): Comparator[] | undefined {
  const set = text.trim()
  if (set === '') return []
  const hyphen = /^(\S+)\s+-\s+(\S+)/.exec(set)
  if (hyphen !== null && hyphen[0] === set) {
    const from = parsePartial(hyphen[1] ?? '')
    const to = parsePartial(hyphen[2] ?? '')
    return from === undefined || to === undefined ? undefined : desugarHyphen(from, to)
  }
  const comparators: Comparator[] = []
  // node-semver reads Ruby-style `~>` as `~`, and allows space between an operator and its version: `>= 1.2.3`.
  const glued = set.replaceAll('~>', '~').replace(/(\^|~|[<>]=?|=)\s+/g, (_whole: string, operator: string) => operator)
  for (const token of glued.split(/\s+/)) {
    const match = /^(\^|~|<=|>=|<|>|=)?(.*)/.exec(token)
    const partial = parsePartial(match?.[2] ?? '')
    if (match === null || partial === undefined) return undefined
    const operator = match[1] ?? ''
    if (operator === '^') comparators.push(...desugarCaret(partial))
    else if (operator === '~') comparators.push(...desugarTilde(partial))
    else comparators.push(...desugarPrimitive(operator as Operator | '', partial))
  }
  return comparators
}

function testComparator(current: SemVer, { operator, version: at }: Comparator): boolean {
  const order = compareVersions(current, at)
  switch (operator) {
    case '<':
      return order < 0
    case '<=':
      return order <= 0
    case '>':
      return order > 0
    case '>=':
      return order >= 0
    default:
      return order === 0
  }
}

function testSet(current: SemVer, set: readonly Comparator[]): boolean {
  if (!set.every((entry) => testComparator(current, entry))) return false
  if (current.pre.length === 0) return true
  // A prerelease matches only when the set names a prerelease of the same [major, minor, patch].
  return set.some(({ version: at }) => at.pre.length > 0 && at.major === current.major && at.minor === current.minor && at.patch === current.patch)
}

/**
 * True when `version` is inside `range`, with node-semver semantics: a prerelease version matches
 * only a comparator set that names a prerelease on the same `major.minor.patch`. Supports `^`, `~` (and `~>`),
 * `<`, `<=`, `>`, `>=`, `=`, exact versions, x-ranges (`1.x`, `1.2.*`), `*`, space-separated AND,
 * `||` OR, hyphen ranges (`1.2.3 - 2.3.4`) and prereleases; `+build` metadata is ignored.
 * Returns `undefined` when the version or the range cannot be parsed.
 */
export function satisfiesRange(version: string, range: string): boolean | undefined {
  const current = parseVersion(version)
  if (current === undefined) return undefined
  const sets: Comparator[][] = []
  for (const branch of range.split('||')) {
    const set = parseComparatorSet(branch)
    if (set === undefined) return undefined
    sets.push(set)
  }
  return sets.some((set) => testSet(current, set))
}

// ─────────────────────────────────────────────────────────────────────────────
// Load order
// ─────────────────────────────────────────────────────────────────────────────

export interface ResolvedPlugin {
  readonly plugin: Plugin
  readonly scope: PluginScope
  /** Position in the load order. */
  readonly order: number
}

function normalize(entry: PluginEntry): { readonly plugin: Plugin; readonly env: readonly AppEnvironment[] | undefined; readonly scope: PluginScope } {
  if ('plugin' in entry) return { plugin: entry.plugin, env: entry.env, scope: entry.scope ?? 'global' }
  return { plugin: entry, env: undefined, scope: 'global' }
}

function findCycle(names: readonly string[], dependencies: ReadonlyMap<string, readonly string[]>): string[] {
  const visiting: string[] = []
  const done = new Set<string>()
  const visit = (name: string): string[] | undefined => {
    const at = visiting.indexOf(name)
    if (at !== -1) return [...visiting.slice(at), name]
    if (done.has(name)) return undefined
    visiting.push(name)
    for (const dependency of dependencies.get(name) ?? []) {
      const cycle = visit(dependency)
      if (cycle !== undefined) return cycle
    }
    visiting.pop()
    done.add(name)
    return undefined
  }
  for (const name of names) {
    const cycle = visit(name)
    if (cycle !== undefined) return cycle
  }
  return []
}

/**
 * Filters plugins by `env`, checks names, `requires.factoria` and `requires.plugins`, and returns
 * them in load order: dependencies first, otherwise registration order. Every error starts
 * with `[plugin-name] `.
 */
export function resolvePluginOrder(entries: readonly PluginEntry[], options: { readonly environment: AppEnvironment }): ResolvedPlugin[] {
  const active = entries.map(normalize).filter((entry) => entry.env === undefined || entry.env.includes(options.environment))

  const byName = new Map<string, (typeof active)[number]>()
  for (const entry of active) {
    if (byName.has(entry.plugin.name)) {
      throw new FactoriaError('FCT_E023', `[${entry.plugin.name}] Duplicate plugin name; plugin names must be unique.`, { meta: { plugin: entry.plugin.name } })
    }
    byName.set(entry.plugin.name, entry)
  }

  for (const { plugin } of active) {
    const range = plugin.requires.factoria
    const ok = satisfiesRange(FACTORIA_API_VERSION, range)
    if (ok !== true) {
      const reason = ok === undefined ? `has an invalid requires.factoria range "${range}"` : `requires Factoria "${range}", but the plugin API version is ${FACTORIA_API_VERSION}`
      throw new FactoriaError('FCT_E022', `[${plugin.name}] ${reason}.`, { meta: { plugin: plugin.name, range } })
    }
    for (const required of plugin.requires.plugins) {
      if (!byName.has(required)) {
        throw new FactoriaError(
          'FCT_E020',
          `[${plugin.name}] requires plugin "${required}", which is not registered for environment "${options.environment}".`,
          { meta: { plugin: plugin.name, required } },
        )
      }
    }
  }

  // Kahn's algorithm, always taking the earliest-registered plugin that is ready.
  const pending = active.map((entry) => entry.plugin.name)
  const emitted = new Set<string>()
  const resolved: ResolvedPlugin[] = []
  while (pending.length > 0) {
    const index = pending.findIndex((name) => (byName.get(name)?.plugin.requires.plugins ?? []).every((dependency) => emitted.has(dependency)))
    if (index === -1) {
      const dependencies = new Map(active.map((entry) => [entry.plugin.name, entry.plugin.requires.plugins] as const))
      const cycle = findCycle(pending, dependencies)
      throw new FactoriaError('FCT_E021', `[${cycle[0] ?? pending[0]}] Plugin dependency cycle: ${cycle.join(' → ')}`, { meta: { cycle } })
    }
    const [name] = pending.splice(index, 1)
    const entry = name === undefined ? undefined : byName.get(name)
    if (entry === undefined) continue
    emitted.add(entry.plugin.name)
    resolved.push({ plugin: entry.plugin, scope: entry.scope, order: resolved.length })
  }
  return resolved
}
