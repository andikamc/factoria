import assert from 'node:assert/strict'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, it } from 'node:test'
import './augment.ts'
import { EventEmitter, TRACING_CHANNELS, createHookRegistry, traceAsync, tracingChannels } from '../src/index.ts'
import { withOwner } from '../src/hooks.ts'

const app = {} as never

describe('hooks', () => {
  it('runs on-listeners sequentially, in order, and awaits each', async () => {
    const hooks = createHookRegistry()
    const log: string[] = []
    hooks.on('app:booting', async () => {
      log.push('a:start')
      await sleep(10)
      log.push('a:end')
    })
    hooks.on('app:booting', () => void log.push('b'))
    await hooks.emit('app:booting', app)
    assert.deepEqual(log, ['a:start', 'a:end', 'b'])
  })

  it('unsubscribe is idempotent', async () => {
    const hooks = createHookRegistry()
    let calls = 0
    const off = hooks.on('app:booted', () => void calls++)
    await hooks.emit('app:booted', app)
    off()
    off()
    await hooks.emit('app:booted', app)
    assert.equal(calls, 1)
  })

  it('filters pass the first argument from listener to listener', async () => {
    const hooks = createHookRegistry()
    hooks.filter('audit:recorded', (entry) => ({ action: `${entry.action}1` }))
    hooks.filter('audit:recorded', async (entry) => ({ action: `${entry.action}2` }))
    assert.deepEqual(await hooks.applyFilters('audit:recorded', { action: 'x' }), { action: 'x12' })
  })

  it('interceptors stop at the first defined result', async () => {
    const hooks = createHookRegistry()
    const log: string[] = []
    hooks.intercept('app:ready', () => void log.push('first'))
    hooks.intercept('app:ready', () => void log.push('second'))
    assert.equal(await hooks.runInterceptors('app:ready', app), undefined)
    assert.deepEqual(log, ['first', 'second'])
  })

  it('tracks owners and scoped() only reaches allowed owners', async () => {
    const hooks = createHookRegistry()
    const fired: string[] = []
    hooks.on('app:ready', () => void fired.push('app'))
    withOwner(hooks, 'pluginA').on('app:ready', () => void fired.push('A'))
    withOwner(hooks, 'pluginB').on('app:ready', () => void fired.push('B'))
    assert.deepEqual(
      hooks.listeners('app:ready').map((l) => l.owner),
      [undefined, 'pluginA', 'pluginB'],
    )
    assert.equal(hooks.listeners('app:booted').length, 0)
    await hooks.scoped((owner) => owner === 'pluginB').emit('app:ready', app)
    assert.deepEqual(fired, ['B'])
  })
})

describe('hook index', () => {
  it('only reaches listeners of the requested name and kind', async () => {
    const hooks = createHookRegistry()
    const log: string[] = []
    hooks.on('app:booted', () => void log.push('on:booted'))
    hooks.on('app:ready', () => void log.push('on:ready'))
    hooks.filter('app:booted', (value) => value)
    await hooks.emit('app:booted', app)
    assert.deepEqual(log, ['on:booted'])
    assert.equal(await hooks.runInterceptors('app:booted', app), undefined)
  })

  it('resolves empty hooks without running listeners', async () => {
    const hooks = createHookRegistry()
    const marker = { app: 'x' }
    await assert.doesNotReject(hooks.emit('app:booting', app))
    assert.equal(await hooks.applyFilters('audit:recorded', marker as never), marker)
    assert.equal(await hooks.runInterceptors('app:ready', app), undefined)
  })

  it('a listener removed during emit still runs in that emit, and is gone afterwards', async () => {
    const hooks = createHookRegistry()
    const log: string[] = []
    const removal = { unsubscribe: (): void => {} }
    hooks.on('app:booted', () => {
      log.push('first')
      removal.unsubscribe()
    })
    removal.unsubscribe = hooks.on('app:booted', () => void log.push('second'))
    await hooks.emit('app:booted', app)
    assert.deepEqual(log, ['first', 'second'])
    log.length = 0
    await hooks.emit('app:booted', app)
    assert.deepEqual(log, ['first'])
  })

  it('a listener added during emit does not run in that emit', async () => {
    const hooks = createHookRegistry()
    const log: string[] = []
    hooks.on('app:booted', () => {
      log.push('first')
      hooks.on('app:booted', () => void log.push('late'))
    })
    await hooks.emit('app:booted', app)
    assert.deepEqual(log, ['first'])
    await hooks.emit('app:booted', app)
    assert.deepEqual(log, ['first', 'first', 'late'])
  })

  it('scoped() keeps only allowed owners and keeps registration order', async () => {
    const hooks = createHookRegistry()
    const log: string[] = []
    withOwner(hooks, 'a').filter('audit:recorded', (entry) => ({ action: `${entry.action}a` }))
    hooks.filter('audit:recorded', (entry) => ({ action: `${entry.action}-` }))
    withOwner(hooks, 'b').filter('audit:recorded', (entry) => ({ action: `${entry.action}b` }))
    withOwner(hooks, 'c').intercept('app:ready', () => void log.push('c'))
    assert.deepEqual(await hooks.scoped((owner) => owner !== 'b').applyFilters('audit:recorded', { action: 'x' }), { action: 'xa-' })
    assert.deepEqual(await hooks.scoped((owner) => owner === 'z').applyFilters('audit:recorded', { action: 'x' }), { action: 'x' })
    assert.equal(await hooks.scoped(() => false).runInterceptors('app:ready', app), undefined)
    assert.deepEqual(log, [])
  })
})

