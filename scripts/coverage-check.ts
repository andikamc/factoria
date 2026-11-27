/**
 * coverage gate: line coverage ≥ 85 % for `core`, `http`, `database`, `orm` and `spreadsheet`, measured
 * with Node's built-in test coverage (no extra dependency). Each package is measured on its own
 * tests, so one package cannot hide behind another's.
 *
 *   node scripts/coverage-check.ts                 # SQLite only: server-engine drivers excluded
 *   FCT_REQUIRE_DOCKER=1 node scripts/coverage-check.ts   # CI coverage job: drivers included
 *
 * Without docker the PostgreSQL and MySQL drivers cannot run, so they are excluded from the measure
 * instead of counting as uncovered. Conformance suites are test code and never count.
 */
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

export const THRESHOLD = 85
const PACKAGES = ['core', 'http', 'database', 'orm', 'spreadsheet'] as const

const root = resolve(import.meta.dirname, '..')
const withEngines = process.env.FCT_REQUIRE_DOCKER === '1'

/** Reads the `all files` line % from Node's coverage table. */
export function parseLinePercent(report: string): number | undefined {
  for (const line of report.split('\n')) {
    const cells = line.replace(/^#|^ℹ/, '').split('|').map((cell) => cell.trim())
    if (cells[0] === 'all files' && cells[1] !== undefined && cells[1] !== '') return Number(cells[1])
  }
  return undefined
}

function measure(pkg: (typeof PACKAGES)[number]): number {
  const exclude = ['**/conformance/**', '**/test/**']
  if (pkg === 'database' && !withEngines) exclude.push('**/drivers/postgres.ts', '**/drivers/mysql.ts')
  const args = [
    '--no-warnings',
    '--test',
    '--test-timeout=240000',
    '--experimental-test-coverage',
    `--test-coverage-include=packages/${pkg}/src/**`,
    ...exclude.map((pattern) => `--test-coverage-exclude=${pattern}`),
    `packages/${pkg}/test/**/*.test.ts`,
  ]
  let output: string
  try {
    output = execFileSync(process.execPath, args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    throw new Error(`The ${pkg} tests failed; coverage is only checked on a green run.\n${String((error as { stdout?: string }).stdout ?? error).slice(-2000)}`, { cause: error })
  }
  const percent = parseLinePercent(output)
  if (percent === undefined || Number.isNaN(percent)) throw new Error(`No coverage summary for ${pkg}.`)
  return percent
}

if (import.meta.main) {
  let failed = false
  for (const pkg of PACKAGES) {
    const percent = measure(pkg)
    const ok = percent >= THRESHOLD
    failed ||= !ok
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${pkg.padEnd(9)} ${percent.toFixed(2).padStart(6)} % lines (threshold ${THRESHOLD} %)${pkg === 'database' && !withEngines ? ' — server drivers excluded, no docker' : ''}`)
  }
  if (failed) process.exitCode = 1
}
