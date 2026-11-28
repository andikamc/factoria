import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Container } from '@factoria-js/core'
import { createTestApp } from '@factoria-js/testing'
import { cache, defineCacheConfig, memoryStore } from '../src/index.ts'

describe('cache() with a function config', () => {
  it('calls the function once, with the container, when the cache singleton is first made', async () => {
    let calls = 0
    let seen: Container | undefined
    await using app = await createTestApp({
      plugins: [
        cache((container: Container) => {
          calls += 1
          seen = container
          return defineCacheConfig({ default: 'm', stores: { m: memoryStore() } })
        }),
      ],
    })
    const manager = app.app.container.make('cache')
    assert.equal(seen, app.app.container)
    assert.deepEqual(manager.names, ['m'])
    app.app.container.make('cache')
    assert.equal(calls, 1, 'the config function runs once, when the singleton is first made')
  })
})
