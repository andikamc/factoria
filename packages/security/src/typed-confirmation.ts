import { timingSafeEqual } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import type { TypedConfirmationOptions } from './contracts.ts'

/**
 * Checks that `actual` is exactly `expected`, for a destructive action that needs the user to type a phrase
 * (the same rule `@factoria-js/console` applies to commands). Call it in the handler, after the body is parsed:
 * the middleware chain runs before the body is read, so this cannot be a middleware.
 *
 * A value that is missing, not a string, or not equal is refused with `FCT_E042` (422) and a JSON Pointer
 * to `field`. The comparison is constant-time, and the phrase never appears in the error. An empty `expected`
 * is a misconfiguration and throws `FCT_E024` rather than accepting anything.
 */
export function assertTypedConfirmation(
  actual: unknown,
  expected: string,
  field = 'confirmation',
  options?: TypedConfirmationOptions,
): void {
  if (expected === '') throw new FactoriaError('FCT_E024', '[@factoria-js/security] Invalid typed confirmation: the expected phrase is empty.')
  const given = typeof actual === 'string' ? Buffer.from(actual) : undefined
  const want = Buffer.from(expected)
  if (given !== undefined && given.length === want.length && timingSafeEqual(given, want)) return
  const customMessage = options?.message !== undefined && options.message !== '' ? options.message : undefined
  throw new FactoriaError('FCT_E042', customMessage ?? 'Validation failed.', {
    expose: true,
    issues: [{ pointer: `#/${field}`, detail: customMessage ?? 'does not match the required confirmation phrase' }],
  })
}
