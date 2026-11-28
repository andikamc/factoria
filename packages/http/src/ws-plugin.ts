import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { definePlugin } from '@factoria-js/core'
import type { WebSocketHandlers, WebSocketRoute, WebSocketRouteOptions } from './websocket.ts'
import { createWebSocketServer } from './websocket.ts'

export interface WebSocketsOptions {
  /** Routes by exact path. */
  readonly routes: readonly WebSocketRoute[]
  /** How long shutdown waits for close handshakes. Default 5000 ms. */
  readonly shutdownTimeoutMs?: number
}

/** Declares a WebSocket route for `websockets({ routes: [...] })`. */
export function ws<M = string | Uint8Array>(path: string, options: WebSocketRouteOptions, handlers: WebSocketHandlers<M>): WebSocketRoute {
  if (!path.startsWith('/')) throw new TypeError(`WebSocket path "${path}" must start with "/"`)
  if (options.origins.length === 0) throw new TypeError(`WebSocket route ${path}: origins must list at least one allowed Origin`)
  return Object.freeze({ path, options, handlers: handlers as WebSocketHandlers<unknown> })
}

const websocketsPlugin = definePlugin<WebSocketsOptions>({
  name: '@factoria-js/http-websockets',
  requires: { plugins: ['@factoria-js/http'] },
  boot({ hooks, config, container }) {
    const server = createWebSocketServer()
    const routes = new Map(config.routes.map((route) => [route.path, route]))
    container.instance('http.websockets' as never, server as never)
    hooks.on('http:upgrade' as never, (async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
      const route = routes.get(pathname)
      if (route === undefined || req.headers.upgrade?.toLowerCase() !== 'websocket') {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        socket.destroy()
        return
      }
      await server.accept(route, req, socket, head)
    }) as never)
    // Close 1001 before the HTTP drain, so clients reconnect to another instance.
    hooks.on('app:terminating', () => server.shutdown(config.shutdownTimeoutMs ?? 5000))
  },
})

/**
 * WebSocket routes, served by `@factoria-js/http` on the HTTP port:
 *
 * ```ts
 * websockets({ routes: [ws('/chat', { origins: ['https://app.example.com'] }, { message: (socket, data) => socket.send(data) })] })
 * ```
 */
export function websockets(options: WebSocketsOptions) {
  return websocketsPlugin(options)
}
