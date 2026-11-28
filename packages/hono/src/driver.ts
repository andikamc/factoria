import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { createAdaptorServer } from '@hono/node-server'
import { Hono } from 'hono'
import { FactoriaError } from '@factoria-js/core'
import type { HttpDriver, HttpKernel, ListenOptions } from '@factoria-js/http'

export interface HonoDriverOptions {
  /**
   * Runs on the Hono app before the catch-all route is added (register middleware such as CORS or logging).
   * Every request still ends in the Factoria kernel: routing, bodies, limits and errors are not Hono's.
   */
  readonly configure?: (app: Hono) => void
}

const DEFAULT_CLOSE_TIMEOUT = 10_000

/**
 * HTTP driver on Hono served by `@hono/node-server`. Each request is converted to a Fetch
 * `Request` by the adaptor and handed to `kernel.fetch`; the returned `Response` streams back unchanged.
 */
export function hono(options: HonoDriverOptions = {}): HttpDriver<Hono> {
  let app: Hono | undefined
  let server: HttpServer | undefined
  const sockets = new Set<Socket>()

  const driver: HttpDriver<Hono> = {
    name: 'hono',
    streaming: true,
    get native() {
      return app
    },

    listen(kernel: HttpKernel, listenOptions: ListenOptions): Promise<AddressInfo> {
      if (server !== undefined) return Promise.reject(new FactoriaError('FCT_E026', 'The hono driver is already listening.'))
      const created = new Hono()
      options.configure?.(created)
      created.all('*', (context) => {
        const bindings = context.env as { readonly incoming?: IncomingMessage } | undefined
        const remoteAddress = bindings?.incoming?.socket.remoteAddress
        return kernel.fetch(context.req.raw, remoteAddress === undefined ? { signal: context.req.raw.signal } : { signal: context.req.raw.signal, remoteAddress })
      })

      const raw = createAdaptorServer({ fetch: created.fetch }) as HttpServer
      app = created
      server = raw

      // The kernel owns the request timeout (it answers 503); Node's own socket timeouts are set explicitly.
      raw.requestTimeout = listenOptions.requestTimeout
      raw.headersTimeout = listenOptions.headersTimeout
      raw.keepAliveTimeout = listenOptions.keepAliveTimeout
      raw.setTimeout(0)
      raw.on('connection', (socket: Socket) => {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
      })

      return new Promise<AddressInfo>((resolve, reject) => {
        const onError = (error: Error): void => {
          app = undefined
          server = undefined
          reject(new FactoriaError('FCT_E049', `The hono driver could not listen on ${listenOptions.host}:${listenOptions.port}: ${error.message}`, { cause: error, expose: true }))
        }
        raw.once('error', onError)
        raw.listen(listenOptions.port, listenOptions.host, () => {
          raw.off('error', onError)
          const address = raw.address()
          if (address === null || typeof address === 'string') {
            reject(new FactoriaError('FCT_E049', 'The hono driver did not get a TCP address.'))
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
      app = undefined
      const timeout = closeOptions?.timeout ?? DEFAULT_CLOSE_TIMEOUT
      const closed = new Promise<void>((resolve) => {
        current.close(() => resolve())
      })
      current.closeIdleConnections()

      let timer: ReturnType<typeof setTimeout> | undefined
      const forced = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeout)
      })
      try {
        const outcome = await Promise.race([closed.then(() => 'closed' as const), forced])
        if (outcome === 'timeout') {
          current.closeAllConnections()
          for (const socket of sockets) socket.destroy()
          await closed
        }
      } finally {
        clearTimeout(timer)
      }
    },

    upgrade(kernel: HttpKernel) {
      if (server === undefined) throw new FactoriaError('FCT_E026', 'Call listen() before upgrade().')
      server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => kernel.handleUpgrade(req, socket, head))
    },
  }
  return driver
}
