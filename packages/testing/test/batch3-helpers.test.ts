import assert, { AssertionError } from 'node:assert/strict'
import { writeFile } from '@factoria-js/support/fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { defineEnv, definePlugin, Env } from '@factoria-js/core'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { parseMultipart } from '@factoria-js/http'
import { csrf, csrfToken } from '@factoria-js/security'
import {
  assertSameResponse,
  createTestApp,
  createTestClient,
  fakeDatabase,
  fakeTime,
  readStreamUntil,
  runIsolated,
  spyDatabase,
  tempDir,
  waitFor,
} from '../src/index.ts'

describe('TestAppOptions.replacePlugins', () => {
  it('replaces a plugin in an array and keeps plugin order', async () => {
    const order: string[] = []
    const real = definePlugin({
      name: '@acme/mailer',
      boot() {
        order.push('real')
      },
    })
    const fake = definePlugin({
      name: '@acme/mailer',
      boot() {
        order.push('fake')
      },
    })
    const other = definePlugin({
      name: '@acme/other',
      boot() {
        order.push('other')
      },
    })

    await using testApp = await createTestApp({
      plugins: [real(), other()],
      replacePlugins: { '@acme/mailer': fake() },
    })
    assert.equal(testApp.app.state, 'ready')
    assert.deepEqual(order, ['fake', 'other'])
  })

  it('replaces a plugin after resolving the plugins(env) function', async () => {
    const seen: unknown[] = []
    const real = definePlugin({
      name: '@acme/service',
      register() {
        seen.push('real')
      },
    })
    const stub = definePlugin({
      name: '@acme/service',
      register() {
        seen.push('stub')
      },
    })

    await using testApp = await createTestApp({
      env: defineEnv({ FEATURE: Env.boolean({ default: true }) }),
      plugins: (env) => {
        seen.push(env.FEATURE)
        return [{ plugin: real(), scope: 'global' }]
      },
      replacePlugins: { '@acme/service': stub() },
    })
    assert.equal(testApp.app.state, 'ready')
    assert.deepEqual(seen, [true, 'stub'])
  })

  it('throws when replacePlugins names an unknown plugin', async () => {
    const stub = definePlugin({ name: '@acme/missing' })
    const present = definePlugin({ name: '@acme/present' })
    await assert.rejects(
      createTestApp({
        plugins: [present()],
        replacePlugins: { '@acme/typo': stub() },
      }),
      /replacePlugins: unknown plugin "@acme\/typo".*@acme\/present/,
    )
    await assert.rejects(
      createTestApp({ replacePlugins: { '@acme/nope': stub() } }),
      /replacePlugins: unknown plugin "@acme\/nope".*\(none\)/,
    )
  })
})

describe('multipart requests', () => {
  it('builds a real FormData body with fields and files parsed by @factoria-js/http', async () => {
    await using testApp = await createTestApp({
      routes: (router) => {
        router.post('/upload', async ({ request }) => {
          const fields: Record<string, string> = {}
          const files: { name: string; filename: string; type: string; text: string }[] = []
          for await (const part of parseMultipart(request)) {
            if (part.kind === 'field') {
              fields[part.name] = part.value
            } else {
              const text = await new Response(part.stream).text()
              files.push({ name: part.name, filename: part.filename, type: part.type, text })
            }
          }
          return { fields, files }
        })
      },
    })

    const response = await testApp.http.post('/upload', {
      multipart: {
        fields: { title: 'Avatar', folder: 'profiles' },
        files: [
          { name: 'note.txt', bytes: 'hello world', type: 'text/plain' },
          { field: 'avatar', name: 'pic.bin', bytes: new Uint8Array([65, 66, 67]) },
        ],
      },
    })

    response.assertStatus(200).assertJson({
      fields: { title: 'Avatar', folder: 'profiles' },
      files: [
        { name: 'file', filename: 'note.txt', type: 'text/plain', text: 'hello world' },
        { name: 'avatar', filename: 'pic.bin', type: 'application/octet-stream', text: 'ABC' },
      ],
    })
  })

  it('rejects combining multipart with json, form, or body', async () => {
    const client = createTestClient(async () => new Response('ok'))
    await assert.rejects(client.post('/', { multipart: {}, json: {} }), /only one of/)
    await assert.rejects(client.post('/', { multipart: {}, form: {} }), /only one of/)
    await assert.rejects(client.post('/', { multipart: {}, body: 'x' }), /only one of/)
  })
})

