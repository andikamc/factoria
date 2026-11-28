import { FactoriaError } from '@factoria-js/core'
import { createHttpClient } from '@factoria-js/http-client'
import type { HttpClient } from '@factoria-js/http-client'
import { verifyDelivery } from '@factoria-js/webhooks'
import type { ChargeRequest, PaymentDriver, PaymentState, PaymentStatus } from './contracts.ts'

export interface MidtransOptions {
  /** `SB-Mid-server-…` in sandbox, `Mid-server-…` in production. */
  readonly serverKey: string
  /** Default: sandbox when the key starts with `SB-`. */
  readonly production?: boolean
  /** For tests and custom transports. */
  readonly client?: HttpClient
}

/**
 * Midtrans `transaction_status` (+ `fraud_status`) → normalised status, per the Midtrans
 * "Transaction Status" table: capture with fraud `accept` and settlement are paid; `challenge`
 * needs a manual review in the dashboard; deny, failure → failed.
 */
export function midtransStatus(transactionStatus: string, fraudStatus?: string): PaymentStatus {
  switch (transactionStatus) {
    case 'capture':
      return fraudStatus === 'challenge' ? 'challenge' : fraudStatus === 'deny' ? 'failed' : 'settled'
    case 'settlement':
      return 'settled'
    case 'pending':
    case 'authorize':
      return 'pending'
    case 'deny':
    case 'failure':
      return 'failed'
    case 'expire':
      return 'expired'
    case 'cancel':
      return 'cancelled'
    case 'refund':
    case 'partial_refund':
      return 'refunded'
    default:
      return 'pending'
  }
}

/** The Midtrans driver: Snap checkout, the Status API, and signed HTTP notifications. */
export function midtrans(options: MidtransOptions): PaymentDriver {
  const production = options.production ?? !options.serverKey.startsWith('SB-')
  const snapBase = production ? 'https://app.midtrans.com' : 'https://app.sandbox.midtrans.com'
  const apiBase = production ? 'https://api.midtrans.com' : 'https://api.sandbox.midtrans.com'
  const auth = `Basic ${Buffer.from(`${options.serverKey}:`).toString('base64')}`
  const client = options.client ?? createHttpClient({ timeoutMs: 15_000, retries: { count: 2, on: [502, 503, 504] } })
  const headers = { authorization: auth, accept: 'application/json' }

  const toState = (body: Record<string, unknown>): PaymentState => ({
    orderId: String(body.order_id),
    status: midtransStatus(String(body.transaction_status ?? ''), body.fraud_status === undefined ? undefined : String(body.fraud_status)),
    amount: Math.round(Number(body.gross_amount ?? 0)),
    transactionId: typeof body.transaction_id === 'string' ? body.transaction_id : undefined,
    raw: `${String(body.transaction_status ?? '')}${body.fraud_status === undefined ? '' : `/${String(body.fraud_status)}`}`,
  })

  return {
    name: 'midtrans',

    async checkout(request: ChargeRequest) {
      if (!Number.isInteger(request.amount) || request.amount <= 0) throw new FactoriaError('FCT_E048', 'A Midtrans amount is a positive whole number of rupiah.', { expose: true })
      if (request.items !== undefined && request.items.reduce((sum, item) => sum + item.price * item.quantity, 0) !== request.amount) {
        throw new FactoriaError('FCT_E048', 'The item total must equal the amount (Midtrans rejects it otherwise).', { expose: true })
      }
      const response = await client.post(`${snapBase}/snap/v1/transactions`, {
        headers,
        json: {
          transaction_details: { order_id: request.orderId, gross_amount: request.amount },
          ...(request.customer === undefined ? {} : { customer_details: { first_name: request.customer.name, email: request.customer.email, phone: request.customer.phone } }),
          ...(request.items === undefined ? {} : { item_details: request.items.map((item) => ({ id: item.id, name: item.name.slice(0, 50), price: item.price, quantity: item.quantity })) }),
          ...(request.returnUrl === undefined ? {} : { callbacks: { finish: request.returnUrl } }),
        },
      })
      const body = (await response.json()) as { token?: string; redirect_url?: string; error_messages?: string[] }
      if (!response.ok || body.token === undefined || body.redirect_url === undefined) {
        throw new FactoriaError('FCT_E107', `Midtrans refused the checkout (${response.status}): ${(body.error_messages ?? []).join('; ') || 'no reason given'}`)
      }
      return { orderId: request.orderId, redirectUrl: body.redirect_url, token: body.token }
    },

    async status(orderId: string) {
      const response = await client.get(`${apiBase}/v2/${encodeURIComponent(orderId)}/status`, { headers })
      const body = (await response.json()) as Record<string, unknown>
      // The Status API answers HTTP 200 with its own status_code in the body.
      if (!response.ok || (body.status_code !== undefined && !['200', '201', '407'].includes(String(body.status_code)))) {
        throw new FactoriaError(String(body.status_code) === '404' ? 'FCT_E073' : 'FCT_E107', `Midtrans status for ${orderId}: ${String(body.status_message ?? response.status)}`)
      }
      return toState(body)
    },

    async notification(rawBody: string, headers: Headers) {
      // signature_key = SHA512(order_id + status_code + gross_amount + server_key), checked over the raw body.
      const event = verifyDelivery({ driver: 'midtrans', secret: options.serverKey, rawBody, headers })
      return toState(event.payload as Record<string, unknown>)
    },
  }
}
