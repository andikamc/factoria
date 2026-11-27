import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { conformanceCases } from '../src/conformance/index.ts'
import type { ConformanceArea } from '../src/conformance/index.ts'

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

describe('conformance case list', () => {
  const cases = conformanceCases()

  it('covers every area at least once', () => {
    for (const area of AREAS) {
      assert.ok(cases.some((entry) => entry.area === area), `no case for area "${area}"`)
    }
  })

  it('uses only known areas', () => {
    for (const entry of cases) assert.ok(AREAS.includes(entry.area), `unknown area "${entry.area}"`)
  })

  it('names every case once within its area', () => {
    const keys = cases.map((entry) => `${entry.area}: ${entry.name}`)
    assert.equal(new Set(keys).size, keys.length)
    assert.equal(new Set(cases.map((entry) => entry.name)).size, cases.length, 'names are unique across areas too')
  })
})
