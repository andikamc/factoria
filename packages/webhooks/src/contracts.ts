/**
 * Public contracts of `@factoria-js/webhooks`.
 */
import type { CacheStore } from '@factoria-js/cache/contracts'
import type { HttpClient } from '@factoria-js/http-client/contracts'

/** Built-in verification drivers. */
export type WebhookDriver = 'standard' | 'github' | 'stripe' | 'midtrans'

/** A delivery whose signature, age and uniqueness were checked. */
export interface WebhookEvent {
  /**
   * Replay key, used for dedupe: `webhook-id`, `github:` + SHA-256 of the signed body, the Stripe event id, or the
   * Midtrans transaction key. Always derived from signed data, never from an unsigned header.
   */
  readonly id: string
  /** The `X-GitHub-Delivery` header (github driver only). Unsigned by GitHub: informational, never used for dedupe. */
  readonly deliveryId?: string
  readonly driver: WebhookDriver
  /** The parsed JSON body, or `undefined` when the body is not JSON. */
  readonly payload: unknown
  /** The body exactly as received (the bytes that were signed). */
  readonly rawBody: string
  readonly headers: Headers
}

export interface VerifyInput {
  readonly driver: WebhookDriver
  /** `whsec_<base64>` (standard), shared secret (github, stripe), server key (midtrans). A list allows rotation. */
  readonly secret: string | readonly string[]
  readonly headers: Headers
  /** The raw request body: the exact bytes that were signed. */
  readonly rawBody: Uint8Array | string
  /** Largest accepted clock difference in seconds for drivers that sign a timestamp. Default 300. */
  readonly toleranceSeconds?: number
  /** Clock override (tests). */
  readonly now?: () => Date
}

export interface WebhookReceiverOptions {
  readonly driver: WebhookDriver
  readonly secret: string | readonly string[]
  /** Where seen delivery ids are remembered (`add(id, …, ttl)`); omit to disable replay protection (not advised). */
  readonly cache?: Pick<CacheStore, 'add' | 'forget'>
  /** How long a delivery id is remembered. Default 24 hours. */
  readonly replayTtlMs?: number
  readonly toleranceSeconds?: number
  /**
   * Called with each verified, first-seen delivery. Use `queue.dispatch(...)` inside it so the
   * HTTP response is not held up. When set, the middleware answers `200 {"received":true}` itself;
   * when omitted the route handler runs and reads the event with {@link webhookEvent}.
   */
  readonly process?: (event: WebhookEvent) => void | Promise<void>
  readonly now?: () => Date
}

/** Where an outgoing event goes. */
export interface WebhookEndpoint {
  readonly url: string
  /** Signing secret, `whsec_<base64>`. */
  readonly secret: string
}

export interface OutgoingEvent {
  /** Event id, used as `webhook-id`. Default: a random UUID. */
  readonly id?: string
  readonly type: string
  readonly data: unknown
}

export interface SendWebhookOptions {
  /** Client used for delivery; it is always called in `untrusted` mode. Default: a fresh client. */
  readonly client?: HttpClient
  readonly now?: () => Date
  readonly timeoutMs?: number
}

export interface SendResult {
  readonly id: string
  readonly status: number
  readonly ok: boolean
}
