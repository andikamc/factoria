import assert from 'node:assert/strict'
import { existsSync } from '@factoria-js/support/fs'
import { describe, it } from 'node:test'
import { Env, FactoriaError, batchAsync, loadEnv, defineEnv, mapConcurrent, sleep, toProblemDetails, withAbort, withTempDir } from '../src/index.ts'
import type { StandardSchemaV1 } from '../src/index.ts'

/** Shaped like the `ValidationError` of @factoria-js/validator, which core cannot import. */
class FakeValidationError extends Error {
  readonly issues: readonly { readonly message: string; readonly path: readonly PropertyKey[] }[]
  constructor(issues: readonly { readonly message: string; readonly path: readonly PropertyKey[] }[]) {
    super('fake')
    this.name = 'ValidationError'
    this.issues = issues
  }
}

const env = (values: Record<string, string>) => ({ processEnv: values, files: false, rootDir: '/nonexistent', appEnv: 'test' }) as const

describe('toProblemDetails validation errors', () => {
  it('answers a structural ValidationError as 422 FCT_E042 with JSON Pointers', () => {
    const problem = toProblemDetails(new FakeValidationError([
      { message: 'Required', path: ['email'] },
      { message: 'Expected number', path: ['items', 0, 'qty'] },
      { message: 'root', path: [] },
    ]), { requestId: 'r' })
    assert.equal(problem.status, 422)
    assert.equal(problem.code, 'FCT_E042')
    assert.equal(problem.requestId, 'r')
    assert.deepEqual(problem.errors, [
      { pointer: '#/email', detail: 'Required' },
      { pointer: '#/items/0/qty', detail: 'Expected number' },
      { pointer: '#', detail: 'root' },
    ])
  })

  it('leaves an Error that only has the name, without a valid issues array, as 500 FCT_E049', () => {
    assert.equal(toProblemDetails(Object.assign(new Error('x'), { name: 'ValidationError' })).status, 500)
    assert.equal(toProblemDetails(Object.assign(new Error('x'), { name: 'ValidationError', issues: [{ path: [] }] })).status, 500)
  })

  it('still maps a plain Error to 500 FCT_E049', () => {
    assert.equal(toProblemDetails(new Error('boom')).code, 'FCT_E049')
  })
})

describe('Env.list and Env.json', () => {
  it('list splits on commas, trims, drops empty items and returns readonly strings', () => {
    const shape = defineEnv({ HOSTS: Env.list() })
    assert.deepEqual(loadEnv(shape, env({ HOSTS: ' a.test , ,b.test,' })).HOSTS, ['a.test', 'b.test'])
  })

  it('list honours separator, default and optional', () => {
    const shape = defineEnv({
      TAGS: Env.list({ separator: ';' }),
      ROLES: Env.list({ default: ['admin'] }),
      EXTRA: Env.list({ optional: true }),
    })
    const values = loadEnv(shape, env({ TAGS: 'x; y' }))
    assert.deepEqual(values.TAGS, ['x', 'y'])
    assert.deepEqual(values.ROLES, ['admin'])
    assert.equal(values.EXTRA, undefined)
  })

  it('json parses the value and reports a malformed one as FCT_E010 with the other problems', () => {
    const shape = defineEnv({ FLAGS: Env.json(), PORT: Env.number() })
    assert.deepEqual(loadEnv(shape, env({ FLAGS: '{"a":1}', PORT: '80' })).FLAGS, { a: 1 })
    try {
      loadEnv(shape, env({ FLAGS: '{bad', PORT: 'x' }))
      assert.fail('expected FCT_E010')
    } catch (error) {
      assert.ok(error instanceof FactoriaError)
      assert.equal(error.code, 'FCT_E010')
      assert.equal(Array.isArray(error.meta.issues) ? error.meta.issues.length : -1, 2)
    }
  })

  it('json validates with schema, infers output type, and masks secret errors/metadata', () => {
    const cfgSchema: StandardSchemaV1<unknown, { readonly host: string; readonly port: number }> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate(value) {
          if (typeof value !== 'object' || value === null || Array.isArray(value)) {
            return { issues: [{ message: 'expected object' }] }
          }
          const rec = value as Record<string, unknown>
          const issues: StandardSchemaV1.Issue[] = []
          if (typeof rec.host !== 'string') issues.push({ path: ['host'], message: `expected string, got ${String(rec.host)}` })
          if (typeof rec.port !== 'number') issues.push({ path: ['port'], message: `expected number, got ${String(rec.port)}` })
          if (issues.length > 0) return { issues }
          return { value: { host: rec.host as string, port: rec.port as number } }
        },
      },
    }
    const shape = defineEnv({
      CFG: Env.json({ schema: cfgSchema }),
      SECRET_CFG: Env.json({ schema: cfgSchema, secret: true }),
    })
    assert.equal(shape.shape.CFG.secret, false)
    assert.equal(shape.shape.SECRET_CFG.secret, true)

    const loaded = loadEnv(
      shape,
      env({
        CFG: '{"host":"localhost","port":8080}',
        SECRET_CFG: '{"host":"db.internal","port":5432}',
      }),
    )
    const port: number = loaded.CFG.port
    assert.equal(port, 8080)
    assert.equal(loaded.SECRET_CFG.host, 'db.internal')

    try {
      loadEnv(
        shape,
        env({
          CFG: '{"host":123}',
          SECRET_CFG: '{"host":"super-secret-leak","port":"bad-secret-value"}',
        }),
      )
      assert.fail('expected FCT_E010')
    } catch (error) {
      assert.ok(error instanceof FactoriaError)
      assert.equal(error.code, 'FCT_E010')
      assert.match(error.message, /CFG: host: expected string, got 123; port: expected number, got undefined/)
      assert.match(error.message, /SECRET_CFG: failed validation at: port/)
      assert.ok(!error.message.includes('bad-secret-value'))
    }
  })
})

