import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { defineCommand } from '../src/index.ts'

describe('defineCommand', () => {
  it('accepts valid command names', () => {
    const cmd1 = defineCommand('about', {
      description: 'About command',
      run: () => 0,
    })
    assert.equal(cmd1.name, 'about')
    assert.equal(cmd1.kind, 'command')
    assert.equal(cmd1.description, 'About command')

    const cmd2 = defineCommand('config:show', {
      description: 'Show config',
      run: () => 0,
    })
    assert.equal(cmd2.name, 'config:show')

    const cmd3 = defineCommand('report:daily:summary', {
      description: 'Daily summary',
      run: () => 0,
    })
    assert.equal(cmd3.name, 'report:daily:summary')
  })

  it('rejects invalid command names with FCT_E061', () => {
    const invalidNames = ['About', ':about', 'about:', 'about::cmd', 'about_cmd', 'about cmd', 'about/cmd']
    for (const name of invalidNames) {
      assert.throws(
        () =>
          defineCommand(name, {
            description: 'desc',
            run: () => 0,
          }),
        (err: unknown) => isFactoriaError(err) && err.code === 'FCT_E061',
      )
    }
  })

  it('rejects variadic arguments that are not in the last position with FCT_E061', () => {
    assert.throws(
      () =>
        defineCommand('test:variadic', {
          description: 'desc',
          args: [
            { name: 'files', description: 'files', variadic: true },
            { name: 'target', description: 'target' },
          ],
          run: () => 0,
        }),
      (err: unknown) => isFactoriaError(err) && err.code === 'FCT_E061',
    )
  })
})
