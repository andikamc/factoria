import { createServer } from 'node:http'
import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { fastify as createFastify } from 'fastify'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { FactoriaError } from '@factoria-js/core'
import type { HttpDriver, HttpKernel, ListenOptions } from '@factoria-js/http'

export interface FastifyDriverOptions {
  /**
   * Runs on the Fastify instance before it starts listening (register plugins, hooks, decorators).
   * Requests never reach Fastify's router: the Factoria kernel owns routing, bodies, limits and errors.
   */
  readonly configure?: (instance: FastifyInstance) => void | Promise<void>
}

const DEFAULT_CLOSE_TIMEOUT = 10_000

/**
 * HTTP driver on Fastify. Fastify supplies the server lifecycle (`serverFactory`, `listen`,
 * `close`); every request is handed untouched to `kernel.handleNode`, so Fastify never parses a body.
 */
export function fastify(options: FastifyDriverOptions = {}): HttpDriver<FastifyInstance> {
  let instance: FastifyInstance | undefined
  let server: HttpServer | undefined
  let listening: Promise<AddressInfo> | undefined
  const sockets = new Set<Socket>()

  const driver: HttpDriver<FastifyInstance> = {
    name: 'fastify',
    streaming: true,
    get native() {
      return instance
    },

    listen(kernel: HttpKernel, listenOptions: ListenOptions): Promise<AddressInfo> {
      if (instance !== undefined) return Promise.reject(new FactoriaError('FCT_E026', 'The fastify driver is already listening.'))
      const created = createFastify({
        // Node's own socket timeouts are explicit; the kernel owns the request timeout (it answers 503).
        connectionTimeout: 0,
        keepAliveTimeout: listenOptions.keepAliveTimeout,
        requestTimeout: listenOptions.requestTimeout,
        forceCloseConnections: false,
        serverFactory: (handler) => {
          const raw = createServer(handler)
          raw.requestTimeout = listenOptions.requestTimeout
          raw.headersTimeout = listenOptions.headersTimeout
          raw.keepAliveTimeout = listenOptions.keepAliveTimeout
          raw.setTimeout(0)
          raw.on('connection', (socket: Socket) => {
            sockets.add(socket)
            socket.once('close', () => sockets.delete(socket))
          })
          server = raw
          return raw
        },
      })
      instance = created

      const fail = (error: unknown): FactoriaError => {
        instance = undefined
        server = undefined
        listening = undefined
        const message = error instanceof Error ? error.message : String(error)
        return new FactoriaError('FCT_E049', `The fastify driver could not listen on ${listenOptions.host}:${listenOptions.port}: ${message}`, { cause: error, expose: true })
      }

      const started = (async (): Promise<AddressInfo> => {
        try {
          // Fastify must not read the body: the kernel streams `req.raw` itself, with its own limits.
          created.removeAllContentTypeParsers()
          created.addContentTypeParser('*', (_req, payload, done) => done(null, payload))
          await options.configure?.(created)
          // Every request, whatever its path or method, goes to the kernel, which owns routing and errors.
          const toKernel = (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
            reply.hijack()
            return kernel.handleNode(req.raw, reply.raw)
          }
          created.all('*', toKernel)
          created.setNotFoundHandler(toKernel)
          await created.listen({ port: listenOptions.port, host: listenOptions.host })
        } catch (error) {
          await created.close().catch(() => undefined)
          throw fail(error)
        }
        const address = server?.address()
        if (address === null || address === undefined || typeof address === 'string') {
          await created.close().catch(() => undefined)
          throw fail(new Error('no TCP address'))
        }
        return address
      })()
      listening = started
      return started
    },

    async close(closeOptions) {
      const current = instance
      const raw = server
      if (current === undefined || raw === undefined) return
      await listening?.catch(() => undefined)
      instance = undefined
      server = undefined
      listening = undefined
      const timeout = closeOptions?.timeout ?? DEFAULT_CLOSE_TIMEOUT
      const closed = current.close()
      raw.closeIdleConnections()

      let timer: ReturnType<typeof setTimeout> | undefined
      const forced = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeout)
      })
      try {
        const outcome = await Promise.race([closed.then(() => 'closed' as const), forced])
        if (outcome === 'timeout') {
          raw.closeAllConnections()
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
