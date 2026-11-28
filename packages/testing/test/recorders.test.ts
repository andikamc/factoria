import assert from 'node:assert/strict'
import { AssertionError } from 'node:assert'
import { describe, it } from 'node:test'
import { EventEmitter, createHookRegistry } from '@factoria-js/core'
import { captureLogs, fakeEvents, fakeTime, recordHooks } from '../src/index.ts'

declare module '@factoria-js/core' {
  interface Events {
    'order.placed': { id: number }
    'order.cancelled': { id: number }
  }
}

describe('captureLogs', () => {
  it('records parsed lines and filters by level and text', () => {
    const logs = captureLogs()
    logs.logger.debug('first thing')
    logs.logger.warn({ code: 'X' }, 'second thing')
    assert.equal(logs.records.length, 2)
    assert.equal(logs.records[1]?.code, 'X')
    assert.equal(logs.find('warn').length, 1)
    assert.equal(logs.find('warn', 'second').length, 1)
    assert.equal(logs.find('warn', 'first').length, 0)
    logs.clear()
    assert.equal(logs.records.length, 0)
  })

  it('respects the level and "silent"', () => {
    const warn = captureLogs('warn')
    warn.logger.info('skipped')
    warn.logger.error('kept')
    assert.deepEqual(warn.records.map((r) => r.msg), ['kept'])
    const silent = captureLogs('silent')
    silent.logger.fatal('nothing')
    assert.equal(silent.records.length, 0)
  })
})

describe('recordHooks', () => {
  it('records every on-emission of any hook name, in order, and still runs listeners', async () => {
    const registry = createHookRegistry()
    const recorder = recordHooks(registry)
    const seen: string[] = []
    registry.on('app:terminating', (_app, reason) => void seen.push(reason))
    const app = {} as never
    await registry.emit('app:terminating', app, 'one')
    await registry.emit('app:terminating', app, 'two')
    await registry.emit('app:booted', app)
    assert.deepEqual(seen, ['one', 'two'])
    assert.equal(recorder.count('app:terminating'), 2)
    assert.deepEqual(recorder.calls('app:terminating').map((args) => args[1]), ['one', 'two'])
    assert.equal(recorder.count('app:ready'), 0)
    assert.deepEqual(recorder.calls('app:ready'), [])
    recorder.clear()
    assert.equal(recorder.count('app:terminating'), 0)
  })

  it('does not record filters or interceptors, and stop() restores the registry', async () => {
    const registry = createHookRegistry()
    const original = registry.emit
    const recorder = recordHooks(registry)
    assert.notEqual(registry.emit, original)
    await registry.applyFilters('app:booted', {} as never)
    assert.equal(recorder.count('app:booted'), 0)
    recorder.stop()
    recorder.stop()
    await registry.emit('app:booted', {} as never)
    assert.equal(recorder.count('app:booted'), 0)
    assert.equal(registry.emit, original)
  })

  it('also records emissions through scoped() emitters, and stop() restores scoped()', async () => {
    const registry = createHookRegistry()
    const originalScoped = registry.scoped
    const recorder = recordHooks(registry)
    const seen: string[] = []
    registry.on('app:terminating', (_app, reason) => void seen.push(reason))
    await registry.scoped(() => true).emit('app:terminating', {} as never, 'scoped')
    assert.deepEqual(seen, ['scoped'])
    assert.equal(recorder.count('app:terminating'), 1)
    recorder.stop()
    assert.equal(registry.scoped, originalScoped)
    await registry.scoped(() => true).emit('app:terminating', {} as never, 'after')
    assert.equal(recorder.count('app:terminating'), 1)
  })

  it('stays inert but harmless when another wrapper sits on top at stop()', async () => {
    const registry = createHookRegistry()
    const first = recordHooks(registry)
    const second = recordHooks(registry)
    first.stop()
    await registry.emit('app:booted', {} as never)
    assert.equal(first.count('app:booted'), 0)
    assert.equal(second.count('app:booted'), 1)
    second.stop()
    await registry.emit('app:booted', {} as never)
    assert.equal(second.count('app:booted'), 1)
  })
})