describe('testApp.listen()', () => {
  it('listens on a real socket and closes on listener.close() and testApp.close()', async () => {
    let url1 = ''
    let url2 = ''
    {
      await using testApp = await createTestApp({
        routes: (router) => {
          router.get('/hello', () => ({ ok: true }))
        },
      })
      const first = await testApp.listen({ host: '127.0.0.1' })
      url1 = first.url
      assert.match(url1, /^http:\/\/127\.0\.0\.1:\d+$/)
      const res1 = await fetch(`${url1}/hello`)
      assert.equal(res1.status, 200)
      assert.deepEqual(await res1.json(), { ok: true })
      await first.close()
      await assert.rejects(fetch(`${url1}/hello`))

      const second = await testApp.listen()
      url2 = second.url
      const res2 = await fetch(`${url2}/hello`)
      assert.equal(res2.status, 200)
      await res2.body?.cancel()
    }
    await assert.rejects(fetch(`${url2}/hello`))
  })
})

describe('assertSameResponse()', () => {
  it('matches responses after normalizing volatileKeys, volatilePatterns, and literals', async () => {
    const a = new Response(
      JSON.stringify({
        id: '11111111-1111-4111-8111-111111111111',
        createdAt: '2026-01-01T00:00:00.000Z',
        note: 'token=tok-aaa for item 101',
        items: [{ id: 1, label: 'first' }],
      }),
      {
        status: 201,
        headers: {
          'content-type': 'application/json',
          location: '/items/101',
          'x-request-id': 'req-1',
        },
      },
    )
    const b = new Response(
      JSON.stringify({
        id: '22222222-2222-4222-8222-222222222222',
        createdAt: '2026-11-26T12:34:56.789Z',
        note: 'token=tok-bbb for item 202',
        items: [{ id: 2, label: 'first' }],
      }),
      {
        status: 201,
        headers: {
          'content-type': 'application/json',
          location: '/items/202',
          'x-request-id': 'req-2',
        },
      },
    )

    await assertSameResponse(a, b, {
      volatileKeys: ['id', 'createdAt'],
      volatilePatterns: [/\d+/],
      literals: ['tok-aaa', 'tok-bbb'],
    })
    assert.equal(a.bodyUsed, false)
    assert.equal(b.bodyUsed, false)
  })

  it('compares TestResponse and text bodies and reports clear diffs on mismatch', async () => {
    const client = createTestClient(async (request) => {
      const url = new URL(request.url)
      if (url.pathname === '/a') {
        return new Response('line 1\nactual line 2', { status: 200, headers: { 'content-type': 'text/plain', 'x-mode': 'fast' } })
      }
      return new Response('line 1\nexpected line 2', { status: 404, headers: { 'content-type': 'text/plain', 'x-mode': 'slow' } })
    })

    const actual = await client.get('/a')
    const expected = await client.get('/b')

    await assert.rejects(
      assertSameResponse(actual, expected, { headers: ['content-type', 'x-mode'] }),
      (error: unknown) =>
        error instanceof AssertionError &&
        error.message.includes('status: expected 404, got 200') &&
        error.message.includes('header "x-mode": expected "slow", got "fast"') &&
        error.message.includes('body line 2:'),
    )
  })

  it('reports JSON key and value diffs clearly', async () => {
    const actual = Response.json({ user: { name: 'Ana', role: 'member' } })
    const expected = Response.json({ user: { name: 'Ana', role: 'admin' } })
    await assert.rejects(
      assertSameResponse(actual, expected),
      (error: unknown) => error instanceof AssertionError && error.message.includes('$.user.role'),
    )
  })
})

