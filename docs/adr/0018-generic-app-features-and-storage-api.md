# 0018. Generic app features in the framework, and a Laravel-level storage API

- **Status:** Accepted (2026-11-25, approved by the maintainer; the code shipped in the 2026-11-23 release)
- **Date:** 2026-11-23
- **Amends:** the locked contracts of `@factoria-js/core`, `@factoria-js/http`, `@factoria-js/queue`, `@factoria-js/database` and `@factoria-js/storage` ([ADR 0006](0006-monorepo-tooling-and-locked-contracts.md)).

## Context

Apps that do file and image processing, streaming exports and client-database queries need several generic pieces the framework did not have: Sentry error reporting, a request access log, a log line for 5xx responses a handler returned, job start and finish lines, container memory and CPU limits, a stall watchdog for long jobs, a one-statement guard for client SQL, file type detection for Office files, and S3 object ACLs. Without them, every such app writes them again.

`@factoria-js/storage` covers put, get, stream, exists, delete, URLs and safe uploads. Laravel's `Storage` facade, which many developers know, also has copy and move, metadata, directory listing, visibility, download responses, temporary upload URLs, scoped and read-only disks, and `Storage::fake()` for tests ([Laravel 12 File Storage](https://laravel.com/docs/12.x/filesystem)).

## Decision

1. **New package `@factoria-js/sentry`.** We will publish a `sentry()` plugin with `@sentry/node` as a peer dependency, so only apps that install it pull in the SDK. It reports server faults only (5xx, unexpected throws). It sends the route pattern, the method and the path, never the query string, headers or body. The default `Http` integration stays off because it adds response listeners past Node's limit of 10.

2. **Logging plugins in `@factoria-js/http` and `@factoria-js/queue`.** `requestLog()` and `serverErrorLog()` in `http`, and `loggedJob()` in `queue`, are opt-in. They never log query strings, bodies or job payloads, and never change the response or the job result.

3. **Resource helpers and `StallWatchdog` in `@factoria-js/core`.** They take a probe argument so they can be tested. They read the values again on every call, so a pod resize is picked up. New error code `FCT_E138` (work stalled).

4. **Client SQL helpers in `@factoria-js/database`.** `singleStatement`, `countSql` and `hasTrailingLimit` take the connection's dialect. MySQL comment and string rules (`#`, backslash escapes, backticks) apply only to the `mysql` dialect. Other engines use standard SQL rules and refuse PostgreSQL dollar quotes. These helpers are not an injection filter: the SQL belongs to the client by design and runs with the client's own credentials. New error code `FCT_E141`.

5. **Laravel-level storage.** We will add the new driver operations as **optional** members of `Disk`, as was done for `putFile`, so custom disks written for today's interface still type-check. Both built-in disks implement all of them. `storage.disk()` returns a `Filesystem`, which extends `Disk` and adds the Laravel-level methods. Operations a disk lacks fail with `FCT_E140`; writes to a `readOnly()` disk fail with `FCT_E139`. `sniffType` also recognises ZIP, the OOXML formats and legacy OLE files, but `storeUpload` still accepts only the types an app lists in `allowedTypes`.

6. **Not included.** No `storage:link` (files are served through routes that check permissions), no SFTP or FTP driver, and no image processing in storage. `sharp` ships libvips under LGPL-3.0-or-later, which `scripts/license-check.ts` refuses, so resizing stays in apps.

## Consequences

- Positive: about 900 lines that each app would otherwise write come from the framework, with tests. The storage API matches what Laravel developers expect.
- Positive: every addition is optional or additive. Existing apps and custom disks keep compiling and behave the same.
- Negative: `Disk` grows by about ten optional methods, so a custom disk silently lacks them until it implements them. The `FCT_E140` message names the missing operation.
- Negative: the S3 disk now signs CopyObject, ListObjectsV2, DeleteObjects and ACL calls. Buckets with ACLs disabled ("bucket owner enforced") refuse the visibility calls; the README says so.
- **Note (2026-11-30):** decision 1 is superseded by [ADR 0027](0027-bundled-runtime-dependencies-and-batch-4.md): `@sentry/node` is now a dependency of `@factoria-js/sentry`, not a peer.
