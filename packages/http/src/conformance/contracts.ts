/**
 * Locked contract of `@factoria-js/http/conformance`.
 *
 * A driver passes when every case passes against a real server it started. The suite owns the
 * app, routes, and assertions; the driver under test only provides transport.
 */
import type { HttpDriver } from '../contracts.ts'

export type ConformanceArea =
  | 'routing'
  | 'middleware'
  | 'validation'
  | 'errors'
  | 'headers'
  | 'streaming'
  | 'upgrade'
  | 'timeouts'
  | 'cancellation'
  | 'compression'

export interface ConformanceOptions {
  /** Creates a fresh driver for the run, e.g. `() => node()`. */
  readonly driver: () => HttpDriver
  /** Areas to skip, each with a reason printed in the test name (e.g. a driver without upgrade). */
  readonly skip?: Partial<Readonly<Record<ConformanceArea, string>>>
  /** Per-case timeout in ms. Default 10000. */
  readonly timeout?: number
}

export interface ConformanceCase {
  readonly area: ConformanceArea
  readonly name: string
}
