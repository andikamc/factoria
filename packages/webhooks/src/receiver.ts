import { FactoriaError } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import type { Middleware } from '@factoria-js/http'
import type { WebhookEvent, WebhookReceiverOptions } from './contracts.ts'
import { verifyDelivery } from './verify.ts'

const STATE_EVENT = 'webhooks.event'
const DEFAULT_REPLAY_TTL_MS = 24 * 60 * 60 * 1000

/** The verified delivery stored by {@link webhookReceiver} when no `process` callback is configured. */
export function webhookEvent(ctx: Pick<HttpContext, 'state'>): WebhookEvent {
  const event = ctx.state[STATE_EVENT]
  if (event === undefined) throw new Error('webhookEvent() needs the webhookReceiver middleware on this route.')
  return event as WebhookEvent
}

/** 401 with the standard problem body. It carries the same text for every failure: no reason is given away. */
function rejected(ctx: HttpContext, cause: unknown, reason: string): Response {
  const error = new FactoriaError('FCT_E108', 'The webhook delivery was rejected.', { meta: { reason }, cause })
  return new Response(JSON.stringify(error.toProblem(ctx.requestId)), { status: error.status, headers: { 'content-type': 'application/problem+json' } })
}

/**
 * Route middleware that accepts a webhook only when it is genuine and new.
 *
 * 1. Reads the raw body from a clone (before the kernel parses it) and verifies the signature
 *    with a constant-time comparison, plus the 5-minute timestamp window where the scheme signs one.
 * 2. Remembers the delivery id in the cache (`add(id, …, ttl)`); a second delivery with the same id is rejected.
 * 3. Hands the event to `process`, or stores it for the handler (read it with {@link webhookEvent}).
 *
 * Anything wrong answers `401 FCT_E108` with a fixed body. The reason goes to `error.meta` only.
 * If `process` throws, the id is forgotten again so the sender's retry is accepted.
 */
export function webhookReceiver(options: WebhookReceiverOptions): Middleware {
  const ttl = options.replayTtlMs ?? DEFAULT_REPLAY_TTL_MS
  return async (ctx, next) => {
    let event: WebhookEvent
    try {
      const rawBody = new Uint8Array(await ctx.request.clone().arrayBuffer())
      event = verifyDelivery({
        driver: options.driver,
        secret: options.secret,
        headers: ctx.headers,
        rawBody,
        ...(options.toleranceSeconds === undefined ? {} : { toleranceSeconds: options.toleranceSeconds }),
        ...(options.now === undefined ? {} : { now: options.now }),
      })
    } catch (error) {
      if (error instanceof FactoriaError && error.code === 'FCT_E108') return rejected(ctx, error, String(error.meta.reason))
      return rejected(ctx, error, 'unreadable body')
    }

    const replayKey = `webhook:${event.driver}:${event.id}`
    if (options.cache !== undefined && !(await options.cache.add(replayKey, 1, ttl))) {
      return rejected(ctx, undefined, 'replayed delivery')
    }

    if (options.process === undefined) {
      ctx.state[STATE_EVENT] = event
      try {
        return await next()
      } catch (error) {
        await options.cache?.forget(replayKey)
        throw error
      }
    }
    try {
      await options.process(event)
    } catch (error) {
      await options.cache?.forget(replayKey)
      throw error
    }
    return Response.json({ received: true })
  }
}
