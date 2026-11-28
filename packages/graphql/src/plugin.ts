import { definePlugin } from '@factoria-js/core'
import type { GraphqlOptions } from './contracts.ts'
import { graphiqlPage } from './graphiql.ts'
import { createGraphqlHandler } from './handler.ts'
import { resolveRateCounter } from './rate-limit.ts'

const graphqlPlugin = definePlugin<GraphqlOptions>({
  name: '@factoria-js/graphql',
  requires: { plugins: ['@factoria-js/http'] },
  boot({ app, config, extend, container }) {
    const path = config.path ?? '/graphql'
    // Introspection and the GraphiQL page exist only in local development.
    const local = app.env === 'local'
    const handler = createGraphqlHandler(config, {
      local,
      counter: () => resolveRateCounter(config, container),
    })
    extend.router((router) => {
      router.post(path, (ctx) => handler.handle(ctx))
      if (local && config.graphiql !== false) {
        router.get(path, () => new Response(graphiqlPage(path), { headers: { 'content-type': 'text/html; charset=utf-8' } }))
      }
    })
  },
})

/**
 * The `@factoria-js/graphql` plugin: serves `POST {path}` with depth, count and cost limits that run
 * before execution, per-object-type rate limits, and batching refused for sensitive operations.
 * Introspection and GraphiQL are available only when `app.env === 'local'`.
 */
export function graphql(options: GraphqlOptions) {
  return graphqlPlugin(options)
}
