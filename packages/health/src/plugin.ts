import { definePlugin } from '@factoria-js/core'
import type { AppContext, Container, HealthCheck } from '@factoria-js/core'
// Type-only: @factoria-js/database stays optional at run time (the check runs only when 'db' is bound).
import type { OutageGuard } from '@factoria-js/database'
import type { Router } from '@factoria-js/http'

/** FCT_E070 / FCT_E122: no connection could be obtained (same rule as `isConnectionError` in @factoria-js/database). */
function isConnectionError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === 'FCT_E070' || code === 'FCT_E122'
}
import type { CheckReadinessOptions, HealthCheckReport, HealthOptions, ReadinessReport } from './contracts.ts'

const DEFAULT_PATH = '/health'
const DEFAULT_TIMEOUT = 5000

interface NamedCheck {
  readonly name: string
  readonly run: (signal: AbortSignal) => Promise<HealthCheckReport>
}

interface HealthRuntime {
  readonly options: HealthOptions
  shuttingDown: boolean
  appContext: AppContext | undefined
}

const healthStates = new WeakMap<Container, HealthRuntime>()

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Runs one check with a timeout; a throw, rejection or timeout is a failed check, never an exception. */
async function runCheck(check: NamedCheck, timeout: number): Promise<[string, HealthCheckReport]> {
  const signal = AbortSignal.timeout(timeout)
  let timer: NodeJS.Timeout | undefined
  const timedOut = new Promise<HealthCheckReport>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, message: `timed out after ${timeout} ms` }), timeout)
    timer.unref()
  })
  try {
    return [check.name, await Promise.race([check.run(signal), timedOut])]
  } catch (error) {
    return [check.name, { ok: false, message: describeError(error) }]
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The built-in database check: every configured connection answers `select 1`. Only when `'db'` is bound.
 * With `outage` guards, a connection whose pool query fails is classified the way the error reporter sees it:
 * `degraded` (a fresh connection answers, the instance keeps serving) or `down` (503).
 */
function databaseCheck(container: Container, guards: Readonly<Record<string, OutageGuard>>): NamedCheck | undefined {
  if (!container.has('db')) return undefined
  return {
    name: 'database',
    async run(signal) {
      const db = container.make('db')
      const down: string[] = []
      const degraded: string[] = []
      for (const name of db.names) {
        try {
          await db.connection(name).rawQuery('select 1', [], { signal })
        } catch (error) {
          const guard = guards[name]
          const status = guard !== undefined && isConnectionError(error) ? await guard.status() : 'down'
          ;(status === 'degraded' ? degraded : down).push(`${name}: ${describeError(error)}`)
        }
      }
      if (down.length > 0) return { ok: false, status: 'down', message: [...down, ...degraded].join('; ') }
      if (degraded.length > 0) return { ok: true, status: 'degraded', message: degraded.join('; ') }
      return { ok: true }
    },
  }
}

function normalizePath(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

/**
 * Runs the registered readiness checks (built-in `database` check when `'db'` is bound, `health({ checks })`,
 * plugin `extend.healthCheck` registrations, and any extra `options.checks`) in-process and returns the same
 * {@link ReadinessReport} shape as `GET /health/ready`.
 */
export async function checkReadiness(container: Container, options?: CheckReadinessOptions): Promise<ReadinessReport> {
  const runtime = healthStates.get(container)
  if (runtime?.shuttingDown === true) {
    return { status: 'shutting_down', checks: {} }
  }
  const timeout = options?.timeout ?? runtime?.options.timeout ?? DEFAULT_TIMEOUT
  const outage = { ...runtime?.options.outage, ...options?.outage }
  const configuredChecks = { ...runtime?.options.checks, ...options?.checks }

  const checks: NamedCheck[] = []
  const builtIn = databaseCheck(container, outage)
  if (builtIn !== undefined) checks.push(builtIn)
  for (const [name, check] of Object.entries(configuredChecks)) {
    checks.push({ name, run: async (signal) => await check(signal) })
  }
  // Plugins register checks with `extend.healthCheck({ name, run })` (core extension point).
  for (const entry of runtime?.appContext?.extensions.get('healthCheck') ?? []) {
    const registered = entry.args[0]
    const resolved = typeof registered === 'function' ? await registered() : registered
    const check: HealthCheck = 'default' in resolved ? (resolved as { default: HealthCheck }).default : (resolved as HealthCheck)
    checks.push({
      name: check.name,
      async run(signal) {
        const result = await check.run(signal)
        // `degraded` still serves traffic; only `down` takes the instance out of rotation.
        return result.detail === undefined
          ? { ok: result.status !== 'down' }
          : { ok: result.status !== 'down', message: result.detail }
      },
    })
  }
  const results = await Promise.all(checks.map((check) => runCheck(check, timeout)))
  return {
    status: results.every(([, result]) => result.ok) ? 'ok' : 'unavailable',
    checks: Object.fromEntries(results),
  }
}

const healthPlugin = definePlugin<HealthOptions | undefined>({
  name: '@factoria-js/health',
  boot({ container, hooks, extend, config }) {
    const options = config ?? {}
    const base = normalizePath(options.path ?? DEFAULT_PATH)
    // Flipped first on app:terminating (this listener is registered at boot, before the HTTP
    // server's own), so readiness reports 503 before the drain starts and the load balancer
    // stops routing here while in-flight requests finish.
    const runtime: HealthRuntime = { options, shuttingDown: false, appContext: undefined }
    healthStates.set(container, runtime)
    hooks.on('app:terminating', () => {
      runtime.shuttingDown = true
    })
    // Route handlers get no app handle; keep the one app:booted passes, to read plugin-registered checks.
    hooks.on('app:booted', (app) => {
      runtime.appContext = app
    })

    extend.router((router: Router) => {
      router.get(`${base}/live`, () => Response.json({ status: 'ok' }))
      router.get(`${base}/ready`, async () => {
        const report = await checkReadiness(container)
        return Response.json(report, { status: report.status === 'ok' ? 200 : 503 })
      })
    })
  },
})

/**
 * The `@factoria-js/health` plugin: `GET <path>/live` (process is up) and `GET <path>/ready`
 * (every check passes; 503 with details otherwise, and 503 from the moment shutdown begins).
 */
export function health(options?: HealthOptions) {
  return healthPlugin(options)
}
