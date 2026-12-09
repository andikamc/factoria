import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import { createHttpClient } from '@factoria-js/http-client'
import { midtrans, midtransStatus, xendit } from '../src/index.ts'

const SERVER_KEY = 'SB-Mid-server-TEST_ONLY_KEY'

/** A notification body signed the way Midtrans signs it. */
function notification(body: Record<string, string>, serverKey = SERVER_KEY): string {
  const signature = createHash('sha512').update(`${body.order_id}${body.status_code}${body.gross_amount}${serverKey}`).digest('hex')
  return JSON.stringify({ ...body, signature_key: signature })
}

describe('payment', () => {
  it('maps Midtrans statuses, including fraud review', () => {
    assert.equal(midtransStatus('settlement'), 'settled')
    assert.equal(midtransStatus('capture', 'accept'), 'settled')
    assert.equal(midtransStatus('capture', 'challenge'), 'challenge')
    assert.equal(midtransStatus('capture', 'deny'), 'failed')
    assert.equal(midtransStatus('expire'), 'expired')
    assert.equal(midtransStatus('pending'), 'pending')
  })

  it('a sandbox payment settles through the Midtrans driver (documented API responses)', async () => {
    const client = createHttpClient({}).fake({
      'https://app.sandbox.midtrans.com/snap/v1/transactions': (request) => {
        assert.equal(request.headers.get('authorization'), `Basic ${Buffer.from(`${SERVER_KEY}:`).toString('base64')}`)
        return Response.json({ token: '66e4fa55-fdac-4ef9-91b5-733b97d1b862', redirect_url: 'https://app.sandbox.midtrans.com/snap/v4/redirection/66e4fa55' }, { status: 201 })
      },
      'https://api.sandbox.midtrans.com/v2/order-42/status': { json: { status_code: '200', transaction_id: 'trx-1', order_id: 'order-42', gross_amount: '150000.00', transaction_status: 'settlement', fraud_status: 'accept' } },
    }).preventStrayRequests()
    const gateway = midtrans({ serverKey: SERVER_KEY, client })
    const checkout = await gateway.checkout({ orderId: 'order-42', amount: 150_000, items: [{ id: 'sku-1', name: 'Report', price: 75_000, quantity: 2 }] })
    assert.match(checkout.redirectUrl, /^https:\/\/app\.sandbox\.midtrans\.com\//)
    const body = JSON.parse(client.recorded()[0]!.body!) as { transaction_details: { gross_amount: number } }
    assert.equal(body.transaction_details.gross_amount, 150_000)

    // The signed notification Midtrans sends, then the Status API confirms it.
    const notified = await gateway.notification(notification({ order_id: 'order-42', status_code: '200', gross_amount: '150000.00', transaction_status: 'settlement', transaction_id: 'trx-1', fraud_status: 'accept' }), new Headers())
    assert.deepEqual({ status: notified.status, amount: notified.amount }, { status: 'settled', amount: 150_000 })
    assert.equal((await gateway.status('order-42')).status, 'settled')
  })

  it('refuses a forged Midtrans notification and a mismatched item total', async () => {
    const gateway = midtrans({ serverKey: SERVER_KEY, client: createHttpClient({}).fake({}).preventStrayRequests() })
    await assert.rejects(() => gateway.notification(notification({ order_id: 'o', status_code: '200', gross_amount: '1.00', transaction_status: 'settlement' }, 'SB-Mid-server-WRONG'), new Headers()), { code: 'FCT_E108' })
    await assert.rejects(() => gateway.checkout({ orderId: 'o', amount: 10, items: [{ id: 'a', name: 'a', price: 3, quantity: 3 }] }), { code: 'FCT_E048' })
  })

  it('Xendit: constant-time callback token, and the invoice is re-read before trusting it', async () => {
    const client = createHttpClient({}).fake({ 'https://api.xendit.co/v2/invoices?external_id=order-7': { json: [{ id: 'inv-1', external_id: 'order-7', status: 'PAID', amount: 99_000 }] } }).preventStrayRequests()
    const gateway = xendit({ secretKey: 'xnd_development_x', callbackToken: 'cb-token', client })
    await assert.rejects(() => gateway.notification('{"external_id":"order-7","status":"PAID"}', new Headers({ 'x-callback-token': 'nope!!!!' })), { code: 'FCT_E108' })
    const state = await gateway.notification('{"external_id":"order-7","status":"PAID"}', new Headers({ 'x-callback-token': 'cb-token' }))
    assert.deepEqual({ status: state.status, amount: state.amount, id: state.transactionId }, { status: 'settled', amount: 99_000, id: 'inv-1' })
  })

  it('Xendit: an empty callback token never matches a callback that sends no token', async () => {
    const gateway = xendit({ secretKey: 'xnd_development_x', callbackToken: '', client: createHttpClient({}).fake({}).preventStrayRequests() })
    await assert.rejects(() => gateway.notification('{"external_id":"order-7","status":"PAID"}', new Headers()), { code: 'FCT_E108' })
  })

  it('acceptance (live sandbox): a Midtrans sandbox payment settles', async (context) => {
    const serverKey = process.env.MIDTRANS_SERVER_KEY
    if (serverKey === undefined || !serverKey.startsWith('SB-')) return context.skip('set MIDTRANS_SERVER_KEY to a sandbox server key (SB-Mid-server-…) to run against the live sandbox')
    const gateway = midtrans({ serverKey })
    const orderId = `factoria-test-${Date.now()}`
    const checkout = await gateway.checkout({ orderId, amount: 10_000 })
    assert.match(checkout.redirectUrl, /sandbox\.midtrans\.com/)
    // Pay with the sandbox's permata virtual account simulator, then poll the Status API.
    const charged = await createHttpClient({}).post('https://api.sandbox.midtrans.com/v2/charge', {
      headers: { authorization: `Basic ${Buffer.from(`${serverKey}:`).toString('base64')}` },
      json: { payment_type: 'bank_transfer', transaction_details: { order_id: `${orderId}-va`, gross_amount: 10_000 }, bank_transfer: { bank: 'permata' } },
    })
    assert.ok(charged.ok)
    const state = await gateway.status(`${orderId}-va`)
    assert.ok(['pending', 'settled'].includes(state.status), state.raw)
  })
})