describe('CookieTestClient csrfFrom() and postForm()', () => {
  it('extracts hidden inputs across attribute orders and posts urlencoded forms with CSRF protection', async () => {
    await using testApp = await createTestApp({
      routes: (router) => {
        router.group({ use: [csrf({ secret: 'test-secret-key-for-batch-3' })] }, (group) => {
          group.get('/form', (ctx) => {
            const token = csrfToken(ctx)
            return new Response(
              `<form method="post"><input value='${token}' name="_csrf" type="hidden"><input type="hidden" name="custom_csrf" value="val&amp;1"></form>`,
              { headers: { 'content-type': 'text/html' } },
            )
          })
          group.post('/submit', async ({ request }) => {
            const params = new URLSearchParams(await request.text())
            return { title: params.get('title'), hasCsrf: params.has('_csrf') }
          })
        })
      },
    })

    const cookies = testApp.http.withCookies().withHeaders({ 'x-extra': '1' })
    const custom = await cookies.csrfFrom('/form', 'custom_csrf')
    assert.equal(custom, 'val&1')

    const res = await cookies.postForm('/submit', { title: 'Hello' }, { csrf: { from: '/form' } })
    res.assertStatus(200).assertJson({ title: 'Hello', hasCsrf: true })

    const explicitToken = await cookies.csrfFrom('/form')
    const res2 = await cookies.postForm('/submit', { title: 'World' }, { csrf: explicitToken })
    res2.assertStatus(200).assertJson({ title: 'World', hasCsrf: true })
  })

  it('throws a clear error when the hidden input is absent', async () => {
    await using testApp = await createTestApp({
      routes: (router) => {
        router.get('/empty', () => new Response('<form><input type="text" name="_csrf" value="x"></form>', { headers: { 'content-type': 'text/html' } }))
      },
    })
    const cookies = testApp.http.withCookies()
    await assert.rejects(cookies.csrfFrom('/empty'), /csrfFrom: hidden input "_csrf" not found in GET \/empty \(status 200\)/)
  })
})

describe('waitFor()', () => {
  it('polls until condition returns a defined non-false value', async () => {
    let count = 0
    const value = await waitFor(
      () => {
        count += 1
        return count >= 3 ? `ready-${count}` : false
      },
      { intervalMs: 1, timeoutMs: 500 },
    )
    assert.equal(value, 'ready-3')
  })

  it('retries thrown errors and attaches the last error on timeout', async () => {
    await assert.rejects(
      waitFor(
        () => {
          throw new Error('still pending')
        },
        { timeoutMs: 40, intervalMs: 5, message: () => 'custom timeout' },
      ),
      (error: unknown) =>
        error instanceof Error &&
        error.message === 'custom timeout' &&
        error.cause instanceof Error &&
        error.cause.message === 'still pending',
    )
  })

  it('works with fakeTime()', async (t) => {
    using time = fakeTime({ mock: t.mock })
    let ready = false
    setTimeout(() => {
      ready = true
    }, 50)
    const waiting = waitFor(() => ready, { timeoutMs: 200, intervalMs: 20 })
    await Promise.resolve()
    time.advance(60)
    assert.equal(await waiting, true)
  })
})

describe('fakeDatabase() and spyDatabase()', () => {
  it('fakeDatabase records query/rawQuery/stream calls and throws clear errors when unstubbed', async () => {
    const bare = fakeDatabase()
    await assert.rejects(bare.query('SELECT * FROM users WHERE id = ?', [1]), /fakeDatabase: query\(\) is not stubbed/)
    await assert.rejects(bare.rawQuery('SELECT 1'), /fakeDatabase: query\(\) is not stubbed/)
    assert.throws(() => bare.stream('SELECT * FROM logs'), /fakeDatabase: stream\(\) is not stubbed/)
    await assert.rejects(bare.transaction(), /fakeDatabase: transaction\(\) is not stubbed/)
    assert.throws(() => bare.from('users'), /fakeDatabase: from\("users"\) is not stubbed/)
    assert.throws(() => bare.connection('replica'), /fakeDatabase: connection\("replica"\) is not stubbed/)
    assert.throws(() => bare.schema.hasTable('users'), /fakeDatabase: schema\.hasTable\(\) is not stubbed/)
    assert.deepEqual(bare.queries, [
      { sql: 'SELECT * FROM users WHERE id = ?', bindings: [1] },
      { sql: 'SELECT 1', bindings: [] },
      { sql: 'SELECT * FROM logs', bindings: [] },
    ])
    bare.clear()
    assert.equal(bare.queries.length, 0)

    const stubbed = fakeDatabase({
      query: async (sql, bindings) => ({ rows: [{ sql, count: bindings.length }], rowCount: 0, insertId: undefined }),
      async *stream() {
        yield { id: 1 }
      },
      transaction: (async <T>(work?: (trx: never) => Promise<T>) => {
        if (work === undefined) throw new Error('expected callback')
        return work({} as never)
      }) as typeof bare.transaction,
    })
    const result = await stubbed.query('SELECT ?', ['a'])
    assert.deepEqual(result.rows, [{ sql: 'SELECT ?', count: 1 }])
    const streamed: unknown[] = []
    for await (const row of stubbed.stream('SELECT * FROM t')) streamed.push(row)
    assert.deepEqual(streamed, [{ id: 1 }])
    assert.equal(await stubbed.transaction(async () => 'committed'), 'committed')
  })

  it('spyDatabase wraps a real Database and records query, rawQuery, stream, from, schema, and transaction', async () => {
    const manager = createDatabaseManager(
      defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }),
    )
    try {
      const spy = spyDatabase(manager)
      for (const sql of spy.schema
        .createTable('items', (table) => {
          table.increments()
          table.string('name')
        })
        .toSQL()) {
        await spy.query(sql)
      }
      assert.equal(await spy.schema.hasTable('items'), true)
      await spy.from('items').insert({ name: 'alpha' })
      const rows = await spy.from('items').where('name', 'alpha').get()
      assert.equal(rows.length, 1)
      await spy.rawQuery('SELECT * FROM items WHERE name = ?', ['alpha'])
      await spy.transaction(async (trx) => {
        await trx.query('INSERT INTO items (name) VALUES (?)', ['beta'])
      })
      const streamed: unknown[] = []
      for await (const row of spy.stream('SELECT * FROM items')) {
        streamed.push(row)
      }
      assert.equal(streamed.length, 2)

      assert.ok(spy.queries.some((q) => q.sql.toLowerCase().includes('create table')))
      assert.ok(spy.queries.some((q) => q.sql.includes('sqlite_master') && q.bindings[0] === 'items'))
      assert.ok(spy.queries.some((q) => q.sql.includes('"items"') && q.bindings[0] === 'alpha'))
      assert.ok(spy.queries.some((q) => q.sql === 'SELECT * FROM items WHERE name = ?' && q.bindings[0] === 'alpha'))
      assert.ok(spy.queries.some((q) => q.sql === 'INSERT INTO items (name) VALUES (?)' && q.bindings[0] === 'beta'))
      assert.ok(spy.queries.some((q) => q.sql === 'SELECT * FROM items'))

      spy.clear()
      assert.equal(spy.queries.length, 0)
    } finally {
      await manager.close()
    }
  })
})

