/**
 * Public API of `@factoria-js/form-trap`: a hidden trap field plus a minimum fill time that keep spam bots
 * out of HTML forms. Inspired by spatie/laravel-honeypot (https://github.com/spatie/laravel-honeypot).
 */
// Type-only and erased on emit: the module augmentations of these packages (middleware, view helpers) must be
// reachable when this package is built on its own (see @factoria-js/security's index for the full reason).
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/http'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { formTrapMiddleware } from './middleware.ts'
export { formTrap } from './plugin.ts'
export { createFormTrap } from './trap.ts'
