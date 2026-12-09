import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import { createKeyedMutex, createLimiter, debounce, memoizeAsync, once, retry, singleFlight, sleep, throttle, waitFor, withTimeout } from '../src/async.ts'

const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Runs a retry that always fails with four attempts and returns the delays it waited. */
async function backoffDelays(jitter: 'full' | 'equal' | 'none', random: () => number): Promise<number[]> {
  const delays: number[] = []
  await assert.rejects(retry(async () => { throw new Error('x') }, {
    retries: 4,
    minDelayMs: 100,
    maxDelayMs: 10_000,
    factor: 2,
    jitter,
    random,
    onRetry: (_error, _attempt, delayMs) => delays.push(delayMs),
  }))
  return delays
}

/** A tiny seeded PRNG so jitter tests are deterministic. */
function seeded(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff
    return state / 0x80000000
  }
}

describe('async: createLimiter', () => {
  it('never runs more than the concurrency at once across 50 random-length tasks', async () => {
    const limiter = createLimiter(4)
    const random = seeded(7)
    let running = 0
    let peak = 0
    const jobs = Array.from({ length: 50 }, (_, index) =>
      limiter.run(async () => {
        running += 1
        peak = Math.max(peak, running)
        await tick(Math.floor(random() * 5))
        running -= 1
        return index
      }),
    )
    const results = await Promise.all(jobs)
    assert.equal(peak, 4)
    assert.deepEqual(results, Array.from({ length: 50 }, (_, index) => index))
    assert.equal(limiter.active, 0)
    assert.equal(limiter.pending, 0)
  })

  it('starts queued tasks in FIFO order', async () => {
    const limiter = createLimiter(1)
    const order: number[] = []
    await Promise.all([1, 2, 3, 4].map((n) => limiter.run(async () => {
      await tick(1)
      order.push(n)
    })))
    assert.deepEqual(order, [1, 2, 3, 4])
  })

  it('releases the slot when a task throws synchronously', async () => {
    const limiter = createLimiter(1)
    await assert.rejects(limiter.run(() => { throw new Error('sync') }), { message: 'sync' })
    assert.equal(limiter.active, 0)
    assert.equal(await limiter.run(() => 'next'), 'next')
  })

  it('clear() rejects queued tasks with ECLEARED and leaves the running one alone', async () => {
    const limiter = createLimiter(1)
    const running = limiter.run(async () => {
      await tick(5)
      return 'done'
    })
    const queued = limiter.run(() => 'never')
    assert.equal(limiter.pending, 1)
    limiter.clear()
    await assert.rejects(queued, { code: 'ECLEARED' })
    assert.equal(await running, 'done')
  })

  it('rejects an invalid concurrency with RangeError', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) assert.throws(() => createLimiter(bad), RangeError)
  })
})

describe('async: retry', () => {
  it('succeeds on the third attempt', async () => {
    const attempts: number[] = []
    const value = await retry(async (attempt) => {
      attempts.push(attempt)
      if (attempt < 3) throw new Error(`fail ${attempt}`)
      return 'ok'
    }, { minDelayMs: 0 })
    assert.equal(value, 'ok')
    assert.deepEqual(attempts, [1, 2, 3])
  })

  it('gives up after retries+1 attempts and rejects with the last error itself', async () => {
    let calls = 0
    await assert.rejects(retry(async () => {
      calls += 1
      throw new Error(`attempt ${calls}`)
    }, { retries: 3, minDelayMs: 0 }), { message: 'attempt 4' })
    assert.equal(calls, 4)
  })

  it('stops at once when shouldRetry declines', async () => {
    let calls = 0
    await assert.rejects(retry(async () => {
      calls += 1
      throw new Error('fatal')
    }, { minDelayMs: 0, shouldRetry: () => false }), { message: 'fatal' })
    assert.equal(calls, 1)
  })

  it('keeps exponential backoff bounds per jitter mode with a seeded random', async () => {
    // Caps are 100, 200, 400, 800.
    assert.deepEqual(await backoffDelays('none', () => 0.5), [100, 200, 400, 800])
    const full = await backoffDelays('full', seeded(1))
    full.forEach((delay, index) => assert.ok(delay >= 0 && delay <= 100 * 2 ** index, `full jitter ${delay} within cap`))
    const equal = await backoffDelays('equal', seeded(2))
    equal.forEach((delay, index) => assert.ok(delay >= 50 * 2 ** index && delay <= 100 * 2 ** index, `equal jitter ${delay} within bounds`))
  })

  it('honours retryAfterMs and caps it at maxDelayMs', async () => {
    const delays: number[] = []
    let calls = 0
    await retry(async () => {
      calls += 1
      if (calls < 3) throw new Error('429')
      return 'ok'
    }, {
      jitter: 'none',
      retryAfterMs: (error) => ((error as Error).message === '429' ? (calls === 1 ? 250 : 999_999) : undefined),
      maxDelayMs: 1000,
      onRetry: (_error, _attempt, delayMs) => delays.push(delayMs),
    })
    assert.deepEqual(delays, [250, 1000])
  })

  it('rejects with signal.reason when aborted during backoff', async () => {
    const controller = new AbortController()
    const reason = new Error('stop now')
    const pending = retry(async () => { throw new Error('x') }, { minDelayMs: 10_000, jitter: 'none', signal: controller.signal })
    await tick(5)
    controller.abort(reason)
    await assert.rejects(pending, (thrown: unknown) => thrown === reason)
  })

  it('validates options', async () => {
    await assert.rejects(retry(async () => 1, { retries: -1 }), RangeError)
    await assert.rejects(retry(async () => 1, { minDelayMs: Number.NaN }), RangeError)
    await assert.rejects(retry(async () => 1, { factor: 0.5 }), RangeError)
    await assert.rejects(retry(async () => 1, { jitter: 'wide' as 'full' }), TypeError)
  })
})