describe('fakeEvents', () => {
  it('records payloads and lets listeners run', async () => {
    const emitter = new EventEmitter()
    const fake = fakeEvents(emitter)
    const heard: number[] = []
    emitter.on('order.placed', (payload) => void heard.push(payload.id))
    await emitter.emit('order.placed', { id: 1 })
    await emitter.emit('order.placed', { id: 2 })
    assert.deepEqual(heard, [1, 2])
    assert.deepEqual(fake.emitted('order.placed'), [{ id: 1 }, { id: 2 }])
    assert.deepEqual(fake.emitted('order.cancelled'), [])
    fake.assertEmitted('order.placed')
    fake.assertEmitted('order.placed', (payload) => payload.id === 2)
    fake.assertNotEmitted('order.cancelled')
  })

  it('throws AssertionErrors that name the event and the payloads', async () => {
    const emitter = new EventEmitter()
    const fake = fakeEvents(emitter)
    await emitter.emit('order.placed', { id: 7 })
    assert.throws(() => fake.assertEmitted('order.cancelled'), (error: unknown) => error instanceof AssertionError && /order\.cancelled/.test(error.message) && /none/.test(error.message))
    assert.throws(() => fake.assertEmitted('order.placed', (p) => p.id === 99), (error: unknown) => error instanceof AssertionError && /order\.placed/.test(error.message) && /id: 7/.test(error.message))
    assert.throws(() => fake.assertNotEmitted('order.placed'), (error: unknown) => error instanceof AssertionError && /order\.placed/.test(error.message) && /id: 7/.test(error.message))
  })

  it('swallow skips listeners; clear() and stop() work', async () => {
    const emitter = new EventEmitter()
    const fake = fakeEvents(emitter, { swallow: true })
    let calls = 0
    emitter.on('order.placed', () => void calls++)
    await emitter.emit('order.placed', { id: 1 })
    assert.equal(calls, 0)
    assert.equal(fake.emitted('order.placed').length, 1)
    fake.clear()
    assert.equal(fake.emitted('order.placed').length, 0)
    fake.stop()
    await emitter.emit('order.placed', { id: 2 })
    assert.equal(calls, 1)
    assert.equal(fake.emitted('order.placed').length, 0)
  })
})

describe('fakeTime', () => {
  it('starts at the default instant and advances with ms and duration strings', (t) => {
    const timers = fakeTime({ mock: t.mock })
    try {
      assert.equal(timers.now().toISOString(), '2026-01-01T00:00:00.000Z')
      const fired: string[] = []
      setTimeout(() => fired.push('1s'), 1000)
      setTimeout(() => fired.push('15m'), 15 * 60_000)
      timers.advance('999ms')
      assert.deepEqual(fired, [])
      timers.advance('1ms')
      assert.deepEqual(fired, ['1s'])
      timers.advance('15m')
      assert.deepEqual(fired, ['1s', '15m'])
      assert.equal(timers.now().toISOString(), '2026-01-01T00:15:01.000Z')
      timers.advance(0.5 * 1000)
      timers.advance('1.5h')
      timers.advance('1d')
      timers.advance(0)
      assert.equal(timers.now().toISOString(), '2026-01-02T01:45:01.500Z')
    } finally {
      timers.restore()
    }
  })

  it('set() jumps without running timers and runAll() runs the rest', (t) => {
    using timers = fakeTime({ mock: t.mock, now: '2030-05-05T00:00:00Z' })
    assert.equal(timers.now().getUTCFullYear(), 2030)
    let early = 0
    setTimeout(() => void early++, 60_000)
    timers.set(new Date('2031-01-01T00:00:00Z'))
    assert.equal(early, 0, 'set() does not run timers it jumps over')
    timers.set(Date.UTC(2032, 0, 1))
    assert.equal(timers.now().getUTCFullYear(), 2032)
    // node:test's runAll() cannot run a timer that set() jumped past, so schedule after the jump.
    let late = 0
    setTimeout(() => void late++, 60_000)
    timers.runAll()
    assert.equal(late, 1)
  })

  it('restore() is idempotent and brings the real clock back; dispose restores', (t) => {
    const before = Date.now()
    {
      using timers = fakeTime({ mock: t.mock, apis: ['Date'] })
      assert.equal(timers.now().getUTCFullYear(), 2026)
      timers.restore()
      timers.restore()
      assert.ok(Math.abs(Date.now() - before) < 5000)
    }
    {
      using fake = fakeTime({ mock: t.mock })
      assert.equal(fake.now().getUTCFullYear(), 2026)
    }
    assert.ok(Math.abs(Date.now() - before) < 5000)
  })

  it('works with the global mock.timers when no mock is passed', () => {
    const before = Date.now()
    const timers = fakeTime({ now: 0, apis: ['Date'] })
    assert.equal(Date.now(), 0)
    timers.restore()
    assert.ok(Math.abs(Date.now() - before) < 5000)
  })

  it('rejects bad durations and bad times with a TypeError naming the input', (t) => {
    using timers = fakeTime({ mock: t.mock })
    for (const bad of ['soon', '10', '1 s', '5w', '', '-1s', '1s ', 'ms']) {
      assert.throws(() => timers.advance(bad), (error: unknown) => error instanceof TypeError && error.message.includes(JSON.stringify(bad)))
    }
    assert.throws(() => timers.advance(-1), (error: unknown) => error instanceof TypeError && error.message.includes('-1'))
    assert.throws(() => timers.advance(Number.NaN), TypeError)
    assert.throws(() => timers.set('not a date'), (error: unknown) => error instanceof TypeError && error.message.includes('"not a date"'))
  })
})
