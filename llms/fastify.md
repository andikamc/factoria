# @factoria-js/fastify

- **Version**: `1.0.1`
- **Directory**: `packages/fastify`
- **Description**: Factoria HTTP driver on Fastify: Fastify owns the server lifecycle, the Factoria kernel owns every request

## README

# @factoria-js/fastify

HTTP driver for `@factoria-js/http` on [Fastify](https://fastify.dev). Fastify owns the server
lifecycle; the Factoria kernel owns every request: routing, bodies, limits, compression and errors.
Fastify never parses a body or matches a route, so an app behaves the same on `node`, `fastify` and `hono`.

`fastify` is a **peer dependency**: install the version you want next to this package.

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
plugins, hooks or decorators. It cannot change how requests are handled: every request ends in the kernel.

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
