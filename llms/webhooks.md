# @factoria-js/webhooks

- **Version**: `1.2.0`
- **Directory**: `packages/webhooks`
- **Description**: Factoria webhooks: verified incoming deliveries and signed outgoing events

## README

# @factoria-js/webhooks

Receive webhooks that are genuine and new, and send signed webhooks safely. No runtime dependencies; it uses `@factoria-js/cache` for replay protection and `@factoria-js/http-client` for delivery.

## Receive

`webhookReceiver()` is route middleware. It reads the **raw** body from a clone of the request (before the kernel parses it), verifies the signature with a constant-time comparison, rejects timestamps more than 5 minutes off, and remembers the delivery id in the cache so a replay is refused.

```ts
import { createMemoryStore } from '@factoria-js/cache'
import type { Router } from '@factoria-js/http'
import { webhookEvent, webhookReceiver } from '@factoria-js/webhooks'

const seen = createMemoryStore() // use the shared cache in production so every process agrees

export function routes(router: Router) {
  router.post(
    '/webhooks/billing',
    { use: [webhookReceiver({ driver: 'standard', secret: process.env.BILLING_WEBHOOK_SECRET!, cache: seen })] },
    (ctx) => {
      const event = webhookEvent(ctx) // verified and first-seen
      return { received: event.id }
    },
  )
}
```

Anything wrong gets `401 FCT_E108` with the same fixed body. The reason (bad signature, old timestamp, replay) is kept in the error's `meta` for your logs and is never sent back, so a forger learns nothing.

### Drivers

| Driver | Header(s) | Signed value | Replay id |
|---|---|---|---|
| `standard` | `webhook-id`, `webhook-timestamp`, `webhook-signature` (`v1,<base64>`, several allowed) | HMAC-SHA256 of `id.timestamp.body`, secret `whsec_<base64>` | `webhook-id` |
| `github` | `X-Hub-Signature-256` | HMAC-SHA256 of the body | `github:` + SHA-256 of the body |
| `stripe` | `Stripe-Signature` (`t=…,v1=…`) | HMAC-SHA256 of `t.body`; timestamp tolerance applies | event `id` |
| `midtrans` | `signature_key` in the JSON body | SHA-512 of `order_id + status_code + gross_amount + serverKey` | `order_id:transaction_id:transaction_status` |

For `github`, GitHub does not sign `X-GitHub-Delivery`, so a captured delivery resent under a new delivery id would pass a cache keyed on it. The replay key is therefore derived from the signed body. The header value is kept as `event.deliveryId` for your logs and is never used for dedupe.

`secret` can be a list during a rotation. `toleranceSeconds` (default 300) applies to `standard` and `stripe`. An empty secret (an unset variable) never verifies: every delivery is refused with `FCT_E108` until a real secret is set, so read the secret from the environment without a `?? ''` fallback.

### Process off the request

Pass `process` to answer `200 {"received":true}` at once and do the work elsewhere. Call `queue.dispatch(...)` inside it; if `process` throws, the delivery id is forgotten so the sender's retry is accepted.

```ts
import { createMemoryStore } from '@factoria-js/cache'
import { webhookReceiver } from '@factoria-js/webhooks'
import type { WebhookEvent } from '@factoria-js/webhooks'

const pending: WebhookEvent[] = []

export const receiver = webhookReceiver({
  driver: 'github',
  secret: process.env.GITHUB_WEBHOOK_SECRET!,
  cache: createMemoryStore(),
  process: (event) => {
    pending.push(event) // in an app: await queue.dispatch(HandleGithubEvent, event.payload)
  },
})
```

## Send

`sendWebhook()` signs per Standard Webhooks and posts with `@factoria-js/http-client` in `untrusted` mode, so an endpoint that points at a private or metadata address (or redirects there) is refused with `FCT_E106` before anything is sent. Redirects are not followed.

```ts
import { sendWebhook } from '@factoria-js/webhooks'

export async function notify() {
  const result = await sendWebhook(
    { url: 'https://customer.example.com/hooks', secret: 'whsec_c2VjcmV0LWtleQ==' },
    { type: 'order.created', data: { id: 7 } },
  )
  return result.ok // false for a non-2xx answer: retry from a queue job
}
```

The body is `{"type":…,"timestamp":"<ISO>","data":…}`; the headers are `webhook-id`, `webhook-timestamp` and `webhook-signature`.

## Public entry point

`packages/webhooks/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/webhooks`: signature-verified, replay-protected incoming
 * deliveries (Standard Webhooks, GitHub, Stripe, Midtrans) and signed outgoing events.
 */
export type * from './contracts.ts'
export { webhookEvent, webhookReceiver } from './receiver.ts'
export { sendWebhook } from './sender.ts'
export { standardSignature, verifyDelivery } from './verify.ts'
```
