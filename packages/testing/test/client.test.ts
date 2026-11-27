import assert from 'node:assert/strict'
import { AssertionError } from 'node:assert'
import { describe, it } from 'node:test'
import { createTestClient } from '../src/index.ts'

const echo = async (request: Request): Promise<Response> =>
  Response.json({ method: request.method, url: request.url, type: request.headers.get('content-type'), body: await request.text(), h: request.headers.get('x-a') })

const problem = (body: unknown, type = 'application/problem+json; charset=utf-8', status = 400) =>
  createTestClient(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': type } })).get('/')

describe('createTestClient', () => {
  it('builds URLs from baseUrl and repeats array query keys', async () => {
    const client = createTestClient(echo, { baseUrl: 'https://example.test/api/' })
    const response = await client.get('/p', { query: { a: ['1', 2], b: 'x y' } })
    assert.equal(response.json<{ url: string }>().url, 'https://example.test/p?a=1&a=2&b=x+y')
    const dflt = await createTestClient(echo).get('/z')
    assert.equal(dflt.json<{ url: string }>().url, 'http://localhost/z')
  })

  it('encodes json and form bodies and keeps an explicit content-type', async () => {
    const client = createTestClient(echo)
    const json = (await client.post('/', { json: { a: 1 } })).json<{ type: string; body: string }>()
    assert.deepEqual([json.type, json.body], ['application/json', '{"a":1}'])
    const form = (await client.post('/', { form: { a: '1', b: 'x y' } })).json<{ type: string; body: string }>()
    assert.deepEqual([form.type, form.body], ['application/x-www-form-urlencoded', 'a=1&b=x+y'])
    const custom = (await client.post('/', { json: [], headers: { 'content-type': 'application/vnd.api+json' } })).json<{ type: string }>()
    assert.equal(custom.type, 'application/vnd.api+json')
    let aborted: boolean | undefined
    await createTestClient(async (request) => {
      aborted = request.signal.aborted
      return new Response('')
    }).get('/', { signal: AbortSignal.abort() })
    assert.equal(aborted, true)
  })

  it('allows only one of json, form and body', async () => {
    const client = createTestClient(echo)
    await assert.rejects(client.post('/', { json: {}, form: {} }), TypeError)
    await assert.rejects(client.post('/', { json: {}, body: 'x' }), /only one of/)
  })

  it('merges default headers and lets request headers win', async () => {
    const client = createTestClient(echo, { headers: { 'x-a': '1' } })
    assert.equal((await client.get('/')).json<{ h: string }>().h, '1')
    assert.equal((await client.get('/', { headers: { 'x-a': '2' } })).json<{ h: string }>().h, '2')
    assert.equal((await client.withHeaders({ 'x-a': '3' }).get('/')).json<{ h: string }>().h, '3')
  })

  it('parses json lazily and reports non-JSON bodies with status and excerpt', async () => {
    const client = createTestClient(async () => new Response('x'.repeat(300), { status: 502 }))
    const response = await client.get('/bad')
    assert.equal(response.text.length, 300)
    assert.throws(() => response.json(), (error: Error) => /502/.test(error.message) && error.message.includes('x'.repeat(200)) && !error.message.includes('x'.repeat(201)))
    const empty = await createTestClient(async () => new Response(null, { status: 204 })).get('/')
    assert.equal(empty.json(), undefined)
  })

  it('assertStatus throws an AssertionError with method, path, status and body', async () => {
    const client = createTestClient(async () => Response.json({ hi: 1 }, { status: 201 }))
    const response = await client.get('/a', { query: { q: '1' } })
    assert.equal(response.assertStatus(201), response)
    assert.throws(
      () => response.assertStatus(200),
      (error: unknown) => error instanceof AssertionError && /GET \/a\?q=1 → 201/.test(error.message) && error.message.includes('{"hi":1}'),
    )
  })

  it('assertProblem checks content-type, status field and code', async () => {
    ;(await problem({ status: 400, code: 'FCT_E047' })).assertProblem(400, 'FCT_E047')
    const plain = await problem({ status: 400 }, 'application/json')
    assert.throws(() => plain.assertProblem(400), /application\/problem\+json/)
    const mismatch = await problem({ status: 500 })
    assert.throws(() => mismatch.assertProblem(400), /problem status 400/)
    const notObject = await problem([1])
    assert.throws(() => notObject.assertProblem(400), /Problem Details object/)
    const wrongCode = await problem({ status: 400, code: 'FCT_E001' })
    assert.throws(() => wrongCode.assertProblem(400, 'FCT_E002'), /expected problem code FCT_E002/)
  })

  it('assertHeader supports presence, string equality and RegExp', async () => {
    const response = await createTestClient(async () => new Response('', { headers: { 'x-id': 'abc-123' } })).get('/')
    response.assertHeader('x-id').assertHeader('x-id', 'abc-123').assertHeader('x-id', /^abc-\d+$/)
    assert.throws(() => response.assertHeader('x-none'), /to be present/)
    assert.throws(() => response.assertHeader('x-id', 'zzz'), /to equal "zzz", got "abc-123"/)
    assert.throws(() => response.assertHeader('x-id', /^z/), /to match \/\^z\/, got "abc-123"/)
  })

  it('assertJson is a deep-strict subset match', async () => {
    const response = await createTestClient(async () => Response.json({ a: 1, list: [{ id: 1, x: 'y' }, { id: 2 }], nested: { k: null, extra: true }, s: 'str' })).get('/j')
    response.assertJson({}).assertJson({ a: 1 }).assertJson({ list: [{ id: 1 }, { id: 2 }], nested: { k: null } }).assertJson({ s: 'str' })
    assert.throws(() => response.assertJson({ a: '1' }), /\$\.a: expected "1", got 1/)
    assert.throws(() => response.assertJson({ missing: 1 }), /\$\.missing: missing/)
    assert.throws(() => response.assertJson({ list: [{ id: 1 }] }), /expected array length 1, got 2/)
    assert.throws(() => response.assertJson({ list: [{ id: 1 }, { id: 3 }] }), /\$\.list\[1\]\.id: expected 3, got 2/)
    assert.throws(() => response.assertJson({ a: [1] }), /expected an array, got 1/)
    assert.throws(() => response.assertJson({ a: { b: 1 } }), /expected an object, got 1/)
    assert.throws(() => response.assertJson({ s: { b: 1 } }), (error: unknown) => error instanceof AssertionError && /GET \/j → 200/.test(error.message) && error.message.includes('Body: {'))
    assert.throws(() => response.assertJson([]), /expected an array/)
  })
})
