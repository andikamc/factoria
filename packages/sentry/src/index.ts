// Type-only and erased on emit. `tsc -p tsconfig.build.json` checks one package at a time, so the `http:*` hook
// types declared by @factoria-js/http must be reachable from here when this package builds on its own.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/http'
// oxlint-enable unicorn/require-module-specifiers
export { captureException, sentry, shouldReportError } from './plugin.ts'
export type { CaptureContext, SentryOptions } from './contracts.ts'
