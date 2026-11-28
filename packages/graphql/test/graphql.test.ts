import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { GraphQLID, GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql'
import { createMemoryCounter, graphql } from '../src/index.ts'
import type { GraphqlOptions } from '../src/index.ts'

interface Calls {
  reports: number
  login: number
}

/** A schema whose resolvers count their calls, so a test can prove a refused query never ran. */
function build(calls: Calls) {
  const Node: GraphQLObjectType = new GraphQLObjectType({
    name: 'Node',
    fields: () => ({
      id: { type: GraphQLID },
      child: { type: Node, resolve: () => ({ id: '1' }) },
    }),
  })
  const Report = new GraphQLObjectType({
    name: 'Report',
    fields: { id: { type: GraphQLID }, title: { type: GraphQLString } },
  })
  const Query = new GraphQLObjectType({
    name: 'Query',
    fields: {
      hello: { type: GraphQLString, resolve: () => 'world' },
      node: { type: Node, resolve: () => ({ id: '1' }) },
      reports: {
        type: new GraphQLList(Report),
        args: { first: { type: GraphQLInt } },
        resolve: () => {
          calls.reports += 1
          return [{ id: '1', title: 'Q1' }]
        },
      },
    },
  })
  const Mutation = new GraphQLObjectType({
    name: 'Mutation',
    fields: {
      login: {
        type: GraphQLString,
        args: { user: { type: new GraphQLNonNull(GraphQLString) } },
        resolve: () => {
          calls.login += 1
          return 'token'
        },
      },
    },
  })
  return new GraphQLSchema({ query: Query, mutation: Mutation })
}

async function withApp(
  environment: 'local' | 'test' | 'production',
  options: Omit<GraphqlOptions, 'schema'>,
  run: (client: Awaited<ReturnType<typeof createTestApp>>['http'], calls: Calls) => Promise<void>,
): Promise<void> {
  const calls: Calls = { reports: 0, login: 0 }
  await using test = await createTestApp({ environment, plugins: [http(), graphql({ schema: build(calls), ...options })] })
  await run(test.http, calls)
}

interface Body {
  data?: Record<string, unknown> | null
  errors?: { message: string; extensions: { code: string } }[]
}

describe('@factoria-js/graphql', () => {
  it('runs a query within the limits', async () => {
    await withApp('test', {}, async (client) => {
      const response = await client.post('/graphql', { json: { query: '{ hello }' } }).then((r) => r.assertStatus(200))
      assert.deepEqual(response.json<Body>().data, { hello: 'world' })
    })
  })

  it('refuses a query over the cost limit before any resolver runs', async () => {
    await withApp('test', { maxCost: 50, costs: { 'Query.reports': 10 } }, async (client, calls) => {
      // reports(first: 20) { id }: own cost 10 + 20 × 1 = 30 fits; first: 100 gives 10 + 100 = 110.
      const ok = await client.post('/graphql', { json: { query: '{ reports(first: 20) { id } }' } })
      assert.equal(ok.status, 200)
      assert.equal(calls.reports, 1)

      const refused = await client.post('/graphql', { json: { query: '{ reports(first: 100) { id } }' } })
      assert.equal(refused.status, 400)
      assert.equal(refused.json<Body>().errors?.[0]?.extensions.code, 'COST_LIMIT')
      assert.equal(calls.reports, 1, 'the resolver must not run for a refused query')
    })
  })

  it('uses a variable as the list size when pricing', async () => {
    await withApp('test', { maxCost: 50, costs: { 'Query.reports': 10 } }, async (client, calls) => {
      const refused = await client.post('/graphql', {
        json: { query: 'query($n: Int) { reports(first: $n) { id } }', variables: { n: 500 } },
      })
      assert.equal(refused.json<Body>().errors?.[0]?.extensions.code, 'COST_LIMIT')
      assert.equal(calls.reports, 0)
    })
  })

  it('refuses a query that is too deep', async () => {
    await withApp('test', { maxDepth: 3 }, async (client) => {
      const refused = await client.post('/graphql', { json: { query: '{ node { child { child { child { id } } } } }' } })
      assert.equal(refused.status, 400)
      assert.equal(refused.json<Body>().errors?.[0]?.extensions.code, 'DEPTH_LIMIT')
      await client.post('/graphql', { json: { query: '{ node { child { id } } }' } }).then((r) => r.assertStatus(200))
    })
  })

  it('refuses a query with too many fields, aliases and fragments included', async () => {
    await withApp('test', { maxCount: 5 }, async (client) => {
      const aliases = Array.from({ length: 8 }, (_, i) => `a${i}: hello`).join(' ')
      const refused = await client.post('/graphql', { json: { query: `{ ${aliases} }` } })
      assert.equal(refused.json<Body>().errors?.[0]?.extensions.code, 'COUNT_LIMIT')

      const viaFragments = await client.post('/graphql', {
        json: { query: '{ ...F ...F ...F } fragment F on Query { hello b: hello }' },
      })
      assert.equal(viaFragments.json<Body>().errors?.[0]?.extensions.code, 'COUNT_LIMIT')
    })
  })

  it('refuses batching of a sensitive operation, allows other batches', async () => {
    await withApp('test', { sensitiveOperations: ['Mutation.login'] }, async (client, calls) => {
      const refused = await client.post('/graphql', {
        json: [{ query: '{ hello }' }, { query: 'mutation { login(user: "ann") }' }],
      })
      assert.equal(refused.status, 400)
      assert.equal(refused.json<Body>().errors?.[0]?.extensions.code, 'BATCHING_DISABLED')
      assert.equal(calls.login, 0)

      const single = await client.post('/graphql', { json: { query: 'mutation { login(user: "ann") }' } })
      assert.equal(single.status, 200)
      assert.equal(calls.login, 1)

      const batch = await client.post('/graphql', { json: [{ query: '{ hello }' }, { query: '{ hello }' }] })
      assert.equal(batch.status, 200)
      assert.equal(batch.json<Body[]>().length, 2)
    })
  })

  it('refuses a sensitive operation by name, and every batch when batching is off', async () => {
    await withApp('test', { sensitiveOperations: ['Signin'] }, async (client) => {
      const refused = await client.post('/graphql', {
        json: [{ query: 'mutation Signin { login(user: "a") }', operationName: 'Signin' }],
      })
      assert.equal(refused.json<Body>().errors?.[0]?.extensions.code, 'BATCHING_DISABLED')
    })
    await withApp('test', { batching: false }, async (client) => {
      const refused = await client.post('/graphql', { json: [{ query: '{ hello }' }] })
      assert.equal(refused.json<Body>().errors?.[0]?.extensions.code, 'BATCHING_DISABLED')
    })
  })

  it('serves introspection and GraphiQL only in local', async () => {
    const introspection = '{ __schema { queryType { name } } }'
    await withApp('local', {}, async (client) => {
      const response = await client.post('/graphql', { json: { query: introspection } })
      assert.equal(response.status, 200)
      assert.deepEqual(response.json<Body>().data, { __schema: { queryType: { name: 'Query' } } })
      const page = await client.get('/graphql').then((r) => r.assertStatus(200))
      assert.match(page.text, /GraphiQL/)
    })
    for (const environment of ['production', 'test'] as const) {
      await withApp(environment, {}, async (client) => {
        const response = await client.post('/graphql', { json: { query: introspection } })
        assert.equal(response.status, 400)
        assert.equal(response.json<Body>().errors?.[0]?.extensions.code, 'INTROSPECTION_DISABLED')
        const page = await client.get('/graphql')
        assert.notEqual(page.status, 200)
      })
    }
  })

  it('rate-limits per object type and client', async () => {
    const rateLimitStore = createMemoryCounter()
    await withApp('test', { rateLimits: { Report: { limit: 2, windowMs: 60_000 } }, rateLimitStore }, async (client, calls) => {
      const query = { json: { query: '{ reports { id } }' }, remoteAddress: '10.0.0.1' }
      await client.post('/graphql', query).then((r) => r.assertStatus(200))
      await client.post('/graphql', query).then((r) => r.assertStatus(200))
      const limited = await client.post('/graphql', query)
      assert.equal(limited.status, 429)
      assert.equal(limited.json<Body>().errors?.[0]?.extensions.code, 'RATE_LIMITED')
      assert.equal(calls.reports, 2)
      // Another client has its own window; a query that does not touch Report is unaffected.
      await client.post('/graphql', { ...query, remoteAddress: '10.0.0.2' }).then((r) => r.assertStatus(200))
      await client.post('/graphql', { json: { query: '{ hello }' }, remoteAddress: '10.0.0.1' }).then((r) => r.assertStatus(200))
    })
  })

  it('reports syntax and validation errors with a code', async () => {
    await withApp('test', {}, async (client) => {
      const syntax = await client.post('/graphql', { json: { query: '{ hello' } })
      assert.equal(syntax.status, 400)
      assert.equal(syntax.json<Body>().errors?.[0]?.extensions.code, 'GRAPHQL_PARSE_FAILED')
      const invalid = await client.post('/graphql', { json: { query: '{ nope }' } })
      assert.equal(invalid.json<Body>().errors?.[0]?.extensions.code, 'GRAPHQL_VALIDATION_FAILED')
    })
  })
})