describe('events', () => {
  it('delivers typed payloads to on() and once() listeners', async () => {
    const emitter = new EventEmitter()
    const seen: string[] = []
    emitter.on('user:created', (payload) => void seen.push(`on:${payload.id}`))
    emitter.once('user:created', async (payload) => void seen.push(`once:${payload.id}`))
    await emitter.emit('user:created', { id: '1' })
    await emitter.emit('user:created', { id: '2' })
    assert.deepEqual(seen, ['on:1', 'once:1', 'on:2'])
    assert.equal(emitter.listenerCount('user:created'), 1)
  })

  it('off(), unsubscribe and clear() remove listeners', async () => {
    const emitter = new EventEmitter()
    let calls = 0
    const listener = () => void calls++
    emitter.on('user:created', listener)
    emitter.off('user:created', listener)
    const unsubscribe = emitter.on('user:deleted', listener)
    unsubscribe()
    await emitter.emit('user:created', { id: '1' })
    await emitter.emit('user:deleted', { id: '1' })
    assert.equal(calls, 0)
    emitter.on('user:created', listener)
    emitter.clear()
    assert.equal(emitter.listenerCount('user:created'), 0)
  })

  it('runs every listener, then rejects with the first error', async () => {
    const emitter = new EventEmitter()
    const log: string[] = []
    emitter.on('user:created', () => {
      throw new Error('first')
    })
    emitter.on('user:created', () => void log.push('second ran'))
    await assert.rejects(emitter.emit('user:created', { id: '1' }), { message: 'first' })
    assert.deepEqual(log, ['second ran'])
  })
})

describe('tracing channels', () => {
  it('exposes a TracingChannel per published name', () => {
    assert.equal(tracingChannels.httpRequest.start.name, `tracing:${TRACING_CHANNELS.httpRequest}:start`)
  })

  it('a subscriber using only node:diagnostics_channel sees start, end, asyncStart, asyncEnd', async () => {
    const events: string[] = []
    const names = ['start', 'end', 'asyncStart', 'asyncEnd', 'error'] as const
    const handlers = names.map((name) => {
      const channel = `tracing:factoria:db.query:${name}`
      const handler = () => void events.push(name)
      subscribe(channel, handler)
      return [channel, handler] as const
    })
    try {
      const result = await traceAsync(TRACING_CHANNELS.dbQuery, { sql: 'select 1' }, async () => {
        await sleep(1)
        return 7
      })
      assert.equal(result, 7)
      assert.deepEqual(events, ['start', 'end', 'asyncStart', 'asyncEnd'])
    } finally {
      for (const [channel, handler] of handlers) unsubscribe(channel, handler)
    }
  })

  it('publishes error and still rejects when the traced function fails', async () => {
    const events: string[] = []
    const handlers = (['error', 'asyncEnd'] as const).map((name) => {
      const channel = `tracing:factoria:job.process:${name}`
      const handler = () => void events.push(name)
      subscribe(channel, handler)
      return [channel, handler] as const
    })
    try {
      await assert.rejects(
        traceAsync(TRACING_CHANNELS.jobProcess, {}, async () => {
          throw new Error('job failed')
        }),
        { message: 'job failed' },
      )
      assert.deepEqual(events, ['error', 'asyncEnd'])
    } finally {
      for (const [channel, handler] of handlers) unsubscribe(channel, handler)
    }
  })

  it('runs the function untouched when nobody subscribes', async () => {
    assert.equal(await traceAsync(TRACING_CHANNELS.viewRender, {}, async () => 'plain'), 'plain')
  })
})