describe('withTempDir', () => {
  it('removes the directory after success and after a throw, and resolves with the result', async () => {
    let seen = ''
    const result = await withTempDir('fct-test-', (path) => {
      seen = path
      return 42
    })
    assert.equal(result, 42)
    assert.equal(existsSync(seen), false)
    await assert.rejects(withTempDir('fct-test-', (path) => {
      seen = path
      throw new Error('work failed')
    }), /work failed/)
    assert.equal(existsSync(seen), false)
  })
})

describe('withAbort', () => {
  it('rejects with the reason when the signal is already aborted', async () => {
    const reason = new Error('stop')
    await assert.rejects(withAbort(AbortSignal.abort(reason), Promise.resolve(1)), (error) => error === reason)
  })

  it('rejects with the reason on abort, and with the reason when the promise fails after abort', async () => {
    const controller = new AbortController()
    const pending = withAbort(controller.signal, new Promise<number>(() => {}))
    controller.abort(new Error('late'))
    await assert.rejects(pending, /late/)
  })

  it('settles like the promise when no abort happens', async () => {
    assert.equal(await withAbort(new AbortController().signal, Promise.resolve('ok')), 'ok')
  })
})

describe('mapConcurrent', () => {
  it('keeps input order and never exceeds the limit', async () => {
    let running = 0
    let peak = 0
    const out = await mapConcurrent([1, 2, 3, 4, 5], 2, async (item) => {
      running += 1
      peak = Math.max(peak, running)
      await new Promise((resolve) => setTimeout(resolve, 5 * (6 - item)))
      running -= 1
      return item * 10
    })
    assert.deepEqual(out, [10, 20, 30, 40, 50])
    assert.equal(peak, 2)
  })

  it('on the first rejection starts no new items, waits for in-flight ones and rejects with that error', async () => {
    const started: number[] = []
    const error = new Error('first')
    await assert.rejects(mapConcurrent([0, 1, 2, 3], 2, async (item) => {
      started.push(item)
      if (item === 0) throw error
      await new Promise((resolve) => setTimeout(resolve, 10))
      return item
    }), (caught) => caught === error)
    assert.deepEqual(started, [0, 1])
  })

  it('on abort starts no new items and rejects with the reason', async () => {
    const controller = new AbortController()
    const started: number[] = []
    const reason = new Error('cancelled')
    const run = mapConcurrent([0, 1, 2], 1, async (item) => {
      started.push(item)
      if (item === 0) controller.abort(reason)
      return item
    }, { signal: controller.signal })
    await assert.rejects(run, (caught) => caught === reason)
    assert.deepEqual(started, [0])
  })

  it('refuses a limit that is not a positive integer with a RangeError', async () => {
    await assert.rejects(mapConcurrent([1], 0, (x) => x), RangeError)
    await assert.rejects(mapConcurrent([1], 1.5, (x) => x), RangeError)
  })
})

describe('sleep', () => {
  it('resolves after the delay and resolves early on abort without rejecting', async () => {
    await sleep(5)
    const controller = new AbortController()
    const start = performance.now()
    const waiting = sleep(5_000, { signal: controller.signal })
    setTimeout(() => controller.abort(new Error('stop')), 10)
    await waiting
    assert.ok(performance.now() - start < 1_000)
    await sleep(5_000, { signal: AbortSignal.abort() })
  })

  it('throws RangeError for negative, NaN or non-finite ms', () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => sleep(bad), RangeError)
    }
  })
})

describe('batchAsync', () => {
  it('groups sync and async iterables into arrays of size, keeping a trailing partial batch', async () => {
    async function* source() {
      for (const n of [1, 2, 3, 4, 5]) {
        await Promise.resolve()
        yield n
      }
    }
    const batches: number[][] = []
    for await (const batch of batchAsync(source(), 2)) batches.push(batch)
    assert.deepEqual(batches, [[1, 2], [3, 4], [5]])

    const empty: number[][] = []
    for await (const batch of batchAsync([], 3)) empty.push(batch)
    assert.deepEqual(empty, [])
  })

  it('throws RangeError when size is not a positive integer', () => {
    assert.throws(() => batchAsync([1], 0), RangeError)
    assert.throws(() => batchAsync([1], -2), RangeError)
    assert.throws(() => batchAsync([1], 1.5), RangeError)
  })
})
