import { createApp, createLogger } from '@factoria-js/core'
import type { Application, CreateAppOptions, HookRegistry, Logger, PluginEntry, StandardSchemaV1 } from '@factoria-js/core'
import { createHttpKernel, createRouter } from '../src/index.ts'
import type { HttpKernel, Router, ServerConfig } from '../src/index.ts'

/** The hook registry; `http:*` hooks are typed by the augmentation in contracts.ts. */
export type HttpHooks = HookRegistry

export const httpHooks = (registry: HookRegistry): HttpHooks => registry

export interface CapturedLogs {
  readonly lines: Record<string, unknown>[]
  readonly logger: Logger
}

/** A logger that records JSON lines instead of printing them. */
export function captureLogs(level: 'debug' | 'error' = 'debug'): CapturedLogs {
  const lines: Record<string, unknown>[] = []
  const logger = createLogger({ level, destination: { write: (line) => lines.push(JSON.parse(line) as Record<string, unknown>) } })
  return { lines, logger }
}

/** `response.json()` typed loosely: tests assert on the shape themselves. */
export const readJson = (response: Response): Promise<any> => response.json() as Promise<any>

/** A hand-written foreign Standard Schema (not from @factoria-js/validator) built from a validate function. */
export function foreignSchema<Output = unknown>(
  validate: (value: unknown) => StandardSchemaV1.Result<Output> | Promise<StandardSchemaV1.Result<Output>>,
): StandardSchemaV1<unknown, Output> {
  return { '~standard': { version: 1, vendor: 'foreign', validate } }
}

/** Foreign schema that accepts anything unchanged; handlers see exactly what the kernel parsed. */
export const acceptAnything: StandardSchemaV1<unknown, any> = foreignSchema<any>((value) => ({ value }))

export interface TestServer {
  readonly app: Application
  readonly kernel: HttpKernel
  readonly router: Router
  readonly logs: CapturedLogs
  /** `kernel.fetch(new Request('http://localhost' + path, init))`. */
  request(path: string, init?: RequestInit): Promise<Response>
}

export interface TestServerOptions {
  readonly register?: (router: Router) => void
  readonly config?: ServerConfig
  readonly plugins?: readonly PluginEntry[]
  readonly app?: Partial<CreateAppOptions>
}

/** Boots an app with the given plugins, mounts routes and creates the kernel. No socket is opened. */
export async function createTestServer(options: TestServerOptions = {}): Promise<TestServer> {
  const logs = captureLogs()
  const app = createApp({
    name: 'http-test',
    environment: 'test',
    debug: false,
    processEnv: {},
    loggerInstance: logs.logger,
    plugins: [...(options.plugins ?? [])],
    ...options.app,
  })
  await app.run()
  const router = createRouter()
  options.register?.(router)
  // The router is bound before the kernel is created, so the kernel serves the routes registered above.
  app.container.instance('http.router', router)
  const kernel = await createHttpKernel(app, options.config)
  return { app, kernel, router, logs, request: (path, init) => kernel.fetch(new Request(`http://localhost${path}`, init)) }
}
