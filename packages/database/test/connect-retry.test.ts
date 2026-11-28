import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { isTransientConnectError, retryDelays } from '../src/index.ts'
import { resolveConnectRetry, transientConnectError, withConnectRetry } from '../src/retry.ts'

const unavailable = (cause: unknown, attempts: number) => new FactoriaError('FCT_E122', `refused after ${attempts}`, { cause, meta: { attempts } })
const engineError = (fields: Record<string, unknown>) => Object.assign(new Error(String(fields.message ?? 'engine error')), fields)

describe('connect retry: classification', () => {
  it('slot exhaustion on MySQL/MariaDB and PostgreSQL is transient', () => {
    for (const code of ['ER_CON_COUNT_ERROR', 'ER_TOO_MANY_USER_CONNECTIONS', 'ER_USER_LIMIT_REACHED', '53300']) {
      assert.equal(transientConnectError(engineError({ code })), 'exhausted', code)
    }
    for (const errno of [1040, 1203, 1226]) assert.equal(transientConnectError(engineError({ errno })), 'exhausted', String(errno))
  })

  it('connect timeouts are transient', () => {
    assert.equal(transientConnectError(engineError({ code: 'ETIMEDOUT' })), 'timeout')
    assert.equal(transientConnectError(new Error('timeout expired')), 'timeout')
    assert.equal(transientConnectError(new Error('timeout exceeded when trying to connect')), 'timeout')
  })

  it('wrong credentials, unknown database, refused socket and query errors are not', () => {
    for (const code of ['ER_ACCESS_DENIED_ERROR', 'ER_BAD_DB_ERROR', 'ECONNREFUSED', 'ENOTFOUND', '28P01', '3D000', 'ER_DUP_ENTRY', '23505']) {
      assert.equal(isTransientConnectError(engineError({ code })), false, code)
    }
    assert.equal(isTransientConnectError(undefined), false)
    assert.equal(isTransientConnectError('ER_CON_COUNT_ERROR'), false)
  })
})

describe('connect retry: backoff bounds', () => {
  it('defaults: 5 attempts, 4 waits, total ≤ 2 s, growing caps', () => {
    const retry = resolveConnectRetry(undefined, 'mysql')
    assert.deepEqual(retry, { attempts: 5, maxMs: 2000 })
    for (const random of [() => 0, () => 0.5, () => 0.999_999, Math.random]) {
      const delays = retryDelays(retry as { attempts: number; maxMs: number }, random)
      assert.equal(delays.length, 4)
      assert.ok(delays.reduce((a, b) => a + b, 0) <= 2000)
      delays.forEach((delay, index) => {
        const cap = 100 * 2 ** index
        assert.ok(delay >= cap / 2 && delay <= cap, `wait ${index} = ${delay}, cap ${cap}`)
      })
    }
  })

  it('never exceeds maxMs, even with many attempts', () => {
    for (let run = 0; run < 200; run++) {
      const delays = retryDelays({ attempts: 20, maxMs: 750 })
      assert.ok(delays.reduce((a, b) => a + b, 0) <= 750)
    }
    assert.deepEqual(retryDelays({ attempts: 5, maxMs: 0 }), [])
  })

  it('validates attempts and maxMs', () => {
    assert.equal(resolveConnectRetry(false, 'mysql'), false)
    assert.throws(() => resolveConnectRetry({ attempts: 0 }, 'mysql'), { code: 'FCT_E070' })
    assert.throws(() => resolveConnectRetry({ attempts: 1.5 }, 'mysql'), { code: 'FCT_E070' })
    assert.throws(() => resolveConnectRetry({ maxMs: -1 }, 'postgres'), { code: 'FCT_E070' })
  })
})

describe('connect retry: runner', () => {
  const noSleep = { sleep: async () => undefined, random: () => 0.5 }

  it('turns a burst of refusals into a success', async () => {
    let calls = 0
    const result = await withConnectRetry(
      { attempts: 5, maxMs: 2000 },
      async () => {
        if (++calls < 3) throw engineError({ code: 'ER_CON_COUNT_ERROR', errno: 1040 })
        return 'connection'
      },
      unavailable,
      noSleep,
    )
    assert.equal(result, 'connection')
    assert.equal(calls, 3)
  })

  it('throws FCT_E122 with the cause once attempts are spent', async () => {
    let calls = 0
    const cause = engineError({ code: '53300', message: 'sorry, too many clients already' })
    await assert.rejects(
      withConnectRetry({ attempts: 4, maxMs: 2000 }, async () => {
        calls++
        throw cause
      }, unavailable, noSleep),
      (error: FactoriaError) => error.code === 'FCT_E122' && error.status === 503 && error.cause === cause && error.meta.attempts === 4,
    )
    assert.equal(calls, 4)
  })

  it('rethrows a non-transient error at once, without retrying', async () => {
    let calls = 0
    const denied = engineError({ code: 'ER_ACCESS_DENIED_ERROR' })
    await assert.rejects(withConnectRetry({ attempts: 5, maxMs: 2000 }, async () => {
      calls++
      throw denied
    }, unavailable, noSleep), (error) => error === denied)
    assert.equal(calls, 1)
  })

  it('repeats a connect timeout once at most', async () => {
    let calls = 0
    await assert.rejects(withConnectRetry({ attempts: 5, maxMs: 2000 }, async () => {
      calls++
      throw engineError({ code: 'ETIMEDOUT' })
    }, unavailable, noSleep), { code: 'FCT_E122' })
    assert.equal(calls, 2)
  })

  it('with retry off, the first refusal propagates unchanged', async () => {
    let calls = 0
    const refusal = engineError({ code: 'ER_CON_COUNT_ERROR' })
    await assert.rejects(withConnectRetry(false, async () => {
      calls++
      throw refusal
    }, unavailable), (error) => error === refusal)
    assert.equal(calls, 1)
  })

  it('really waits between attempts, within the budget', async () => {
    const waits: number[] = []
    const started = Date.now()
    // random() = 0 pins each wait to half its cap (50 ms, then 100 ms), so the count does not depend on runner timing.
    await assert.rejects(withConnectRetry({ attempts: 3, maxMs: 1000 }, async () => {
      throw engineError({ code: 'ER_TOO_MANY_USER_CONNECTIONS' })
    }, unavailable, { random: () => 0, sleep: async (ms) => {
      waits.push(ms)
      await new Promise((resolve) => setTimeout(resolve, ms))
    } }), { code: 'FCT_E122' })
    assert.deepEqual(waits, [50, 100])
    assert.ok(Date.now() - started < 2000)
  })
})