describe('async: withTimeout', () => {
  it('resolves with the value when the work finishes in time', async () => {
    assert.equal(await withTimeout(tick(1).then(() => 'fast'), 1000), 'fast')
  })

  it('rejects with code ETIMEDOUT and aborts the signal passed to the work', async () => {
    let seen: AbortSignal | undefined
    await assert.rejects(withTimeout((signal) => {
      seen = signal
      return new Promise<never>(() => undefined)
    }, 5), { code: 'ETIMEDOUT' })
    assert.equal(seen?.aborted, true)
  })

  it('uses the custom error when given one', async () => {
    const custom = new Error('too slow')
    await assert.rejects(withTimeout(new Promise<never>(() => undefined), 5, { error: () => custom }), (thrown: unknown) => thrown === custom)
  })

  it('aborts the work when the outer signal aborts, and rejects with its reason', async () => {
    const controller = new AbortController()
    const reason = new Error('caller left')
    let seen: AbortSignal | undefined
    const pending = withTimeout((signal) => {
      seen = signal
      return new Promise<never>(() => undefined)
    }, 60_000, { signal: controller.signal })
    controller.abort(reason)
    await assert.rejects(pending, (thrown: unknown) => thrown === reason)
    assert.equal(seen?.aborted, true)
  })

  it('leaves no active timer once settled', async () => {
    const before = process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length
    await withTimeout(tick(1), 60_000)
    const after = process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length
    assert.equal(after, before)
    await assert.rejects(withTimeout(new Promise<never>(() => undefined), 1))
    assert.equal(process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length, before)
  })
})

describe('async: singleFlight', () => {
  it('dedupes 10 concurrent calls into one execution', async () => {
    const flight = singleFlight<string, number>()
    let runs = 0
    const results = await Promise.all(Array.from({ length: 10 }, () => flight('k', async () => {
      runs += 1
      await tick(5)
      return 42
    })))
    assert.equal(runs, 1)
    assert.deepEqual(results, Array(10).fill(42))
    assert.equal(flight.size, 0)
  })

  it('shares a failure, then the next call runs fresh', async () => {
    const flight = singleFlight<string, number>()
    let runs = 0
    const failing = async (): Promise<number> => {
      runs += 1
      await tick(1)
      throw new Error('nope')
    }
    const first = flight('k', failing)
    const second = flight('k', failing)
    await assert.rejects(first, { message: 'nope' })
    await assert.rejects(second, { message: 'nope' })
    assert.equal(runs, 1)
    assert.equal(await flight('k', async () => 7), 7)
  })

  it('runs different keys independently', async () => {
    const flight = singleFlight<string, string>()
    const [a, b] = await Promise.all([flight('a', async () => 'A'), flight('b', async () => 'B')])
    assert.deepEqual([a, b], ['A', 'B'])
  })
})

