import type { AddressInfo } from 'node:net'
import { definePlugin } from '@factoria-js/core'
import type { AppContext } from '@factoria-js/core'
import type { HttpDriver, HttpKernel, ServerConfig } from './contracts.ts'
import { createHttpKernel, mountRoutes, resolveServerConfig } from './kernel.ts'
import { createMaintenanceCommands } from './commands.ts'
import { createRouter } from './router.ts'

/** How long graceful shutdown waits for in-flight requests before connections are forced closed. */
const DEFAULT_DRAIN_TIMEOUT = 10_000

const httpPlugin = definePlugin<ServerConfig | undefined>({
  name: '@factoria-js/http',
  register({ container, config }) {
    // Resolved here so a bad config stops the app at register time with the plugin name.
    container.instance('http.config', resolveServerConfig(config))
    container.singleton('http.router', () => createRouter())
  },
  boot({ container, hooks, extend }) {
    // Mount routes once every plugin has booted, so `fct route:list` (which only registers and
    // boots the app) sees the same routes the server serves. `createHttpKernel` skips sources
    // already mounted here.
    hooks.on('app:booted', (app) => mountRoutes(app, container.make('http.router'), container.make('http.config').routes))
    // `fct down` / `fct up` write and remove the maintenance state file the kernel reads.
    for (const command of createMaintenanceCommands(() => container.make('http.config'))) extend.command(command)
  },
  // The server is started by createHttpServer(), not by the plugin lifecycle: `start` has nothing to do.
  start() {},
})

/**
 * The `@factoria-js/http` plugin. List it in `factoria.config.ts`: it binds `'http.config'` (resolved
 * config) and a lazily created `'http.router'`. Use `createHttpServer()` to run the server.
 */
export function http(config?: ServerConfig) {
  return httpPlugin(config)
}

export interface HttpServer {
  readonly kernel: HttpKernel
  readonly driver: HttpDriver
  /** Starts the driver on the configured host and port and wires WebSocket upgrades. */
  listen(): Promise<AddressInfo>
  /** Stops accepting, waits up to `timeout` ms for in-flight requests, then closes the driver. Safe to call twice. */
  close(timeout?: number): Promise<void>
}

/**
 * Builds the kernel for a registered app and returns the server handle. On `app:terminating`
 * the server shuts down gracefully (`stopAccepting` → `drain` → `driver.close`).
 * `config` defaults to the `'http.config'` binding of the `http()` plugin.
 */
export async function createHttpServer(app: AppContext, config?: ServerConfig): Promise<HttpServer> {
  const source = config ?? (app.container.has('http.config') ? app.container.make('http.config') : {})
  const resolved = resolveServerConfig(source)
  const kernel = await createHttpKernel(app, source)
  const driver = resolved.driver

  let closing: Promise<void> | undefined
  const close = (timeout: number = DEFAULT_DRAIN_TIMEOUT): Promise<void> => {
    closing ??= (async () => {
      kernel.stopAccepting()
      await kernel.drain(timeout)
      await driver.close({ timeout })
    })()
    return closing
  }
  const unsubscribe = app.hooks.on('app:terminating', async () => {
    try {
      await close()
    } finally {
      unsubscribe()
    }
  })

  return {
    kernel,
    driver,
    async listen() {
      const address = await driver.listen(kernel, {
        host: resolved.host,
        port: resolved.port,
        requestTimeout: resolved.requestTimeout,
        headersTimeout: resolved.headersTimeout,
        keepAliveTimeout: resolved.keepAliveTimeout,
      })
      driver.upgrade?.(kernel)
      return address
    },
    close,
  }
}
