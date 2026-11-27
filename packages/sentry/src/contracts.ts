import type { NodeOptions } from '@sentry/node'

/** Options of the `sentry()` plugin. Only `dsn` is required. */
export interface SentryOptions {
  /** Sentry DSN. It only allows sending events, so it is safe in configuration. */
  readonly dsn: string
  /** Sentry environment (default: the app environment). */
  readonly environment?: string
  /** Release identifier attached to events. */
  readonly release?: string
  /** Share of requests traced, 0 to 1 (default 0: no tracing). */
  readonly tracesSampleRate?: number
  /** Whether reporting runs (default: `app.env === 'production'`). */
  readonly enabled?: boolean
  /** Decides whether an error is reported (default: `shouldReportError`, server faults only). */
  readonly shouldReport?: (error: unknown) => boolean
  /** Extra `Sentry.init` options, such as `beforeSend`, `sampleRate` or `transport`. */
  readonly init?: Omit<NodeOptions, 'dsn' | 'environment' | 'release' | 'tracesSampleRate'>
}

/** Tags and extra data attached to a reported exception. Values are never request bodies or headers. */
export interface CaptureContext {
  readonly tags?: Readonly<Record<string, string | number | boolean>>
  readonly extra?: Readonly<Record<string, unknown>>
}
