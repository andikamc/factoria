import { definePlugin } from '@factoria-js/core'
import type { RequestLogOptions } from './contracts.ts'

/** Liveness and readiness probes of `@factoria-js/health` at its default `/health` path. */
const DEFAULT_SKIP_PATHS: readonly string[] = ['/health/live', '/health/ready']

/**
 * Logs one 'Request handled' line per request: request id, method, path, route pattern, status and duration.
 * Only the path is logged: query strings can carry signatures, and headers and bodies are never logged.
 * Never changes the response, and never throws.
 */
const requestLogPlugin = definePlugin<RequestLogOptions | undefined>({
  name: '@factoria-js/http/request-log',
  boot({ hooks, logger, config }) {
    const skip = new Set(config?.skipPaths ?? DEFAULT_SKIP_PATHS)
    // Keyed by context: each request keeps its own start time, dropped with the request.
    const started = new WeakMap<object, number>()
    hooks.on('http:request', (ctx) => {
      started.set(ctx, Date.now())
    })
    hooks.filter('http:response', (response, ctx) => {
      try {
        const path = ctx.url.pathname
        if (!skip.has(path)) {
          const begun = started.get(ctx)
          logger.info(
            {
              requestId: ctx.requestId,
              method: ctx.method,
              path,
              ...(ctx.route?.pattern ? { route: ctx.route.pattern } : {}),
              status: response.status,
              ...(begun === undefined ? {} : { ms: Date.now() - begun }),
            },
            'Request handled',
          )
        }
      } catch {
        // Logging must never change or break the response.
      }
      return response
    })
  },
})

/**
 * Logs 5xx responses that a handler returned. Thrown errors are already logged by the kernel as 'Request failed'
 * and reach `http:error`, so their contexts are skipped here. The `error`, `message` or `detail` string of a JSON
 * body is included. Never changes the response, and never throws.
 */
const serverErrorLogPlugin = definePlugin({
  name: '@factoria-js/http/server-error-log',
  boot({ hooks, logger }) {
    const thrown = new WeakSet<object>()
    hooks.on('http:error', (_error, ctx) => {
      thrown.add(ctx)
    })
    hooks.filter('http:response', async (response, ctx) => {
      if (response.status < 500 || thrown.has(ctx)) return response
      try {
        const message = await responseMessage(response)
        logger.error(
          {
            requestId: ctx.requestId,
            status: response.status,
            method: ctx.method,
            path: ctx.url.pathname,
            ...(message ? { message } : {}),
          },
          'Request returned a server error',
        )
      } catch {
        // Logging must never change or break the response.
      }
      return response
    })
  },
})

/**
 * Options: `skipPaths` lists paths that are not logged (default: the health probes). Add this plugin with `requestLog()`.
 */
export function requestLog(options?: RequestLogOptions) {
  return requestLogPlugin(options)
}

/** Add this plugin with `serverErrorLog()`. */
export function serverErrorLog() {
  return serverErrorLogPlugin()
}

/** The first of `error`, `message` or `detail` that is a non-empty string in a JSON body; nothing else is read. */
async function responseMessage(response: Response): Promise<string | undefined> {
  if (!(response.headers.get('content-type') ?? '').includes('json')) return undefined
  try {
    const body = (await response.clone().json()) as unknown
    if (typeof body !== 'object' || body === null) return undefined
    const record = body as Record<string, unknown>
    for (const key of ['error', 'message', 'detail']) {
      const value = record[key]
      if (typeof value === 'string' && value.length > 0) return value
    }
    return undefined
  } catch {
    return undefined
  }
}
