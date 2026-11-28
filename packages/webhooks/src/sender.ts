import { randomUUID } from 'node:crypto'
import { createHttpClient } from '@factoria-js/http-client'
import type { OutgoingEvent, SendResult, SendWebhookOptions, WebhookEndpoint } from './contracts.ts'
import { standardSignature } from './verify.ts'

/**
 * Signs an event per Standard Webhooks and posts it with `@factoria-js/http-client` in `untrusted` mode:
 * an endpoint URL that points at a loopback, private or metadata address (or redirects there) is
 * refused with FCT_E106 before anything is sent.
 *
 * The body is `{"type":…,"timestamp":"<ISO>","data":…}`; the headers are `webhook-id`,
 * `webhook-timestamp` (epoch seconds) and `webhook-signature` (`v1,<base64 HMAC-SHA256 of id.timestamp.body>`).
 * A non-2xx answer is returned as `ok: false`; queue retries by calling this inside a job.
 */
export async function sendWebhook(endpoint: WebhookEndpoint, event: OutgoingEvent, options: SendWebhookOptions = {}): Promise<SendResult> {
  const client = options.client ?? createHttpClient({ untrusted: true, retries: { count: 0 } })
  const now = options.now?.() ?? new Date()
  const id = event.id ?? `msg_${randomUUID().replaceAll('-', '')}`
  const timestamp = Math.floor(now.getTime() / 1000)
  const body = JSON.stringify({ type: event.type, timestamp: now.toISOString(), data: event.data })
  const response = await client.post(endpoint.url, {
    untrusted: true,
    body,
    headers: {
      'content-type': 'application/json',
      'webhook-id': id,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': standardSignature(endpoint.secret, id, timestamp, body),
    },
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    maxRedirects: 0,
  })
  await response.body?.cancel()
  return { id, status: response.status, ok: response.ok }
}
