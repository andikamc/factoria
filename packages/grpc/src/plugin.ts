import { createServer } from 'node:http2'
import type { Http2Server, ServerHttp2Session } from 'node:http2'
import type { AddressInfo } from 'node:net'
import { createConnectRouter } from '@connectrpc/connect'
import { connectNodeAdapter } from '@connectrpc/connect-node'
import { createFetchHandler } from '@connectrpc/connect/protocol'
import type { UniversalHandler } from '@connectrpc/connect/protocol'
import { definePlugin } from '@factoria-js/core'
import type { Container } from '@factoria-js/core'
import type { GrpcOptions, GrpcServer } from './contracts.ts'

declare module '@factoria-js/core' {
  interface ContainerBindings {
    grpc: GrpcServer
  }
}

interface State {
  paths: readonly string[]
  server: Http2Server | undefined
  readonly sessions: Set<ServerHttp2Session>
}

/** Per-app state, so two apps in one process (tests) never share a listener. */
const states = new WeakMap<Container, State>()

function stateOf(container: Container): State {
  let state = states.get(container)
  if (state === undefined) {
    state = { paths: [], server: undefined, sessions: new Set() }
    states.set(container, state)
  }
  return state
}

const grpcPlugin = definePlugin<GrpcOptions>({
  name: '@factoria-js/grpc',
  requires: { plugins: ['@factoria-js/http'] },
  register({ container }) {
    const state = stateOf(container)
    container.instance('grpc', {
      get paths() {
        return state.paths
      },
      http2Address(): AddressInfo | undefined {
        const address = state.server?.address()
        return address === null || address === undefined || typeof address === 'string' ? undefined : address
      },
    })
  },
  boot({ config, hooks, container }) {
    const { routes, connect, grpcWeb, http2Port: _port, http2Host: _host, ...routerOptions } = config
    // The Fetch-based kernel cannot send HTTP trailers, so native gRPC is not served here:
    // Connect and gRPC-Web are, on the app's own port, ahead of routing.
    const router = createConnectRouter({ ...routerOptions, grpc: false, connect: connect ?? true, grpcWeb: grpcWeb ?? true })
    routes(router)
    const byPath = new Map<string, UniversalHandler>()
    for (const handler of router.handlers) byPath.set(handler.requestPath, handler)
    stateOf(container).paths = [...byPath.keys()]
    const serving = new Map<string, (request: Request) => Promise<Response>>()
    hooks.intercept('http:request', (ctx) => {
      const handler = byPath.get(ctx.url.pathname)
      if (handler === undefined) return undefined
      let serve = serving.get(ctx.url.pathname)
      if (serve === undefined) {
        serve = createFetchHandler(handler, { httpVersion: '1.1' })
        serving.set(ctx.url.pathname, serve)
      }
      return serve(ctx.request)
    })
  },
  async start({ config, container }) {
    if (config.http2Port === undefined) return
    const { routes, http2Port, http2Host, ...routerOptions } = config
    // Cleartext HTTP/2 (h2c) for native gRPC; Connect and gRPC-Web work on it as well.
    const server = createServer(connectNodeAdapter({ ...routerOptions, routes, grpc: true }))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(http2Port, http2Host ?? '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const state = stateOf(container)
    server.on('session', (session) => {
      state.sessions.add(session)
      session.once('close', () => state.sessions.delete(session))
    })
    state.server = server
  },
  async shutdown({ container }) {
    const state = stateOf(container)
    const server = state.server
    state.server = undefined
    if (server === undefined) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      for (const session of state.sessions) session.destroy()
    })
  },
})

/**
 * The `@factoria-js/grpc` plugin: serves your Connect services over the Connect protocol and gRPC-Web on
 * the app's HTTP port, and over native gRPC on an HTTP/2 port when `http2Port` is set.
 */
export function grpc(options: GrpcOptions) {
  return grpcPlugin(options)
}
