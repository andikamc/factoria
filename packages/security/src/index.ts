/**
 * Public API of `@factoria-js/security`: CSRF guard, CORS and rate limiting
 * as HTTP middleware, plus a plugin that registers them by name.
 */
// Type-only and erased on emit. `tsc -p tsconfig.build.json` checks one package at a time (and any package that
// imports this one reads this file too), so the module augmentations declared by the packages below (hook names,
// container bindings, request types) must be reachable from here. Without it the package builds in the root
// project but not on its own, and publishing fails.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/cache'
import type {} from '@factoria-js/http'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { cors, corsPreflight } from './cors.ts'
export { CSRF_COOKIE, csrf, csrfToken } from './csrf.ts'
export { security } from './plugin.ts'
export { attemptLimiter } from './attempt-limiter.ts'
export { rateLimit, rateLimitKey } from './rate-limit.ts'
export { assertTypedConfirmation } from './typed-confirmation.ts'
export { signToken, verifyToken } from './tokens.ts'
export type { TokenClaims, TokenOptions, VerifyTokenOptions } from './tokens.ts'
