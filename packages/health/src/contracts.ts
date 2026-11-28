import type { OutageGuard } from '@factoria-js/database'

/** Outcome of one readiness check. */
export interface HealthCheckResult {
  readonly ok: boolean
  readonly message?: string
}

/** A named readiness check passed to `health({ checks })`; a throw or rejection counts as a failure. */
export type HealthCheckFunction = (signal: AbortSignal) => HealthCheckResult | Promise<HealthCheckResult>

export interface HealthOptions {
  /** Extra readiness checks by name. */
  readonly checks?: Readonly<Record<string, HealthCheckFunction>>
  /** URL prefix of the endpoints (default `/health`): `<path>/live` and `<path>/ready`. */
  readonly path?: string
  /** Per-check timeout in ms (default 5000). */
  readonly timeout?: number
  /**
   * Outage guards (`createOutageGuard` from @factoria-js/database) by connection name. When the pool query of the
   * built-in `database` check fails for such a connection, its guard's shared fresh-connection probe decides:
   * `degraded` (answers: still ready, 200) or `down` (503), consistent with what the error reporter alerts on.
   */
  readonly outage?: Readonly<Record<string, OutageGuard>>
}

export interface HealthCheckReport {
  readonly ok: boolean
  /** Set by the `database` check when an outage guard classified a failure (`degraded` stays ok). */
  readonly status?: 'degraded' | 'down'
  readonly message?: string
}

export interface ReadinessReport {
  /** `shutting_down` once `app:terminating` fired. */
  readonly status: 'ok' | 'unavailable' | 'shutting_down'
  readonly checks: Readonly<Record<string, HealthCheckReport>>
}

/** Options for {@link checkReadiness}. */
export interface CheckReadinessOptions {
  /** Extra readiness checks by name, merged over any checks configured on `health()`. */
  readonly checks?: Readonly<Record<string, HealthCheckFunction>>
  /** Per-check timeout in ms. Defaults to the `health()` plugin's `timeout`, or 5000. */
  readonly timeout?: number
  /** Outage guards by connection name, merged over any guards configured on `health()`. */
  readonly outage?: Readonly<Record<string, OutageGuard>>
}
