# @factoria-js/grpc

- **Version**: `1.0.2`
- **Directory**: `packages/grpc`
- **Description**: Factoria gRPC on Connect: gRPC, gRPC-Web and the Connect protocol from one service definition

## README

# @factoria-js/grpc

gRPC on [Connect](https://connectrpc.com) for `@factoria-js/http`. One service definition is served over three protocols. Runtime dependencies: `@connectrpc/connect`, `@connectrpc/connect-node`, `@bufbuild/protobuf`.

| Protocol | Where | Needs |
|---|---|---|
| Connect (JSON or binary, plain `POST`) | The app's HTTP port | nothing |
| gRPC-Web | The app's HTTP port | nothing |
| gRPC | A separate HTTP/2 (h2c) port, `http2Port` | `http2Port` |

Native gRPC needs HTTP trailers, which the Fetch-based kernel cannot send, so it gets its own HTTP/2 listener. Connect and gRPC-Web are answered ahead of routing through the `http:request` intercept, so they use the app's port, timeouts and drain. The extra listener closes at shutdown.

## Set up

```ts
import { grpc, GreetService } from '@factoria-js/grpc'
import { http } from '@factoria-js/http'

export const plugins = [
  http(),
  grpc({
    http2Port: 50051,
    routes: (router) =>
      router.service(GreetService, {
        greet: (request) => ({ greeting: `Hello, ${request.name}!` }),
      }),
  }),
]
```

`GreetService` (`factoria.example.v1.GreetService/Greet`) is a sample shipped with the package. Your own services come from `protoc-gen-es` output, or are built without codegen from an embedded descriptor (see `src/example.ts`).

## Calling it with curl

The Connect protocol is plain HTTP with a JSON body:

<!-- no-test -->
```ts
// curl -H 'Content-Type: application/json' -d '{"name":"Ann"}' \
//   http://127.0.0.1:3333/factoria.example.v1.GreetService/Greet
// → {"greeting":"Hello, Ann!"}
```

## Calling it from code

<!-- no-test -->
```ts
import { createClient } from '@connectrpc/connect'
import { createConnectTransport, createGrpcTransport } from '@connectrpc/connect-node'
import { GreetService } from '@factoria-js/grpc'

// Connect protocol on the app's port.
const connect = createClient(GreetService, createConnectTransport({ baseUrl: 'http://127.0.0.1:3333', httpVersion: '1.1' }))

// Native gRPC on the HTTP/2 port.
const native = createClient(GreetService, createGrpcTransport({ baseUrl: 'http://127.0.0.1:50051' }))

export const greetings = [await connect.greet({ name: 'Ann' }), await native.greet({ name: 'Bo' })]
```

## Port layout

`http2Port: 0` picks a free port; read it with `container.make('grpc').http2Address()`. `http2Host` defaults to `127.0.0.1`. Leave `http2Port` out to serve only Connect and gRPC-Web. `connect: false` or `grpcWeb: false` turns one of those off. The remaining options are Connect router options (`interceptors`, `readMaxBytes`, `maxTimeoutMs`, …).

## Public entry point

`packages/grpc/src/index.ts`

```ts
// Type-only and erased on emit. `tsc -p tsconfig.build.json` checks one package at a time (and any package that
// imports this one reads this file too), so the module augmentations declared by the packages below (hook names,
// container bindings, request types) must be reachable from here. Without it the package builds in the root
// project but not on its own, and publishing fails.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/http'
// oxlint-enable unicorn/require-module-specifiers
export { grpc } from './plugin.ts'
export { GreetRequestSchema, GreetResponseSchema, GreetService } from './example.ts'
export type { GreetRequest, GreetResponse } from './example.ts'
export type { GrpcOptions, GrpcServer } from './contracts.ts'
```
