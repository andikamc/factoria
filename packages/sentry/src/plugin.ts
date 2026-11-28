import * as Sentry from '@sentry/node'
import { definePlugin, isFactoriaError, toProblemDetails } from '@factoria-js/core'
import type { Unsubscribe } from '@factoria-js/core'
import type { CaptureContext, SentryOptions } from './contracts.ts'

/** Name of the default `Http` integration. It is removed below; see `initOptions`. */
const HTTP_INTEGRATION = 'Http'

/** Set while reporting is on; `undefined` before the plugin boots (enabled) and after it shuts down. */
let reporter: ((error: unknown) => boolean) | undefined

const unsubscribers = new WeakMap<object, Unsubscribe>()

/**
 * Only server faults are reported: the status is the one the HTTP kernel answers with (`toProblemDetails`),
 * so a validation failure or any 4xx FactoriaError is never sent to Sentry.
 */
export function shouldReportError(error: unknown): boolean {
  return toProblemDetails(error).status >= 500
}

/** Reports an exception to Sentry. A no-op until the plugin has initialised reporting, and when `shouldReport` says no. */
export function captureException(error: unknown, context?: CaptureContext): void {
  if (reporter === undefined || !reporter(error)) return
  Sentry.withScope((scope) => {
    if (context?.tags) {
      for (const [key, value] of Object.entries(context.tags)) scope.setTag(key, String(value))
    }
    if (context?.extra) {
      for (const [key, value] of Object.entries(context.extra)) scope.setExtra(key, value)
    }
    Sentry.captureException(error)
  })
}

/**
 * Options for `Sentry.init`. The default `Http` integration is dropped: it attaches extra `close` listeners to
 * every response, which pushed each request past Node's limit of 10 listeners and logged
 * `MaxListenersExceededWarning` on every request. Errors still reach Sentry through `http:error`.
 */
function initOptions(config: SentryOptions, environment: string): Sentry.NodeOptions {
  const { integrations, ...rest } = config.init ?? {}
  return {
    ...rest,
    dsn: config.dsn,
    environment,
    ...(config.release === undefined ? {} : { release: config.release }),
    tracesSampleRate: config.tracesSampleRate ?? 0,
    integrations: (defaults) => {
      const kept = defaults.filter((integration) => integration.name !== HTTP_INTEGRATION)
      if (typeof integrations === 'function') return integrations(kept)
      return [...kept, ...(integrations ?? [])]
    },
  }
}

const sentryPlugin = definePlugin<SentryOptions>({
  name: '@factoria-js/sentry',
  boot({ hooks, app, logger, config }) {
    if (!(config.enabled ?? app.env === 'production')) return

    reporter = config.shouldReport ?? shouldReportError
    // Init once per process: a second app in the same process reuses the client.
    if (!Sentry.isInitialized()) {
      const environment = config.environment ?? app.env
      Sentry.init(initOptions(config, environment))
      logger.info({ environment }, 'sentry initialized')
    }

    unsubscribers.set(
      hooks,
      hooks.on('http:error', (error, ctx) => {
        captureException(error, {
          tags: {
            layer: 'http',
            method: ctx.method,
            ...(ctx.route?.pattern ? { route: ctx.route.pattern } : {}),
            ...(isFactoriaError(error) ? { fct_code: error.code, status: error.status } : {}),
          },
          extra: {
            requestId: ctx.requestId,
            path: ctx.url.pathname,
          },
        })
      }),
    )
  },
  async shutdown({ hooks }) {
    unsubscribers.get(hooks)?.()
    unsubscribers.delete(hooks)
    if (reporter === undefined) return
    await Sentry.flush(2_000).catch(() => undefined)
    reporter = undefined
  },
})

/**
 * The `@factoria-js/sentry` plugin: reports server faults from `http:error` (route pattern, method, request id and
 * path; never the query string, headers or body) and flushes queued events on shutdown.
 */
export function sentry(options: SentryOptions) {
  return sentryPlugin(options)
}
