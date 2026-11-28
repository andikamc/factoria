/** Public types of `@factoria-js/payment`. Locked once written: change with an ADR. */

/** Normalised payment state across gateways. */
export type PaymentStatus = 'pending' | 'settled' | 'failed' | 'expired' | 'cancelled' | 'refunded' | 'challenge'

export interface PaymentItem {
  readonly id: string
  readonly name: string
  /** Unit price in the smallest unit the gateway uses (IDR has no minor unit). */
  readonly price: number
  readonly quantity: number
}

export interface ChargeRequest {
  /** Your order id; unique per payment attempt. */
  readonly orderId: string
  /** Integer amount in IDR (must equal the sum of the items when items are given). */
  readonly amount: number
  readonly currency?: 'IDR'
  readonly customer?: { readonly name?: string; readonly email?: string; readonly phone?: string }
  readonly items?: readonly PaymentItem[]
  /** Where the customer returns after paying. */
  readonly returnUrl?: string
}

export interface Checkout {
  readonly orderId: string
  /** The page the customer pays on. */
  readonly redirectUrl: string
  /** Gateway token (Snap token, Xendit invoice id). */
  readonly token: string
}

export interface PaymentState {
  readonly orderId: string
  readonly status: PaymentStatus
  readonly amount: number
  /** Gateway transaction id. */
  readonly transactionId: string | undefined
  /** The gateway's own status text, for logs. */
  readonly raw: string
}

/** One gateway. */
export interface PaymentDriver {
  readonly name: string
  /** Starts a payment and returns where to send the customer. */
  checkout(request: ChargeRequest): Promise<Checkout>
  /** Asks the gateway for the current state (never trust a notification body alone). */
  status(orderId: string): Promise<PaymentState>
  /**
   * Verifies a notification (signature over the raw body) and returns the state it reports.
   * Throws FCT_E108 when the signature is wrong.
   */
  notification(rawBody: string, headers: Headers): Promise<PaymentState>
}
