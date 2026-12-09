import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { inspector } from '../src/index.ts'
import type { Inspector, InspectorEntry } from '../src/index.ts'

const routes = (router: { get(path: string, handler: () => unknown): void }) => {
  router.get('/hello', () => ({ ok: true }))
  router.get('/boom', () => {
    throw new Error('kaboom')
  })
}

describe('inspector', () => {
  it('records requests, exceptions, queries and custom entries in local, with secrets redacted', async () => {
    await using test = await createTestApp({ environment: 'local', plugins: [http(), inspector()], routes } as never)
    await test.http.get('/hello')
    await test.http.get('/boom')
    const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
    try {
      await db.rawQuery('select 1 as one')
    } finally {
      await db.close()
    }
    const recorder = test.app.container.make('inspector' as never) as Inspector
    recorder.record('mail', { to: 'ann@example.test', subject: 'Hi', password: 'hunter2' })

    const entries = (await test.http.get('/_inspector/entries')).json<InspectorEntry[]>()
    const types = new Set(entries.map((entry) => entry.type))
    for (const type of ['request', 'exception', 'query', 'mail']) assert.ok(types.has(type), `${type} recorded: ${[...types].join(', ')}`)
    assert.ok(entries.some((entry) => entry.type === 'request' && entry.data.path === '/boom' && entry.data.status === 500))
    assert.ok(entries.some((entry) => entry.type === 'query' && entry.data.sql === 'select 1 as one'))
    assert.equal(entries.find((entry) => entry.type === 'mail')?.data.password, '[redacted]')
    ;(await test.http.get('/_inspector')).assertStatus(200)
  })

  it('acceptance: the dashboard is unreachable in production without the gate', async () => {
    await using closed = await createTestApp({ environment: 'production', plugins: [http(), inspector()], routes } as never)
    ;(await closed.http.get('/_inspector')).assertStatus(404)
    ;(await closed.http.get('/_inspector/entries')).assertStatus(404)

    await using gated = await createTestApp({ environment: 'production', plugins: [http(), inspector({ gate: (ctx) => ctx.headers.get('x-admin') === 'yes' })], routes } as never)
    ;(await gated.http.get('/_inspector')).assertStatus(404)
    ;(await gated.http.get('/_inspector', { headers: { 'x-admin': 'yes' } })).assertStatus(200)
  })

  it('serves the dashboard only for loopback or allowed Host names (DNS rebinding)', async () => {
    await using test = await createTestApp({ environment: 'local', plugins: [http(), inspector({ hosts: ['.dev.test'] })], routes } as never)
    for (const host of ['localhost', '127.0.0.1:3000', '[::1]:3000', 'app.localhost', 'app.dev.test']) {
      ;(await test.http.get('/_inspector', { headers: { host } })).assertStatus(200)
      ;(await test.http.get('/_inspector/entries', { headers: { host } })).assertStatus(200)
    }
    for (const host of ['attacker.test', '192.168.1.10']) {
      ;(await test.http.get('/_inspector', { headers: { host } })).assertStatus(404)
      ;(await test.http.get('/_inspector/entries', { headers: { host } })).assertStatus(404)
    }
  })

  it('a non-allowed Host stays 404 even when the gate passes', async () => {
    await using gated = await createTestApp({ environment: 'production', plugins: [http(), inspector({ gate: () => true })], routes } as never)
    ;(await gated.http.get('/_inspector', { headers: { host: 'attacker.test' } })).assertStatus(404)
    ;(await gated.http.get('/_inspector', { headers: { host: 'localhost' } })).assertStatus(200)
  })

  it('prunes old entries and keeps a bounded ring buffer', async () => {
    await using test = await createTestApp({ environment: 'local', plugins: [http(), inspector({ limit: 5 })], routes } as never)
    const recorder = test.app.container.make('inspector' as never) as Inspector
    for (let index = 0; index < 12; index++) recorder.record('log', { index })
    assert.equal(recorder.list().length, 5)
    assert.equal(recorder.list()[0]?.data.index, 11, 'newest first')
    assert.equal(recorder.prune(60_000), 0, 'recent entries stay')
    assert.equal(recorder.prune(-1), 5, 'entries older than the cutoff go')
  })
})