describe('readStreamUntil()', () => {
  it('reads chunks until string or RegExp matches and cancels the rest of the stream', async () => {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder()
        controller.enqueue(enc.encode('data: hello\n\n'))
        setTimeout(() => {
          controller.enqueue(enc.encode('data: done\n\n'))
        }, 15)
      },
      cancel() {
        cancelled = true
      },
    })
    const response = new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    const text = await readStreamUntil(response, /done/g, { timeoutMs: 500 })
    assert.equal(text, 'data: hello\n\ndata: done\n\n')
    assert.equal(cancelled, true)
  })

  it('rejects on timeout or EOF without a match', async () => {
    let cancelled = false
    const hanging = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: partial\n\n'))
      },
      cancel() {
        cancelled = true
      },
    })
    await assert.rejects(
      readStreamUntil(new Response(hanging), 'never', { timeoutMs: 30 }),
      /timed out after 30 ms.*partial/,
    )
    assert.equal(cancelled, true)

    const ended = new Response('data: only-one\n\n')
    await assert.rejects(readStreamUntil(ended, 'missing', { timeoutMs: 200 }), /stream ended before matching/)
  })
})

describe('runIsolated()', () => {
  it('spawns process.execPath with args and maxOldSpaceSizeMb and captures output', async () => {
    await using dir = await tempDir('isolated-')
    const script = join(dir.path, 'child.ts')
    await writeFile(
      script,
      [
        "console.log(JSON.stringify({ argv: process.argv.slice(2), execArgv: process.execArgv }))",
        "console.error('err-line')",
      ].join('\n'),
    )
    const result = await runIsolated(script, ['--flag', 'val'], { maxOldSpaceSizeMb: 128 })
    assert.equal(result.code, 0)
    assert.equal(result.stderr.trim(), 'err-line')
    assert.ok(result.ms >= 0)
    const parsed = JSON.parse(result.stdout) as { argv: string[]; execArgv: string[] }
    assert.deepEqual(parsed.argv, ['--flag', 'val'])
    assert.ok(parsed.execArgv.includes('--max-old-space-size=128'))
  })

  it('captures non-zero exit codes and enforces timeoutMs', async () => {
    await using dir = await tempDir('isolated-fail-')
    const failScript = join(dir.path, 'fail.ts')
    await writeFile(failScript, 'process.exit(3)')
    const failed = await runIsolated(failScript)
    assert.equal(failed.code, 3)

    const slowScript = join(dir.path, 'slow.ts')
    await writeFile(slowScript, 'setTimeout(() => {}, 10_000)')
    await assert.rejects(runIsolated(slowScript, [], { timeoutMs: 50 }), /timed out after 50 ms/)
  })
})
