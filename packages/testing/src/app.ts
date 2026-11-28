import { randomBytes } from 'node:crypto'
import { FactoriaError, createApp } from '@factoria-js/core'
import type { AnyToken, Application, Container, CreateAppOptions, Factory, HttpContext, PluginEntry } from '@factoria-js/core'
import type { HttpKernel, Router } from '@factoria-js/http'
import { createTestAppClient } from './client.ts'
import type { ActingAsHandler, TestApp, TestAppOptions, TestClient, TestListenOptions, TestListener } from './contracts.ts'
import { fakeEvents } from './events.ts'
import { recordHooks } from './hooks.ts'
import { captureLogs } from './logs.ts'

type HttpModule = typeof import('@factoria-js/http')

function entryName(entry: PluginEntry): string {
  return 'plugin' in entry ? entry.plugin.name : entry.name
}

function applyReplacePlugins(
  entries: readonly PluginEntry[],
  replacements: Readonly<Record<string, PluginEntry>>,
): readonly PluginEntry[] {
  const list = [...entries]
  for (const [name, replacement] of Object.entries(replacements)) {
    const index = list.findIndex((entry) => entryName(entry) === name)
    if (index === -1) {
      const available = list.map(entryName)
      throw new Error(
        `replacePlugins: unknown plugin "${name}". Registered plugins: ${available.length > 0 ? available.join(', ') : '(none)'}.`,
      )
    }
    list[index] = replacement
  }
  return list
}

/** `@factoria-js/http` is an optional peer: it is imported on first use, never at load time. */
async function loadHttp(): Promise<HttpModule> {
  try {
    return await import('@factoria-js/http')
  } catch (cause) {
    if ((cause as { code?: unknown } | null)?.code !== 'ERR_MODULE_NOT_FOUND') throw cause
    throw new FactoriaError('FCT_E061', '@factoria-js/http is not installed; createTestApp().http needs it.', { cause })
  }
}

/**
 * Boots an app for a test: captured logs, recorded hooks and events, `container.swap()` that is undone on
 * `close()`, and (with `@factoria-js/http`) an in-process HTTP client. Use `await using` or call `close()`.
 * If startup throws, the app is shut down and the original error is rethrown.
 */
