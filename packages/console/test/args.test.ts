import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { parseArgv } from '../src/index.ts'

describe('parseArgv', () => {
  it('parses flags and global flags correctly', () => {
    const parsed = parseArgv(
      {
        description: 'Test command',
        flags: {
          name: { type: 'string', description: 'Name' },
          count: { type: 'number', description: 'Count' },
          verbose: { type: 'boolean', description: 'Verbose' },
        },
      },
      ['--name', 'alice', '--count', '42', '--verbose', '--json', '--no-color'],
    )

    assert.equal(parsed.flags.name, 'alice')
    assert.equal(parsed.flags.count, 42)
    assert.equal(parsed.flags.verbose, true)
    assert.equal(parsed.flags.json, true)
    assert.equal(parsed.flags.noColor, true)
    assert.equal(parsed.flags.help, false)
  })

  it('validates number flags and throws FCT_E061 for invalid numbers', () => {
    assert.throws(
      () =>
        parseArgv(
          {
            description: 'Test',
            flags: {
              port: { type: 'number', description: 'Port' },
            },
          },
          ['--port', 'invalid'],
        ),
      (err: unknown) => isFactoriaError(err) && err.code === 'FCT_E061',
    )
  })

  it('handles multiple values for flags', () => {
    const parsed = parseArgv(
      {
        description: 'Test',
        flags: {
          tag: { type: 'string', multiple: true, description: 'Tags' },
          level: { type: 'number', multiple: true, description: 'Levels' },
        },
      },
      ['--tag', 'a', '--tag', 'b', '--level', '1', '--level', '2'],
    )

    assert.deepEqual(parsed.flags.tag, ['a', 'b'])
    assert.deepEqual(parsed.flags.level, [1, 2])
  })

  it('maps positionals to defined arguments', () => {
    const parsed = parseArgv(
      {
        description: 'Test',
        args: [
          { name: 'source', description: 'Source file', required: true },
          { name: 'dest', description: 'Destination file', required: false },
        ],
      },
      ['input.txt', 'output.txt'],
    )

    assert.equal(parsed.args.source, 'input.txt')
    assert.equal(parsed.args.dest, 'output.txt')
  })

  it('throws FCT_E061 when required argument is missing', () => {
    assert.throws(
      () =>
        parseArgv(
          {
            description: 'Test',
            args: [{ name: 'source', description: 'Source', required: true }],
          },
          [],
        ),
      (err: unknown) => isFactoriaError(err) && err.code === 'FCT_E061',
    )
  })

  it('throws FCT_E061 on unexpected extra positionals', () => {
    assert.throws(
      () =>
        parseArgv(
          {
            description: 'Test',
            args: [{ name: 'file', description: 'File' }],
          },
          ['first.txt', 'unexpected.txt'],
        ),
      (err: unknown) => isFactoriaError(err) && err.code === 'FCT_E061',
    )
  })

  it('handles variadic arguments properly', () => {
    const parsed = parseArgv(
      {
        description: 'Test',
        args: [
          { name: 'cmd', description: 'Command', required: true },
          { name: 'files', description: 'Files', variadic: true },
        ],
      },
      ['lint', 'a.ts', 'b.ts', 'c.ts'],
    )

    assert.equal(parsed.args.cmd, 'lint')
    assert.deepEqual(parsed.args.files, ['a.ts', 'b.ts', 'c.ts'])
  })

  it('throws FCT_E061 for unknown options in strict mode', () => {
    assert.throws(
      () =>
        parseArgv(
          {
            description: 'Test',
          },
          ['--unrecognized'],
        ),
      (err: unknown) => isFactoriaError(err) && err.code === 'FCT_E061',
    )
  })
})