describe('async: debounce', () => {
  it('calls once after the quiet period with the latest arguments', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const fn = mock.fn((_value: number) => undefined)
    const run = debounce(fn, 100)
    run(1)
    t.mock.timers.tick(50)
    run(2)
    t.mock.timers.tick(99)
    assert.equal(fn.mock.callCount(), 0)
    t.mock.timers.tick(1)
    assert.equal(fn.mock.callCount(), 1)
    assert.deepEqual(fn.mock.calls[0]?.arguments, [2])
  })

  it('leading calls at once and trailing does not repeat a single call', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const fn = mock.fn((_value: number) => undefined)
    const run = debounce(fn, 100, { leading: true })
    run(1)
    assert.equal(fn.mock.callCount(), 1)
    t.mock.timers.tick(200)
    assert.equal(fn.mock.callCount(), 1)
    // run(2) starts a new burst, so it fires at once; run(3) is the trailing call of that burst.
    run(2)
    assert.equal(fn.mock.callCount(), 2)
    run(3)
    t.mock.timers.tick(100)
    assert.equal(fn.mock.callCount(), 3)
    assert.deepEqual(fn.mock.calls[2]?.arguments, [3])
  })

  it('maxWaitMs forces a call during a constant stream of calls', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const fn = mock.fn((_value: number) => undefined)
    const run = debounce(fn, 100, { maxWaitMs: 250 })
    for (let i = 0; i < 6; i++) {
      run(i)
      t.mock.timers.tick(60)
    }
    assert.equal(fn.mock.callCount(), 1)
    assert.deepEqual(fn.mock.calls[0]?.arguments, [4])
  })

  it('cancel() drops the queued call and clears the timers', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const fn = mock.fn(() => undefined)
    const run = debounce(fn, 100, { maxWaitMs: 200 })
    run()
    assert.equal(run.pending(), true)
    run.cancel()
    assert.equal(run.pending(), false)
    t.mock.timers.tick(1000)
    assert.equal(fn.mock.callCount(), 0)
  })

  it('flush() runs the queued call now', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const fn = mock.fn((_value: string) => undefined)
    const run = debounce(fn, 100)
    run('x')
    run.flush()
    assert.equal(fn.mock.callCount(), 1)
    t.mock.timers.tick(1000)
    assert.equal(fn.mock.callCount(), 1)
  })
})

describe('async: throttle', () => {
  it('runs leading and trailing once per window', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const fn = mock.fn((_value: number) => undefined)
    const run = throttle(fn, 100)
    run(1)
    run(2)
    run(3)
    assert.equal(fn.mock.callCount(), 1)
    assert.deepEqual(fn.mock.calls[0]?.arguments, [1])
    t.mock.timers.tick(100)
    assert.equal(fn.mock.callCount(), 2)
    assert.deepEqual(fn.mock.calls[1]?.arguments, [3])
    t.mock.timers.tick(100)
    assert.equal(fn.mock.callCount(), 2)
  })

  it('trailing-only defers the first call to the end of the window', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const fn = mock.fn((_value: number) => undefined)
    const run = throttle(fn, 100, { leading: false })
    run(1)
    assert.equal(fn.mock.callCount(), 0)
    t.mock.timers.tick(100)
    assert.equal(fn.mock.callCount(), 1)
  })

  it('cancel() clears the window and the queued call', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const fn = mock.fn(() => undefined)
    const run = throttle(fn, 100)
    run()
    run()
    run.cancel()
    assert.equal(run.pending(), false)
    t.mock.timers.tick(1000)
    assert.equal(fn.mock.callCount(), 1)
  })

  it('rejects when neither leading nor trailing is set', () => {
    assert.throws(() => throttle(() => undefined, 100, { leading: false, trailing: false }), RangeError)
    assert.throws(() => debounce(() => undefined, 100, { leading: false, trailing: false }), RangeError)
  })
})

describe('async: createKeyedMutex', () => {
  it('runs same-key tasks one at a time in FIFO order', async () => {
    const mutex = createKeyedMutex<string>()
    let running = 0
    let peak = 0
    const order: number[] = []
    await Promise.all([1, 2, 3].map((n) => mutex.run('a', async () => {
      running += 1
      peak = Math.max(peak, running)
      await tick(5)
      order.push(n)
      running -= 1
    })))
    assert.equal(peak, 1)
    assert.deepEqual(order, [1, 2, 3])
  })

  it('runs different keys in parallel', async () => {
    const mutex = createKeyedMutex<string>()
    let running = 0
    let peak = 0
    await Promise.all(['a', 'b', 'c'].map((key) => mutex.run(key, async () => {
      running += 1
      peak = Math.max(peak, running)
      await tick(5)
      running -= 1
    })))
    assert.equal(peak, 3)
  })

  it('removes a key when its queue empties, so size returns to 0', async () => {
    const mutex = createKeyedMutex<number>()
    await Promise.all(Array.from({ length: 100 }, (_, index) => mutex.run(index % 10, () => index)))
    assert.equal(mutex.size, 0)
    assert.equal(mutex.isLocked(3), false)
  })

  it('reports isLocked while a task is running or queued', async () => {
    const mutex = createKeyedMutex<string>()
    const first = mutex.run('k', () => tick(5))
    const second = mutex.run('k', () => undefined)
    assert.equal(mutex.isLocked('k'), true)
    assert.equal(mutex.size, 1)
    await Promise.all([first, second])
    assert.equal(mutex.isLocked('k'), false)
  })

  it('a throwing task rejects its own call and releases the key', async () => {
    const mutex = createKeyedMutex<string>()
    await assert.rejects(mutex.run('k', () => { throw new Error('boom') }), { message: 'boom' })
    await assert.rejects(mutex.run('k', async () => { throw new Error('async boom') }), { message: 'async boom' })
    assert.equal(await mutex.run('k', () => 'next'), 'next')
    assert.equal(mutex.size, 0)
  })
})

