import { timingSafeEqual } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import { createHttpClient } from '@factoria-js/http-client'
import type { HttpClient } from '@factoria-js/http-client'
import type { ChargeRequest, PaymentDriver, PaymentState, PaymentStatus } from './contracts.ts'

export interface XenditOptions {
  /** Secret API key (`xnd_development_…` / `xnd_production_…`). */
  readonly secretKey: string
  /** The callback verification token from the Xendit dashboard (`x-callback-token`). */
  readonly callbackToken: string
  readonly client?: HttpClient
}

/** Xendit invoice status → normalised status. */
export function xenditStatus(status: string): PaymentStatus {
  switch (status.toUpperCase()) {
    case 'PAID':
    case 'SETTLED':
      return 'settled'
    case 'EXPIRED':
      return 'expired'
    case 'PENDING':
      return 'pending'
    default:
      return 'failed'
  }
}

/**
 * The Xendit driver on the Invoice API. Xendit does not sign callbacks: it sends a static
 * `x-callback-token`, compared here in constant time, and `status()` re-reads the invoice so a
 * leaked token alone cannot mark an order paid.
 */
export function xendit(options: XenditOptions): PaymentDriver {
  const client = options.client ?? createHttpClient({ timeoutMs: 15_000, retries: { count: 2, on: [502, 503, 504] } })
  const headers = { authorization: `Basic ${Buffer.from(`${options.secretKey}:`).toString('base64')}`, accept: 'application/json' }
  const base = 'https://api.xendit.co'

  const toState = (invoice: Record<string, unknown>): PaymentState => ({
    orderId: String(invoice.external_id),
    status: xenditStatus(String(invoice.status ?? '')),
    amount: Math.round(Number(invoice.amount ?? invoice.paid_amount ?? 0)),
    transactionId: typeof invoice.id === 'string' ? invoice.id : undefined,
    raw: String(invoice.status ?? ''),
  })

  return {
    name: 'xendit',
    async checkout(request: ChargeRequest) {
      if (!Number.isInteger(request.amount) || request.amount <= 0) throw new FactoriaError('FCT_E048', 'A Xendit amount is a positive whole number of rupiah.', { expose: true })
      const response = await client.post(`${base}/v2/invoices`, {
        headers,
        json: {
          external_id: request.orderId,
          amount: request.amount,
          currency: request.currency ?? 'IDR',
          ...(request.customer?.email === undefined ? {} : { payer_email: request.customer.email }),
          ...(request.returnUrl === undefined ? {} : { success_redirect_url: request.returnUrl }),
          ...(request.items === undefined ? {} : { items: request.items.map((item) => ({ name: item.name, price: item.price, quantity: item.quantity })) }),
        },
      })
      const body = (await response.json()) as { id?: string; invoice_url?: string; message?: string }
      if (!response.ok || body.id === undefined || body.invoice_url === undefined) throw new FactoriaError('FCT_E107', `Xendit refused the invoice (${response.status}): ${body.message ?? 'no reason given'}`)
      return { orderId: request.orderId, redirectUrl: body.invoice_url, token: body.id }
    },
    async status(orderId: string) {
      const response = await client.get(`${base}/v2/invoices`, { headers, query: { external_id: orderId } })
      const list = (await response.json()) as Record<string, unknown>[]
      if (!response.ok || !Array.isArray(list) || list.length === 0) throw new FactoriaError('FCT_E073', `Xendit has no invoice for ${orderId}.`)
      return toState(list[0]!)
    },
    async notification(rawBody: string, headers: Headers) {
      const given = Buffer.from(headers.get('x-callback-token') ?? '')
      const expected = Buffer.from(options.callbackToken)
      // An empty configured token is an unset variable: it must never match a callback that sends none.
      if (expected.length === 0 || given.length !== expected.length || !timingSafeEqual(given, expected)) throw new FactoriaError('FCT_E108', 'Invalid webhook.', { expose: true })
      const body = JSON.parse(rawBody) as Record<string, unknown>
      // Trust the gateway, not the callback body: re-read the invoice.
      return this.status(String(body.external_id))
    },
  }
}
