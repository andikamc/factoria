import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { requestLog, serverErrorLog } from '../src/index.ts'
import { createTestServer, readJson } from './helpers.ts'

function handled(lines: Record<string, unknown>[]): Record<string, unknown>[] {
  return lines.filter((line) => line.msg === 'Request handled')
}

describe('requestLog', () => {
  it('logs one Request handled line with id, method, path, route pattern, status and duration', async () => {
    const server = await createTestServer({ plugins: [requestLog()], register: (router) => router.get('/users/:id', () => 'ok') })
    const response = await server.request('/users/7?token=abc123')
    assert.equal(response.status, 200)
    const lines = handled(server.logs.lines)
    assert.equal(lines.length, 1)
    const line = lines[0]!
    assert.equal(line.requestId, response.headers.get('x-request-id'))
    assert.equal(line.method, 'GET')
    assert.equal(line.path, '/users/7')
    assert.equal(line.route, '/users/:id')
    assert.equal(line.status, 200)
    assert.equal(typeof line.ms, 'number')
  })

  it('never logs the query string, headers or body', async () => {
    const server = await createTestServer({ plugins: [requestLog()], register: (router) => router.post('/x', () => 'ok') })
    await server.request('/x?token=abc123', { method: 'POST', headers: { authorization: 'Bearer top-secret' }, body: 'password=hunter2' })
    const text = JSON.stringify(server.logs.lines)
    assert.ok(!text.includes('abc123'))
    assert.ok(!text.includes('top-secret'))
    assert.ok(!text.includes('hunter2'))
  })

  it('skips the health probes by default, and honours skipPaths', async () => {
    const server = await createTestServer({
      plugins: [requestLog({ skipPaths: ['/quiet'] })],
      register: (router) => {
        router.get('/quiet', () => 'ok')
        router.get('/loud', () => 'ok')
      },
    })
    await server.request('/quiet')
    await server.request('/loud')
    assert.deepEqual(handled(server.logs.lines).map((line) => line.path), ['/loud'])

    const defaults = await createTestServer({ plugins: [requestLog()], register: (router) => router.get('/health/live', () => 'ok') })
    await defaults.request('/health/live')
    await defaults.request('/health/ready')
    assert.equal(handled(defaults.logs.lines).length, 0)
  })

  it('never changes the response', async () => {
    const server = await createTestServer({ plugins: [requestLog()], register: (router) => router.get('/n', () => Response.json({ n: 1 }, { status: 201 })) })
    const response = await server.request('/n')
    assert.equal(response.status, 201)
    assert.deepEqual(await readJson(response), { n: 1 })
  })
})

describe('serverErrorLog', () => {
  it('logs a 5xx a handler returned, with the error message from its JSON body', async () => {
    const server = await createTestServer({
      plugins: [serverErrorLog()],
      register: (router) => router.get('/down', () => Response.json({ error: 'upstream unavailable' }, { status: 503 })),
    })
    const response = await server.request('/down?token=abc123')
    assert.equal(response.status, 503)
    const lines = server.logs.lines.filter((line) => line.msg === 'Request returned a server error')
    assert.equal(lines.length, 1)
    assert.equal(lines[0]?.status, 503)
    assert.equal(lines[0]?.message, 'upstream unavailable')
    assert.equal(lines[0]?.path, '/down')
    assert.equal(lines[0]?.requestId, response.headers.get('x-request-id'))
    assert.ok(!JSON.stringify(server.logs.lines).includes('abc123'))
  })

  it('reads detail or message when error is absent, and leaves the body readable', async () => {
    const server = await createTestServer({
      plugins: [serverErrorLog()],
      register: (router) => {
        router.get('/detail', () => Response.json({ detail: 'pool exhausted' }, { status: 500 }))
        router.get('/plain', () => new Response('boom', { status: 500 }))
      },
    })
    const detail = await server.request('/detail')
    assert.deepEqual(await readJson(detail), { detail: 'pool exhausted' })
    await server.request('/plain')
    const lines = server.logs.lines.filter((line) => line.msg === 'Request returned a server error')
    assert.equal(lines[0]?.message, 'pool exhausted')
    assert.equal(lines[1]?.message, undefined)
  })

  it('does not log a thrown 5xx a second time, and never logs 4xx', async () => {
    const server = await createTestServer({
      plugins: [serverErrorLog()],
      register: (router) => {
        router.get('/throw', () => {
          throw new Error('kaboom')
        })
        router.get('/missing-body', () => new Response(null, { status: 404 }))
      },
    })
    await server.request('/throw')
    await server.request('/missing-body')
    assert.equal(server.logs.lines.filter((line) => line.msg === 'Request returned a server error').length, 0)
  })
})
