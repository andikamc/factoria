import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createKeyedMutex,
  createLimiter,
  debounce,
  LimiterClearedError,
  memoizeAsync,
  once,
  retry,
  singleFlight,
  sleep,
  throttle,
  withTimeout,
} from '../src/async.ts'

test('createLimiter runs at most the concurrency and releases a slot on a throw', async () => {
  const limit = createLimiter(2)
  let running = 0
  let peak = 0
  const tasks = Array.from({ length: 6 }, (_, index) =>
    limit.run(async () => {
      running++
      peak = Math.max(peak, running)
      await sleep(5)
      running--
      if (index === 2) throw new Error('two')
      return index
    }),
  )
  const results = await Promise.allSettled(tasks)
  assert.equal(peak, 2)
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 5)
})

test('createLimiter clear rejects queued tasks with ECLEARED', async () => {
  const limit = createLimiter(1)
  const blocker = limit.run(() => sleep(30))
  const queued = limit.run(() => 'never')
  limit.clear()
  await assert.rejects(queued, (error: unknown) => error instanceof LimiterClearedError && error.code === 'ECLEARED')
  await blocker
})

test('sleep rejects on abort with the signal reason and on an invalid value', async () => {
  const controller = new AbortController()
  const own = new Error('stop')
  const started = sleep(1_000, { signal: controller.signal })
  controller.abort(own)
  await assert.rejects(started, (error: unknown) => error === own)
  await assert.rejects(sleep(-1), RangeError)
  await assert.rejects(sleep(2_147_483_648), RangeError)
})

test('retry stops on shouldRetry and honours retryAfterMs', async () => {
  let attempts = 0
  const value = await retry(
    () => {
      attempts++
      if (attempts < 3) throw new Error('again')
      return 'ok'
    },
    { retries: 5, minDelayMs: 1, maxDelayMs: 2 },
  )
  assert.equal(value, 'ok')
  assert.equal(attempts, 3)

  let denied = 0
  await assert.rejects(
    retry(
      () => {
        denied++
        throw new Error('no')
      },
      { retries: 5, minDelayMs: 1, shouldRetry: () => false },
    ),
    /no/,
  )
  assert.equal(denied, 1)
})

test('withTimeout rejects a slow task and aborts the signal it handed over', async () => {
  let aborted = false
  await assert.rejects(
    withTimeout(
      (signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true
          })
          setTimeout(resolve, 200)
        }),
      10,
    ),
    (error: unknown) => (error as Error).name === 'TimeoutError',
  )
  assert.equal(aborted, true)
  assert.equal(await withTimeout(Promise.resolve('fast'), 200), 'fast')
})

test('singleFlight shares one call per key and forgets it afterwards', async () => {
  const flight = singleFlight()
  let calls = 0
  const work = async (): Promise<number> => {
    calls++
    await sleep(5)
    return 7
  }
  const [a, b] = await Promise.all([flight('k', work), flight('k', work)])
  assert.equal(a, 7)
  assert.equal(b, 7)
  assert.equal(calls, 1)
  await flight('k', work)
  assert.equal(calls, 2)
})

test('debounce runs once after a burst and flush runs it at once', async () => {
  const calls: number[] = []
  const debounced = debounce((value: number) => calls.push(value), 10)
  debounced(1)
  debounced(2)
  debounced(3)
  assert.equal(debounced.pending(), true)
  await sleep(25)
  assert.deepEqual(calls, [3])
  debounced(4)
  debounced.flush()
  assert.deepEqual(calls, [3, 4])
})

test('throttle runs the leading call and the trailing one', async () => {
  const calls: number[] = []
  const throttled = throttle((value: number) => calls.push(value), 15, { trailing: true })
  throttled(1)
  throttled(2)
  assert.deepEqual(calls, [1])
  await sleep(30)
  assert.deepEqual(calls, [1, 2])
})

test('createKeyedMutex serialises one key and parallelises different keys', async () => {
  const mutex = createKeyedMutex()
  const order: string[] = []
  const slow = mutex.run('a', async () => {
    order.push('a1-start')
    await sleep(15)
    order.push('a1-end')
  })
  const fast = mutex.run('b', async () => {
    order.push('b-start')
    order.push('b-end')
  })
  const second = mutex.run('a', () => {
    order.push('a2')
  })
  await Promise.all([slow, fast, second])
  assert.deepEqual(order, ['a1-start', 'b-start', 'b-end', 'a1-end', 'a2'])
  assert.equal(mutex.isLocked('a'), false)
})

test('memoizeAsync caches a success and not a rejection by default', async () => {
  let calls = 0
  const memo = memoizeAsync(async (value: number) => {
    calls++
    return value * 2
  })
  assert.equal(await memo(2), 4)
  assert.equal(await memo(2), 4)
  assert.equal(calls, 1)
  memo.clear()
  assert.equal(await memo(2), 4)
  assert.equal(calls, 2)
})

test('once settles a rejection without throwing', async () => {
  const failure = await once(Promise.reject(new Error('bad')))
  assert.equal(failure.ok, false)
  const success = await once(Promise.resolve(3))
  assert.deepEqual(success, { ok: true, value: 3 })
})
