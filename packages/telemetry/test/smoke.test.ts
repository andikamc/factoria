import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as pkg from '../src/index.ts'

describe('@factoria-js/telemetry', () => {
  it('loads its entry point', () => {
    assert.equal(typeof pkg, 'object')
  })
})
