# @factoria-js/sentry

- **Version**: `1.1.0`
- **Directory**: `packages/sentry`
- **Description**: Factoria Sentry: reports server faults (5xx and unexpected throws) with route, request id and path, never query strings, headers or bodies

## README

# @factoria-js/sentry

Reports server faults to Sentry: 5xx responses and unexpected throws. Client errors (4xx, including validation failures) are not sent, so real alerts are not drowned out.

- Each reported error carries the route pattern, the method, the request id and the path. `fct_code` and `status` tags are added for a `FactoriaError`.
- The query string, headers and body are never sent. The path is the pathname only.
- The default Sentry `Http` integration is removed. It adds a response listener for every request and logs `MaxListenersExceededWarning` past Node's limit of 10.
- Reporting is off outside production unless `enabled` is set, so local development and tests never send events.

## Install

```sh
pnpm add @factoria-js/sentry @sentry/node
```

`@sentry/node` is a peer dependency: only apps that install this plugin pull in the SDK.

## Use it

```ts
import { createApp } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { sentry } from '@factoria-js/sentry'

export const app = createApp({
  name: 'billing',
  plugins: [
    http(),
    sentry({ dsn: process.env.SENTRY_DSN!, release: process.env.SENTRY_RELEASE }),
  ],
})
```

## Options

The options are the exported type `SentryOptions`.

| Option | Default | Meaning |
|---|---|---|
| `dsn` | required | Sentry DSN |
| `environment` | the app environment | Sentry environment name |
| `release` | none | Release identifier |
| `tracesSampleRate` | `0` | Share of requests traced (0 to 1) |
| `enabled` | `app.env === 'production'` | Whether reporting runs |
| `shouldReport` | `shouldReportError` (5xx only) | Decides whether an error is reported |
| `init` | `{}` | Extra `Sentry.init` options, such as `beforeSend`, `sampleRate` or `transport` |

## Sent and not sent

| Sent | Not sent |
|---|---|
| Error, stack trace, route pattern, method, request id, path | Query string, headers, cookies, request body |
| `fct_code` and `status` for a `FactoriaError` | Client errors (4xx, validation failures) |

## Reporting other errors

`captureException(error, { tags, extra })` reports an error from a job or the worker. It is a no-op until the plugin has initialised Sentry, and when `shouldReport` returns false. The second argument is the exported type `CaptureContext`.

## Public entry point

`packages/sentry/src/index.ts`

```ts
// Type-only and erased on emit. `tsc -p tsconfig.build.json` checks one package at a time, so the `http:*` hook
// types declared by @factoria-js/http must be reachable from here when this package builds on its own.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/http'
// oxlint-enable unicorn/require-module-specifiers
export { captureException, sentry, shouldReportError } from './plugin.ts'
export type { CaptureContext, SentryOptions } from './contracts.ts'
```
