import { createServer as createHttpServer } from 'node:http'
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { Server as HttpsServer } from 'node:https'
import { createSecureServer } from 'node:http2'
import type { Http2SecureServer } from 'node:http2'
import type { AddressInfo, Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { FactoriaError } from '@factoria-js/core'
import type { HttpDriver, HttpKernel, ListenOptions } from './contracts.ts'

export interface NodeDriverOptions {
  /** TLS material: serves `node:https`, or HTTP/2 when `http2` is true. */
  readonly https?: { readonly key: string | Buffer; readonly cert: string | Buffer }
  /** HTTP/2 over TLS with HTTP/1.1 fallback (`allowHTTP1`). Needs `https`. */
  readonly http2?: boolean
}

export type NodeServer = HttpServer | HttpsServer | Http2SecureServer

const DEFAULT_CLOSE_TIMEOUT = 10_000

/**
 * The built-in driver on `node:http`, `node:https` or `node:http2`. Response bodies are streamed by the
 * kernel; this driver only owns the socket server, its timeouts and graceful close.
 */
export function node(options: NodeDriverOptions = {}): HttpDriver<NodeServer> {
  if (options.http2 === true && options.https === undefined) {
    throw new FactoriaError('FCT_E011', 'The node driver needs https: { key, cert } for http2 (browsers only speak HTTP/2 over TLS).')
  }
  let server: NodeServer | undefined
  const sockets = new Set<Socket>()

  const driver: HttpDriver<NodeServer> = {
    name: 'node',
    streaming: true,
    get native() {
      return server
    },

    listen(kernel: HttpKernel, listenOptions: ListenOptions): Promise<AddressInfo> {
      if (server !== undefined) return Promise.reject(new FactoriaError('FCT_E026', 'The node driver is already listening.'))
      // The HTTP/2 compat request and response expose the same surface the kernel reads from HTTP/1.
      const handler = (req: unknown, res: unknown): void => {
        void kernel.handleNode(req as IncomingMessage, res as ServerResponse)
      }
      const created: NodeServer =
        options.http2 === true && options.https !== undefined
          ? createSecureServer({ ...options.https, allowHTTP1: true }, handler)
          : options.https !== undefined
            ? createHttpsServer(options.https, handler)
            : createHttpServer(handler)
      server = created

      // The kernel owns the request timeout (it answers 503); Node's own socket timeouts are set explicitly.
      if ('requestTimeout' in created) {
        created.requestTimeout = listenOptions.requestTimeout
        created.headersTimeout = listenOptions.headersTimeout
        created.keepAliveTimeout = listenOptions.keepAliveTimeout
        created.setTimeout(0)
      }
      created.on('connection', (socket: Socket) => {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
      })
      created.on('secureConnection', (socket: Socket) => {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
      })

      return new Promise<AddressInfo>((resolve, reject) => {
        const onError = (error: Error): void => {
          server = undefined
          reject(new FactoriaError('FCT_E049', `The node driver could not listen on ${listenOptions.host}:${listenOptions.port}: ${error.message}`, { cause: error, expose: true }))
        }
        created.once('error', onError)
        created.listen(listenOptions.port, listenOptions.host, () => {
          created.off('error', onError)
          const address = created.address()
          if (address === null || typeof address === 'string') {
            reject(new FactoriaError('FCT_E049', 'The node driver did not get a TCP address.'))
            return
          }
          resolve(address)
        })
      })
    },

    async close(closeOptions) {
      const current = server
      if (current === undefined) return
      server = undefined
      const timeout = closeOptions?.timeout ?? DEFAULT_CLOSE_TIMEOUT
      const closed = new Promise<void>((resolve) => {
        current.close(() => resolve())
      })
      if ('closeIdleConnections' in current) current.closeIdleConnections()

      let timer: ReturnType<typeof setTimeout> | undefined
      const forced = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeout)
      })
      const outcome = await Promise.race([closed.then(() => 'closed' as const), forced])
      clearTimeout(timer)
      if (outcome === 'timeout') {
        if ('closeAllConnections' in current) current.closeAllConnections()
        for (const socket of sockets) socket.destroy()
        await closed
      }
    },

    upgrade(kernel: HttpKernel) {
      if (server === undefined) throw new FactoriaError('FCT_E026', 'Call listen() before upgrade().')
      server.on('upgrade', (req, socket: Duplex, head: Buffer) => kernel.handleUpgrade(req, socket, head))
    },
  }
  return driver
}