describe('async: memoizeAsync', () => {
  it('shares one in-flight call between concurrent callers', async () => {
    let calls = 0
    const load = memoizeAsync(async (id: string) => {
      calls += 1
      await tick(5)
      return `value:${id}`
    })
    const results = await Promise.all([load('a'), load('a'), load('a')])
    assert.deepEqual(results, ['value:a', 'value:a', 'value:a'])
    assert.equal(calls, 1)
  })

  it('caches a resolved result by the first argument by default', async () => {
    let calls = 0
    const load = memoizeAsync((id: string) => {
      calls += 1
      return id.toUpperCase()
    })
    assert.equal(await load('x'), 'X')
    assert.equal(await load('x'), 'X')
    assert.equal(await load('y'), 'Y')
    assert.equal(calls, 2)
  })

  it('does not cache a rejection by default, so the next call retries', async () => {
    let calls = 0
    const load = memoizeAsync(async () => {
      calls += 1
      if (calls === 1) throw new Error('first fails')
      return 'ok'
    })
    await assert.rejects(load(), { message: 'first fails' })
    assert.equal(await load(), 'ok')
    assert.equal(calls, 2)
  })

  it('caches a rejection when cacheRejections is set', async () => {
    let calls = 0
    const load = memoizeAsync(async () => {
      calls += 1
      throw new Error(`fail ${calls}`)
    }, { cacheRejections: true })
    await assert.rejects(load(), { message: 'fail 1' })
    await assert.rejects(load(), { message: 'fail 1' })
    assert.equal(calls, 1)
  })

  it('a custom key function decides what counts as the same call', async () => {
    let calls = 0
    const load = memoizeAsync(async (user: { id: string }, _note: string) => {
      calls += 1
      return user.id
    }, { key: (user) => user.id })
    await load({ id: 'u1' }, 'first')
    await load({ id: 'u1' }, 'second')
    assert.equal(calls, 1)
  })

  it('clear() drops every result and delete() drops one key', async () => {
    let calls = 0
    const load = memoizeAsync((id: string) => {
      calls += 1
      return id
    })
    await load('a')
    await load('b')
    assert.equal(load.delete('a'), true)
    assert.equal(load.delete('a'), false)
    await load('a')
    assert.equal(calls, 3)
    load.clear()
    await load('b')
    assert.equal(calls, 4)
  })

  it('evicts the least recently used result beyond max', async () => {
    let calls = 0
    const load = memoizeAsync((id: string) => {
      calls += 1
      return id
    }, { max: 2 })
    await load('a')
    await load('b')
    await load('c')
    await load('a')
    assert.equal(calls, 4)
  })

  it('expires results after ttlMs', async () => {
    let calls = 0
    const load = memoizeAsync(() => {
      calls += 1
      return calls
    }, { ttlMs: 10 })
    assert.equal(await load(), 1)
    await tick(25)
    assert.equal(await load(), 2)
  })
})

