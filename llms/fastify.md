# @factoria-js/fastify

- **Version**: `1.3.0`
- **Directory**: `packages/fastify`
- **Description**: Factoria HTTP driver on Fastify: Fastify owns the server lifecycle, the Factoria kernel owns every request

## README

# @factoria-js/fastify

HTTP driver for `@factoria-js/http` on [Fastify](https://fastify.dev). Fastify owns the server
lifecycle; the Factoria kernel owns every request: routing, bodies, limits, compression and errors.
Fastify never parses a body or matches a route, so an app behaves the same on `node`, `fastify` and `hono`.

`fastify` ships with this package as a dependency, so an app installs only `@factoria-js/fastify`.

## Use it

<!-- no-test -->
```ts
import { createHttpServer } from '@factoria-js/http'
import { fastify } from '@factoria-js/fastify'

const server = await createHttpServer(app, { driver: fastify(), host: '0.0.0.0', port: 3000 })
await server.listen()
```

## Options

`fastify({ configure })` runs `configure(instance)` on the Fastify instance before it starts listening, for
plugins, hooks or decorators. Its hooks and plugins run on real requests: every request passes through the
Fastify lifecycle first (`onRequest`, `preHandler` and the rest), then the driver hands it to the kernel with
`reply.hijack()`. Factoria still owns routing, bodies and errors, so a hook can observe or reject a request, but
it cannot change how the kernel routes or parses it. Fastify never parses a body: the driver registers a
pass-through parser for every content type.

```ts
import { fastify } from '@factoria-js/fastify'

export const driver = fastify({
  configure: (instance) => {
    instance.addHook('onClose', async () => {})
  },
})

console.log(driver.name, driver.streaming)
```

`driver.native` is the Fastify instance once listening (`undefined` before). WebSocket upgrades reach the
`http:upgrade` listener through the same `driver.upgrade(kernel)` hook the node driver uses.

## Conformance

The driver passes the whole `@factoria-js/http/conformance` suite, and a shared sample app returns identical
statuses, bodies and key headers on `node`, `fastify` and `hono`.

## Public entry point

`packages/fastify/src/index.ts`

```ts
export { fastify } from './driver.ts'
export type { FastifyDriverOptions } from './driver.ts'
```
