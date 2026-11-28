import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { check, isCopyleft } from './license-check.ts'

test('a dependency declaring GPL or AGPL fails the licence check', () => {
  for (const license of ['GPL-3.0', 'GPL-2.0-only', 'AGPL-3.0-or-later', 'LGPL-2.1', '(GPL-2.0 OR GPL-3.0)']) assert.equal(isCopyleft(license), true, license)
  for (const license of ['MIT', 'Apache-2.0', 'ISC', 'BSD-3-Clause', '(MIT OR GPL-3.0)', 'MPL-2.0']) assert.equal(isCopyleft(license), false, license)

  const problems = check({
    MIT: [{ name: 'fine', versions: ['1.0.0'] }],
    'AGPL-3.0': [{ name: 'evil', versions: ['2.0.0'] }],
    Unknown: [{ name: 'mystery', versions: ['0.1.0'] }],
    'SEE LICENSE IN LICENSE': [{ name: '@factoria-js/core', versions: ['0.0.0'] }],
  }, new Set(['@factoria-js/core']))
  assert.deepEqual(problems, ['evil@2.0.0: copyleft licence AGPL-3.0', 'mystery@0.1.0: licence "Unknown" needs review'])
})
