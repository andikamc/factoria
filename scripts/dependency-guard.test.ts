import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'
import { ALLOWED_RUNTIME_DEPENDENCIES, check, runtimeDependencies } from './dependency-guard.ts'

const root = resolve(import.meta.dirname, '..')

describe('dependency guard', () => {
  it('the allow-list matches what the packages actually declare', () => {
    const found = runtimeDependencies(root)
    assert.deepEqual(check(found), [])
    assert.deepEqual(Object.keys(found).toSorted(), Object.keys(ALLOWED_RUNTIME_DEPENDENCIES).toSorted())
    assert.equal(Object.values(found).flat().length, 13, 'thirteen third-party runtime dependencies in total (console adds esbuild for fct build minification)')
  })

  it('reports a new third-party runtime dependency, and where it came from', () => {
    const problems = check({ core: ['picomatch'], storage: ['picomatch'] }, {})
    assert.equal(problems.length, 2)
    assert.match(problems[0]!, /core: new third-party runtime dependencies picomatch/)
  })

  it('reports a stale allow-list entry', () => {
    const problems = check({ graphql: ['graphql'] }, { graphql: 'the protocol', old: 'no longer used' })
    assert.equal(problems.length, 1)
    assert.match(problems[0]!, /old: in the allow-list but has no third-party runtime dependencies/)
  })
})
