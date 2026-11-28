# @factoria-js/hono

- **Version**: `1.0.0`
- **Directory**: `packages/hono`
- **Description**: Factoria HTTP driver on Hono (via @hono/node-server): Hono carries the transport, the Factoria kernel owns every request

## README

# @factoria-js/hono

HTTP driver for `@factoria-js/http` on [Hono](https://hono.dev) served by `@hono/node-server`.
Hono carries the transport; the Factoria kernel owns every request through `kernel.fetch`: routing, bodies,
limits, compression and errors. An app behaves the same on `node`, `fastify` and `hono`.

`hono` and `@hono/node-server` are **peer dependencies**: install the versions you want next to this package.

## Use it

<!-- no-test -->
```ts
import { createHttpServer } from '@factoria-js/http'
import { hono } from '@factoria-js/hono'

const server = await createHttpServer(app, { driver: hono(), host: '0.0.0.0', port: 3000 })
await server.listen()
```

## Options

`hono({ configure })` runs `configure(app)` on the Hono app before the catch-all route is added, so you can
register Hono middleware. Every request still ends in the kernel.

```ts
import { hono } from '@factoria-js/hono'

export const driver = hono({
  configure: (app) => {
    app.use('*', async (_context, next) => {
      await next()
    })
  },
})

console.log(driver.name, driver.streaming)
```

`driver.native` is the Hono app once listening (`undefined` before). WebSocket upgrades reach the
`http:upgrade` listener through the same `driver.upgrade(kernel)` hook the node driver uses.

## Conformance

The driver passes the whole `@factoria-js/http/conformance` suite, and a shared sample app returns identical
statuses, bodies and key headers on `node`, `fastify` and `hono`.

## Public entry point

`packages/hono/src/index.ts`

```ts
export { hono } from './driver.ts'
export type { HonoDriverOptions } from './driver.ts'
```
