# @factoria-js/health

- **Version**: `1.3.0`
- **Directory**: `packages/health`
- **Description**: Factoria health: liveness and readiness endpoints with pluggable checks and shutdown-aware readiness

## README

# @factoria-js/health

Liveness and readiness endpoints for load balancers and orchestrators.

- `GET /health/live` answers `200 { "status": "ok" }` while the process runs.
- `GET /health/ready` runs every check and answers `200` when all pass, `503` when one fails or times out.
- Readiness flips to `503` (`shutting_down`) as soon as the app starts terminating, before the HTTP drain, so traffic moves away first.

## Use it

```ts
import { createApp } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { health } from '@factoria-js/health'

export const app = createApp({
  name: 'billing',
  plugins: [
    http(),
    health({
      checks: {
        // A check gets an AbortSignal and must finish within `timeout` (default 2000 ms).
        upstream: async () => ({ ok: true }),
      },
    }),
  ],
})
```

With `@factoria-js/database` registered, a `database` check (`select 1`) is added automatically.

### Directories that must exist

`directoryCheck(path)` passes when `path` exists and is a directory. It fails with a message naming the path when the path is missing or is a file, so an image that lacks its views folder answers `503` instead of `200`. The check uses only `stat` from `@factoria-js/support/fs/promises`; health has no dependency on the template or view packages.

```ts
import { health, directoryCheck } from '@factoria-js/health'

export const plugins = [health({ checks: { views: directoryCheck('resources/views') } })]
```

### Database outages: degraded or down

A failed `select 1` on the pool can mean the pool is exhausted while the server is fine. Pass outage guards (`createOutageGuard` from `@factoria-js/database`) by connection name. When the pool query fails with a connection error, the guard's fresh-connection probe decides:

- `degraded`: a fresh connection answers. The check stays `ok` and readiness answers 200, so the instance keeps serving.
- `down`: no fresh connection answers. Readiness answers 503.

The probe is the one the error reporter uses. It is shared, so only one probe runs at a time across processes. Readiness never claims the alert, so the error reporter still sends it once per cooldown. See the database README, "Outage-aware alerting", for how to plug the guard into error reporting.

<!-- no-test -->
```ts
const outage: Record<string, OutageGuard> = {}
health({ outage }) // filled once 'db' exists: outage.main = createOutageGuard(app.container.make('db'))
```

## Options

| Option | Default | Meaning |
|---|---|---|
| `path` | `/health` | Prefix of the two endpoints |
| `checks` | `{}` | Named checks: `(signal) => Promise<{ ok, message? }>` |
| `timeout` | `2000` | Milliseconds per check; a slower check fails |
| `outage` | `{}` | Outage guards by connection name: the `database` check reports `degraded` or `down` through them |

Other plugins add checks through the core extension point `extend.healthCheck({ name, run })` in their `boot()`.

### In-process readiness check

Call `checkReadiness(container, options?)` from a CLI command, startup probe, or test to run the same registered readiness checks in-process and get the same `ReadinessReport` shape as `GET /health/ready`:

```ts
import { createApp } from '@factoria-js/core'
import { checkReadiness, health } from '@factoria-js/health'
import { http } from '@factoria-js/http'

export async function probe() {
  const app = createApp({ name: 'billing', environment: 'test', debug: false, processEnv: {}, plugins: [http(), health()] })
  await app.run()
  const report = await checkReadiness(app.container)
  await app.shutdown()
  return report.status
}
```

## Response

```json
{ "status": "unavailable", "checks": { "database": { "ok": true }, "upstream": { "ok": false, "message": "timed out" } } }
```

## Public entry point

`packages/health/src/index.ts`

```ts
// Type-only and erased on emit. `tsc -p tsconfig.build.json` checks one package at a time (and any package that
// imports this one reads this file too), so the module augmentations declared by the packages below (hook names,
// container bindings, request types) must be reachable from here. Without it the package builds in the root
// project but not on its own, and publishing fails.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/database'
import type {} from '@factoria-js/http'
// oxlint-enable unicorn/require-module-specifiers
export { checkReadiness, health } from './plugin.ts'
export { directoryCheck } from './directory-check.ts'
export type {
  CheckReadinessOptions,
  HealthCheckFunction,
  HealthCheckReport,
  HealthCheckResult,
  HealthOptions,
  ReadinessReport,
} from './contracts.ts'
```
