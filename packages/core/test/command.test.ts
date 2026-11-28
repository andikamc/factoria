import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { defineCommand, isFactoriaError } from '../src/index.ts'

describe('defineCommand (in @factoria-js/core)', () => {
  it('defines a command with typed flags and validates name and variadic args', () => {
    const cmd = defineCommand('report:daily', {
      description: 'Generate daily report',
      flags: {
        dry: { type: 'boolean', description: 'Dry run', default: false },
        limit: { type: 'number', description: 'Max rows' },
      },
      args: [{ name: 'targets', description: 'Targets', variadic: true }],
      run(ctx) {
        const dry: boolean = ctx.flags.dry
        const limit: number | undefined = ctx.flags.limit
        void [dry, limit]
        return 0
      },
    })
    assert.equal(cmd.kind, 'command')
    assert.equal(cmd.name, 'report:daily')
    assert.equal(cmd.description, 'Generate daily report')

    assert.throws(
      () => defineCommand('BadName', { description: 'x', run: () => 0 }),
      (err: unknown) => isFactoriaError(err) && err.code === 'FCT_E061',
    )
    assert.throws(
      () =>
        defineCommand('bad:args', {
          description: 'x',
          args: [
            { name: 'first', description: 'first', variadic: true },
            { name: 'second', description: 'second' },
          ],
          run: () => 0,
        }),
      (err: unknown) => isFactoriaError(err) && err.code === 'FCT_E061',
    )
  })
})
