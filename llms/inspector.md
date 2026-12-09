# @factoria-js/inspector

- **Version**: `1.1.0`
- **Directory**: `packages/inspector`
- **Description**: Factoria inspector: records requests, queries, jobs, mail and exceptions in development, behind a gate elsewhere

## README

# @factoria-js/inspector

A development inspector: it records requests, database queries, exceptions, and anything other packages report (mail, jobs), and shows them at `/_inspector`.

## Use it

```ts
import { createApp } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { inspector } from '@factoria-js/inspector'

export const app = createApp({
  name: 'billing',
  plugins: [
    http(),
    inspector({
      // Outside `local` the dashboard answers only when the gate returns true; otherwise 404.
      gate: (ctx) => ctx.headers.get('x-admin-token') === process.env.INSPECTOR_TOKEN,
    }),
  ],
})
```

| Option | Default | Meaning |
|---|---|---|
| `path` | `/_inspector` | Dashboard path; JSON at `<path>/entries?type=query` |
| `limit` | `1000` | Entries kept in memory (oldest dropped first) |
| `gate` | none | Access outside `local`. Without a gate the dashboard is a 404 there, so its presence is not revealed |
| `recordInProduction` | `false` | Record outside `local` too (still behind the gate) |
| `hosts` | `[]` | Host names besides loopback that may open the dashboard, for a LAN IP or dev domain. Exact names; `.dev.test` matches `dev.test` and its subdomains |

### DNS rebinding

A malicious page can make your browser resolve its own name (`attacker.test`) to `127.0.0.1` and then read the dashboard, since the browser treats it as same-origin. So the dashboard and its JSON answer only for a loopback Host (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`) or a name in `hosts`. Any other Host gets the same 404 as a disabled tool, in every environment, and the gate is not consulted. The host check runs first; then the usual `local` / `gate` rules apply. To open it by a LAN IP or dev domain, list it: `inspector({ hosts: ['192.168.1.10'] })`.

## What is recorded

- **Requests:** method, path, status and duration, read through the `http:response` filter.
- **Queries:** SQL and duration from the `factoria:db.query` tracing channel. `@factoria-js/database` publishes it only while someone listens, so it costs nothing otherwise.
- **Query log:** `GET /_inspector/queries` summarises one request's queries by SQL shape (literals and `IN` lists are normalised, so `where id = 1` and `where id = 2` are the same shape). A shape seen at least 3 times is listed under `suspect`, with its count, total and slowest duration: that is what an N+1 query looks like. Filter by `?requestId=` to look at one request.
- **Exceptions:** name, message and `FCT_E*` code.
- **Custom entries:** `container.make('inspector').record('mail', { to, subject })`.

`local` is the only environment that records; set `recordInProduction: true` to record elsewhere, and put the dashboard behind `gate`.

Keys that look like secrets (`password`, `token`, `secret`, `authorization`, `cookie`, `api_key`) are stored as `[redacted]`.

`fct inspector:prune [--hours 24]` deletes older entries.

## Public entry point

`packages/inspector/src/index.ts`

```ts
/** Public API of `@factoria-js/inspector`. */
// Type-only and erased on emit. `tsc -p tsconfig.build.json` checks one package at a time (and any package that
// imports this one reads this file too), so the module augmentations declared by the packages below (hook names,
// container bindings, request types) must be reachable from here. Without it the package builds in the root
// project but not on its own, and publishing fails.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/database'
import type {} from '@factoria-js/http'
// oxlint-enable unicorn/require-module-specifiers
export { createInspector, inspector } from './inspector.ts'
export { summarizeQueries } from './query-log.ts'
export type { EntryType, Inspector, InspectorEntry, InspectorOptions } from './inspector.ts'
export type { QuerySummary } from './query-log.ts'
```
