import { strict as assert } from 'node:assert'
import { it } from 'node:test'
import { installDatePartsHook } from '../src/date-parts.ts'

// The driver reads microseconds through a wrapper around an oracledb internal (see date-parts.ts).
// Without it, timestamps silently fall back to milliseconds. This fails when an oracledb upgrade
// moves that internal, so the upgrade is noticed instead of losing precision quietly.
it('the oracledb timestamp hook installs on the pinned oracledb version', () => {
  assert.equal(installDatePartsHook(), true)
  assert.equal(installDatePartsHook(), true, 'installing twice is a no-op')
})