describe('async: waitFor', () => {
  it('resolves with the first truthy value the predicate returns', async () => {
    let polls = 0
    const value = await waitFor(() => {
      polls += 1
      return polls >= 3 ? `ready:${polls}` : false
    }, { intervalMs: 1 })
    assert.equal(value, 'ready:3')
    assert.equal(polls, 3)
  })

  it('accepts an async predicate', async () => {
    assert.equal(await waitFor(async () => 42, { intervalMs: 1 }), 42)
  })

  it('never overlaps two predicate calls', async () => {
    let inFlight = 0
    let peak = 0
    let polls = 0
    await waitFor(async () => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      polls += 1
      await tick(5)
      inFlight -= 1
      return polls >= 4
    }, { intervalMs: 0 })
    assert.equal(peak, 1)
  })

  it('rejects with ETIMEDOUT when the timeout passes first', async () => {
    await assert.rejects(waitFor(() => false, { intervalMs: 1, timeoutMs: 20 }), { code: 'ETIMEDOUT' })
  })

  it('rejects with signal.reason when the signal aborts', async () => {
    const controller = new AbortController()
    const pending = waitFor(() => false, { intervalMs: 1, signal: controller.signal })
    controller.abort(new Error('stop waiting'))
    await assert.rejects(pending, { message: 'stop waiting' })
  })

  it('rejects at once when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('already'))
    let calls = 0
    await assert.rejects(waitFor(() => { calls += 1; return true }, { signal: controller.signal }), { message: 'already' })
    assert.equal(calls, 0)
  })

  it('rejects with the predicate error', async () => {
    await assert.rejects(waitFor(() => { throw new Error('bad predicate') }, { intervalMs: 1 }), { message: 'bad predicate' })
  })

  it('clears its timers on success, so a late timeout cannot reject', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const pending = waitFor(() => true, { timeoutMs: 100 })
    assert.equal(await pending, true)
    t.mock.timers.tick(1000)
  })
})

describe('async: sleep', () => {
  it('resolves after the delay', async () => {
    const started = Date.now()
    await sleep(20)
    assert.ok(Date.now() - started >= 15)
  })

  it('ms 0 resolves on a later macrotask, never synchronously', async () => {
    let resolved = false
    const pending = sleep(0).then(() => { resolved = true })
    assert.equal(resolved, false)
    await pending
    assert.equal(resolved, true)
  })

  it('rejects with signal.reason when the signal aborts during the wait', async () => {
    const controller = new AbortController()
    const reason = new Error('stop sleeping')
    const pending = sleep(10_000, { signal: controller.signal })
    controller.abort(reason)
    await assert.rejects(pending, (thrown) => thrown === reason)
  })

  it('rejects at once with signal.reason when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('already'))
    await assert.rejects(sleep(10_000, { signal: controller.signal }), { message: 'already' })
  })

  it('clears its timer when the signal aborts', async (t) => {
    const clear = t.mock.method(globalThis, 'clearTimeout')
    const controller = new AbortController()
    const pending = sleep(10_000, { signal: controller.signal })
    controller.abort(new Error('stop'))
    await assert.rejects(pending, { message: 'stop' })
    assert.equal(clear.mock.callCount(), 1)
  })

  it('rejects with RangeError for a negative, NaN or non-finite delay', () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) assert.throws(() => sleep(bad), RangeError)
  })
})

describe('async: once', () => {
  it('calls fn once and returns the same result afterwards', () => {
    const fn = mock.fn((x: number) => x * 2)
    const run = once(fn)
    assert.equal(run(4), 8)
    assert.equal(run(100), 8)
    assert.equal(fn.mock.callCount(), 1)
  })

  it('rethrows the same error on every later call without calling fn again', () => {
    const error = new Error('first')
    const fn = mock.fn((): number => { throw error })
    const run = once(fn)
    assert.throws(() => run(), (thrown) => thrown === error)
    assert.throws(() => run(), (thrown) => thrown === error)
    assert.equal(fn.mock.callCount(), 1)
  })

  it('returns the same promise for an async fn', async () => {
    const fn = mock.fn(async () => 'value')
    const run = once(fn)
    const first = run()
    assert.equal(run(), first)
    assert.equal(await first, 'value')
    assert.equal(fn.mock.callCount(), 1)
  })
})

describe('support: timer delays above 2^31-1 ms', () => {
  // Node turns such a delay into 1 ms, so a 30-day sleep or timeout would end at once; every helper refuses it instead.
  const tooLong = 2_147_483_648
  it('is refused by every helper that arms a timer', () => {
    assert.throws(() => sleep(tooLong), RangeError)
    assert.throws(() => withTimeout(Promise.resolve(1), tooLong), RangeError)
    assert.throws(() => debounce(() => undefined, tooLong), RangeError)
    assert.throws(() => debounce(() => undefined, 1, { maxWaitMs: tooLong }), RangeError)
    assert.throws(() => throttle(() => undefined, tooLong), RangeError)
    assert.throws(() => waitFor(() => true, { intervalMs: tooLong }), RangeError)
    assert.throws(() => waitFor(() => true, { timeoutMs: tooLong }), RangeError)
  })
  it('rejects retry with a maxDelayMs above the limit', async () => {
    await assert.rejects(retry(async () => 1, { maxDelayMs: tooLong }), RangeError)
  })
  it('accepts the largest valid delay', () => {
    const debounced = debounce(() => undefined, tooLong - 1)
    debounced.cancel()
  })
})