export async function createTestApp(options: TestAppOptions = {}): Promise<TestApp> {
  const { routes, server, start = true, logLevel, setup, replacePlugins, plugins: rawPlugins, ...appOptions } = options
  const plugins: CreateAppOptions['plugins'] =
    replacePlugins === undefined
      ? rawPlugins
      : typeof rawPlugins === 'function'
        ? (env) => applyReplacePlugins(rawPlugins(env), replacePlugins)
        : applyReplacePlugins(rawPlugins ?? [], replacePlugins)
  const logs = captureLogs(logLevel)
  const app: Application = createApp({
    name: 'test-app',
    environment: 'test',
    debug: false,
    processEnv: {},
    ...appOptions,
    ...(plugins === undefined ? {} : { plugins }),
    loggerInstance: logs.logger,
  })
  // Recording starts before register() so app:booting and friends are seen.
  const hooks = recordHooks(app.hooks)
  const events = fakeEvents(app.events)
  const swapped = new Set<AnyToken>()

  const stopRecording = (): void => {
    hooks.stop()
    events.stop()
  }

  try {
    await app.register()
    if (routes !== undefined) {
      // Routes go in before boot: the http() plugin mounts them on `app:booted`, the kernel on creation.
      let router: Router
      if (app.container.has('http.router')) {
        router = app.container.make('http.router')
      } else {
        router = (await loadHttp()).createRouter()
        app.container.instance('http.router', router)
      }
      routes(router)
    }
    if (start) await app.run()
    // Runs once the app is up; a throw takes the same shutdown path as a failed boot.
    if (setup !== undefined) await setup(app)
  } catch (error) {
    stopRecording()
    // A failed boot already shut the app down; shutdown() is idempotent and must not mask the real error.
    await app.shutdown('startup failed').catch(() => undefined)
    throw error
  }

  let kernelPromise: Promise<HttpKernel> | undefined
  const kernel = (): Promise<HttpKernel> => {
    kernelPromise ??= (async () => {
      const { createHttpKernel } = await loadHttp()
      return createHttpKernel(app, server ?? (app.container.has('http.config') ? app.container.make('http.config') : {}))
    })()
    return kernelPromise
  }

  const authGuardsToken = 'auth.guards' as AnyToken
  const hasSessionMiddleware = app.extensions.get('middleware').some(({ args }) => args[0] === 'session')
  const actingAsTokens = new Map<string, { readonly user: unknown; readonly guard: string }>()
  const actingAsPrefix = randomBytes(16).toString('hex')
  const actingAsHandler: ActingAsHandler = async (user, actingOptions, post) => {
    if (!app.container.has(authGuardsToken)) throw new Error('actingAs() requires auth() to be installed in createTestApp().')
    if (!hasSessionMiddleware) throw new Error('actingAs() requires the @factoria-js/session plugin in createTestApp().')
    if (!app.container.has('http.router')) throw new Error('actingAs() requires the @factoria-js/http plugin or a test router in createTestApp().')
    const binding = app.container.make(authGuardsToken as never) as unknown as {
      readonly default: string
      readonly guards: Readonly<Record<string, unknown>>
    }
    const name = actingOptions?.guard ?? binding.default
    const guard = Object.hasOwn(binding.guards, name) ? binding.guards[name] as { login?: unknown } | undefined : undefined
    if (guard === undefined) throw new Error(`actingAs(): unknown auth guard "${name}".`)
    if (typeof guard.login !== 'function') throw new Error(`actingAs(): auth guard "${name}" does not support login (token guards cannot sign in).`)
    const token = randomBytes(32).toString('hex')
    actingAsTokens.set(token, { user, guard: name })
    try {
      const response = await post(`/__factoria_test/${actingAsPrefix}/acting-as`, 'x-test-acting-as-token', token)
      if (response.status !== 204) throw new Error(`actingAs(): sign-in route failed with status ${response.status}.`)
    } finally {
      actingAsTokens.delete(token)
    }
  }
  if (app.container.has(authGuardsToken) && hasSessionMiddleware && app.container.has('http.router')) {
    const binding = app.container.make(authGuardsToken as never) as unknown as {
      readonly guards: Readonly<Record<string, unknown>>
    }
    const router = app.container.make('http.router')
    router.post(`/__factoria_test/${actingAsPrefix}/acting-as`, { use: ['session'] }, async (ctx) => {
      const token = ctx.headers.get('x-test-acting-as-token')
      const entry = token === null ? undefined : actingAsTokens.get(token)
      if (token === null || entry === undefined) return new Response(null, { status: 404 })
      actingAsTokens.delete(token)
      const guard = Object.hasOwn(binding.guards, entry.guard)
        ? binding.guards[entry.guard] as { login?: (context: HttpContext, user: unknown) => Promise<void> } | undefined
        : undefined
      if (guard === undefined || typeof guard.login !== 'function') return new Response(null, { status: 404 })
      await guard.login(ctx, entry.user)
      return new Response(null, { status: 204 })
    })
  }

  const client = createTestAppClient(async (request, fetchOptions) => (await kernel()).fetch(request, fetchOptions), actingAsHandler)

  const swap = ((token: AnyToken, factory: Factory<unknown>): Container => {
    swapped.add(token)
    return app.container.swap(token as never, factory as never)
  }) as Container['swap']

  const listeners = new Set<() => Promise<void>>()
  const listen = async (listenOptions: TestListenOptions = {}): Promise<TestListener> => {
    const { createHttpServer } = await loadHttp()
    const baseConfig = server ?? (app.container.has('http.config') ? app.container.make('http.config') : {})
    const host = listenOptions.host ?? server?.host ?? '127.0.0.1'
    const httpServer = await createHttpServer(app, { ...baseConfig, host, port: 0 })
    let stopped = false
    const stopListener = async (): Promise<void> => {
      if (stopped) return
      stopped = true
      listeners.delete(stopListener)
      await httpServer.close()
    }
    listeners.add(stopListener)
    try {
      const address = await httpServer.listen()
      const formattedHost = address.address.includes(':') ? `[${address.address}]` : address.address
      const url = `http://${formattedHost}:${address.port}`
      return {
        url,
        close: stopListener,
        [Symbol.asyncDispose]: stopListener,
      }
    } catch (error) {
      await stopListener().catch(() => undefined)
      throw error
    }
  }

  let closing: ReturnType<Application['shutdown']> | undefined
  const close: TestApp['close'] = () => {
    closing ??= (async () => {
      await Promise.all([...listeners].map((stopListener) => stopListener()))
      for (const token of swapped) app.container.restore(token)
      stopRecording()
      return app.shutdown('test finished')
    })()
    return closing
  }

  return {
    app,
    logs,
    hooks,
    events,
    get http(): TestClient {
      return client
    },
    kernel,
    listen,
    swap,
    emit: (name, ...args) => app.hooks.emit(name, ...args),
    close,
    [Symbol.asyncDispose]: async () => {
      await close()
    },
  }
}
