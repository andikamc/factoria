/**
 * `@factoria-js/http/conformance`: registers `node:test` blocks that run every
 * case against a server the driver under test started. Only this entry (not `@factoria-js/http`) uses
 * `@factoria-js/testing`, which is an optional peer dependency.
 */
import { after, before, describe, it } from 'node:test'
import { CASES } from './cases.ts'
import type { ConformanceArea, ConformanceCase, ConformanceOptions } from './contracts.ts'
import { startFixture, stopFixture } from './fixture.ts'
import type { Fixture } from './fixture.ts'

const DEFAULT_TIMEOUT = 10_000

/** Areas in the order they are registered and documented. */
const AREAS: readonly ConformanceArea[] = [
  'routing',
  'middleware',
  'validation',
  'errors',
  'headers',
  'streaming',
  'upgrade',
  'timeouts',
  'cancellation',
  'compression',
]

/** The static list of cases, for documentation and `fct`. */
export function conformanceCases(): readonly ConformanceCase[] {
  return CASES.map(({ area, name }) => ({ area, name }))
}

/**
 * Registers the conformance suite for one driver. Call it from a test file:
 * `runHttpConformance({ driver: () => node() })`. One app and one server are shared by all cases;
 * `after` closes the server and the app.
 */
export function runHttpConformance(options: ConformanceOptions): void {
  const timeout = options.timeout ?? DEFAULT_TIMEOUT
  let fixture: Fixture | undefined

  describe('@factoria-js/http conformance', () => {
    before(async () => {
      fixture = await startFixture(options.driver())
    }, { timeout })

    after(async () => {
      if (fixture !== undefined) await stopFixture(fixture)
      fixture = undefined
    }, { timeout })

    for (const area of AREAS) {
      const reason = options.skip?.[area]
      describe(area, () => {
        for (const testCase of CASES) {
          if (testCase.area !== area) continue
          if (reason !== undefined) {
            it.skip(`${testCase.name} (skipped: ${reason})`, { timeout })
            continue
          }
          it(testCase.name, { timeout }, async () => {
            if (fixture === undefined) throw new Error('The conformance server is not running')
            await testCase.run(fixture)
          })
        }
      })
    }
  })
}
