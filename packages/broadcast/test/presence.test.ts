import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, it } from 'node:test'
import { createApp } from '@factoria-js/core'
import { database, sqlite } from '@factoria-js/database'
import { broadcast, databaseBroadcast } from '../src/index.ts'
import type { BroadcastMessage } from '../src/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'fct-presence-'))
after(() => rmSync(dir, { recursive: true, force: true }))

async function waitFor(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** One app instance on the shared SQLite file, with presence enabled and fast timers. */
async function instance(file: string, presence: { heartbeatMs?: number; staleMs?: number } = {}) {
  const app = createApp({
    name: 'presence',
    environment: 'test',
    debug: false,
    processEnv: {},
    plugins: [
      database({ default: 'main', connections: { main: sqlite({ file }) } }),
      broadcast({
        driver: ({ make }) => databaseBroadcast({ database: () => make('db'), pollMs: 20 }),
        presence: { heartbeatMs: presence.heartbeatMs ?? 10_000, staleMs: presence.staleMs ?? 60_000 },
      }),
    ],
  })
  await app.run()
  const broadcaster = app.container.make('broadcast')
  const events: BroadcastMessage[] = []
  broadcaster.subscribe('presence:room', (message) => events.push(message))
  /** Resolves once every event published before this call has been delivered to this instance. */
  const settle = async (): Promise<void> => {
    const marker = `sync-${Math.random()}`
    await broadcaster.publish('presence:room', 'sync', marker)
    await waitFor(() => events.some((event) => event.payload === marker), 'the sync marker')
  }
  return { broadcaster, events, settle, shutdown: () => app.shutdown('done') }
}

it('here/joining/leaving work across two instances on one database', async () => {
  const file = join(dir, 'join.db')
  const one = await instance(file)
  const two = await instance(file)
  try {
    const ada = await one.broadcaster.presence.join('room', { id: 'ada', info: { name: 'Ada' } })
    await waitFor(() => two.events.some((event) => event.event === 'joining'), 'instance two to see ada joining')
    assert.deepEqual(two.events[0]?.payload, { id: 'ada', info: { name: 'Ada' } })

    const bud = await two.broadcaster.presence.join('room', { id: 'budi' })
    const here = await one.broadcaster.presence.here('room')
    assert.deepEqual(here.map((member) => member.id).toSorted(), ['ada', 'budi'])
    assert.deepEqual(here.find((member) => member.id === 'ada')?.info, { name: 'Ada' })

    await ada.leave()
    await waitFor(() => two.events.some((event) => event.event === 'leaving'), 'instance two to see ada leaving')
    assert.deepEqual(two.events.find((event) => event.event === 'leaving')?.payload, { id: 'ada', info: { name: 'Ada' } })
    assert.deepEqual((await two.broadcaster.presence.here('room')).map((member) => member.id), ['budi'])

    await ada.leave()
    await bud.leave()
    assert.deepEqual(await one.broadcaster.presence.here('room'), [])
  } finally {
    await one.shutdown()
    await two.shutdown()
  }
})

it('a second connection of one member does not announce joining or leaving again', async () => {
  const file = join(dir, 'twice.db')
  const one = await instance(file)
  try {
    const count = (event: string) => one.events.filter((message) => message.event === event).length
    const first = await one.broadcaster.presence.join('room', { id: 'ada' })
    const second = await one.broadcaster.presence.join('room', { id: 'ada' })
    await one.settle()
    assert.equal(count('joining'), 1)
    await first.leave()
    await one.settle()
    assert.equal(count('leaving'), 0, 'still present through the second connection')
    assert.equal((await one.broadcaster.presence.here('room')).length, 1)
    await second.leave()
    await one.settle()
    assert.equal(count('leaving'), 1)
  } finally {
    await one.shutdown()
  }
})

it('a connection that stops refreshing expires, and a heartbeat on another instance announces leaving', async () => {
  const file = join(dir, 'expiry.db')
  // `one` never heartbeats (its interval is long), so `ghost` goes stale; `two` sweeps every 50 ms.
  const one = await instance(file, { heartbeatMs: 60_000, staleMs: 150 })
  const two = await instance(file, { heartbeatMs: 50, staleMs: 150 })
  try {
    await one.broadcaster.presence.join('room', { id: 'ghost' })
    assert.equal((await two.broadcaster.presence.here('room')).length, 1)
    // Once the row is stale, `here` stops reporting it even before any instance cleans it up.
    await new Promise((resolve) => setTimeout(resolve, 250))
    assert.deepEqual(await two.broadcaster.presence.here('room'), [])
    // The sweep on `two` removes the stale row and announces it.
    await waitFor(() => two.events.some((event) => event.event === 'leaving' && (event.payload as { id: string }).id === 'ghost'), 'the leaving event for ghost')
  } finally {
    await one.shutdown()
    await two.shutdown()
  }
})

it('heartbeats keep a live connection present past staleMs', async () => {
  const file = join(dir, 'heartbeat.db')
  const one = await instance(file, { heartbeatMs: 40, staleMs: 200 })
  try {
    await one.broadcaster.presence.join('room', { id: 'alive' })
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.deepEqual((await one.broadcaster.presence.here('room')).map((member) => member.id), ['alive'])
  } finally {
    await one.shutdown()
  }
})

it('rejects presence calls when presence is not configured', async () => {
  const app = createApp({
    name: 'nopresence',
    environment: 'test',
    debug: false,
    processEnv: {},
    plugins: [
      database({ default: 'main', connections: { main: sqlite({ file: join(dir, 'none.db') }) } }),
      broadcast({ driver: ({ make }) => databaseBroadcast({ database: () => make('db') }) }),
    ],
  })
  await app.run()
  try {
    await assert.rejects(app.container.make('broadcast').presence.here('room'), /Presence needs a database/)
  } finally {
    await app.shutdown('done')
  }
})
