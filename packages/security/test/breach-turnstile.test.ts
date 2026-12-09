import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { assertNotBreached, isPasswordBreached, turnstile, verifyTurnstile } from '../src/index.ts'

const sha1 = (value: string) => createHash('sha1').update(value).digest('hex').toUpperCase()

/** A fake range API: answers with the suffixes of `password` at `count`, plus unrelated padding lines. */
function rangeFetch(password: string, count: number, calls: string[] = []): typeof fetch {
  const digest = sha1(password)
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push(url)
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('Add-Padding'), 'true')
    assert.equal(url.startsWith('https://api.pwnedpasswords.com/range/'), true)
    const prefix = url.slice('https://api.pwnedpasswords.com/range/'.length)
    if (!digest.startsWith(prefix)) return new Response('0000000000000000000000000000000000A:1\r\n', { status: 200 })
    return new Response(`0000000000000000000000000000000000A:1\r\n${digest.slice(5)}:${count}\r\nFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF:9\r\n`, { status: 200 })
  }) as typeof fetch
}

const failingFetch = (async () => {
  throw new TypeError('network down')
}) as typeof fetch

describe('isPasswordBreached', () => {
  it('sends only the first five hex characters of the SHA-1 with Add-Padding', async () => {
    const calls: string[] = []
    await isPasswordBreached('hunter2', { fetch: rangeFetch('hunter2', 3, calls) })
    assert.deepEqual(calls, [`https://api.pwnedpasswords.com/range/${sha1('hunter2').slice(0, 5)}`])
  })

  it('never puts the password or the full hash in the request', async () => {
    const calls: string[] = []
    await isPasswordBreached('hunter2', { fetch: rangeFetch('hunter2', 3, calls) })
    const sent = calls.join(' ')
    assert.equal(sent.includes('hunter2'), false)
    assert.equal(sent.includes(sha1('hunter2').slice(5)), false)
  })

  it('reports a match at or above minCount, and no match below it', async () => {
    assert.equal(await isPasswordBreached('hunter2', { fetch: rangeFetch('hunter2', 3) }), true)
    assert.equal(await isPasswordBreached('hunter2', { fetch: rangeFetch('hunter2', 3), minCount: 3 }), true)
    assert.equal(await isPasswordBreached('hunter2', { fetch: rangeFetch('hunter2', 3), minCount: 4 }), false)
  })

  it('reports no match for a password whose suffix is not in the range', async () => {
    assert.equal(await isPasswordBreached('a-strong-unique-passphrase', { fetch: rangeFetch('hunter2', 3) }), false)
  })

  it('fails open by default: a network error lets the password through and logs a warning without secrets', async () => {
    const warnings: unknown[][] = []
    const logger = { warn: (...args: unknown[]) => warnings.push(args) } as never
    assert.equal(await isPasswordBreached('hunter2', { fetch: failingFetch, logger }), false)
    assert.equal(warnings.length, 1)
    assert.equal(JSON.stringify(warnings).includes('hunter2'), false)
    assert.equal(JSON.stringify(warnings).includes(sha1('hunter2').slice(0, 5)), false)
  })

  it('fails closed when asked: an error counts as breached', async () => {
    assert.equal(await isPasswordBreached('hunter2', { fetch: failingFetch, failClosed: true }), true)
  })

  it('treats a non-OK answer as a failure', async () => {
    const bad = (async () => new Response('busy', { status: 503 })) as typeof fetch
    assert.equal(await isPasswordBreached('hunter2', { fetch: bad }), false)
    assert.equal(await isPasswordBreached('hunter2', { fetch: bad, failClosed: true }), true)
  })

  it('times out through the abort signal', async () => {
    const slow = ((_: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'TimeoutError')))
    })) as typeof fetch
    assert.equal(await isPasswordBreached('hunter2', { fetch: slow, timeoutMs: 10, failClosed: true }), true)
  })

  it('rejects an empty password and a bad minCount', async () => {
    await assert.rejects(isPasswordBreached(''), { code: 'FCT_E042' })
    await assert.rejects(isPasswordBreached('x', { minCount: 0 }), { code: 'FCT_E024' })
  })
})

describe('assertNotBreached', () => {
  it('throws FCT_E154 (422) for a breached password', async () => {
    await assert.rejects(assertNotBreached('hunter2', { fetch: rangeFetch('hunter2', 5) }), (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E154' && error.status === 422)
  })

  it('resolves for a password that is not breached', async () => {
    await assertNotBreached('a-strong-unique-passphrase', { fetch: rangeFetch('hunter2', 5) })
  })
})

const siteverify = (body: Record<string, unknown>, calls: { url: string; form: URLSearchParams }[] = []): typeof fetch =>
  (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), form: init?.body as URLSearchParams })
    return Response.json(body)
  }) as typeof fetch

describe('verifyTurnstile', () => {
  it('posts the secret, token, remoteip and an idempotency key to siteverify', async () => {
    const calls: { url: string; form: URLSearchParams }[] = []
    const ok = await verifyTurnstile('tok-1', { secretKey: 's3cret', remoteip: '203.0.113.5', fetch: siteverify({ success: true }, calls) })
    assert.equal(ok, true)
    const [call] = calls
    assert.ok(call !== undefined)
    assert.equal(call.url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify')
    assert.equal(call.form.get('secret'), 's3cret')
    assert.equal(call.form.get('response'), 'tok-1')
    assert.equal(call.form.get('remoteip'), '203.0.113.5')
    assert.match(call.form.get('idempotency_key') ?? '', /^[0-9a-f-]{36}$/)
  })

  it('fails when Cloudflare reports success false', async () => {
    assert.equal(await verifyTurnstile('tok', { secretKey: 's', fetch: siteverify({ success: false, 'error-codes': ['invalid-input-response'] }) }), false)
  })

  it('checks the action and hostname when given, and rejects a mismatch', async () => {
    const body = { success: true, action: 'login', hostname: 'app.example' }
    assert.equal(await verifyTurnstile('t', { secretKey: 's', action: 'login', hostname: 'app.example', fetch: siteverify(body) }), true)
    assert.equal(await verifyTurnstile('t', { secretKey: 's', action: 'signup', fetch: siteverify(body) }), false)
    assert.equal(await verifyTurnstile('t', { secretKey: 's', hostname: 'other.example', fetch: siteverify(body) }), false)
  })

  it('treats a missing or empty token as a failure without calling Cloudflare', async () => {
    let called = false
    const spy = (async () => {
      called = true
      return Response.json({ success: true })
    }) as typeof fetch
    assert.equal(await verifyTurnstile(undefined, { secretKey: 's', fetch: spy }), false)
    assert.equal(await verifyTurnstile('', { secretKey: 's', fetch: spy }), false)
    assert.equal(called, false)
  })

  it('fails closed on a network error and never logs the secret or token', async () => {
    const warnings: unknown[][] = []
    const logger = { warn: (...args: unknown[]) => warnings.push(args) } as never
    assert.equal(await verifyTurnstile('tok-secret-value', { secretKey: 'TOP-SECRET-KEY', fetch: failingFetch, logger }), false)
    const logged = JSON.stringify(warnings)
    assert.equal(logged.includes('TOP-SECRET-KEY'), false)
    assert.equal(logged.includes('tok-secret-value'), false)
  })

  it('rejects an empty secret key', async () => {
    await assert.rejects(verifyTurnstile('t', { secretKey: '' }), { code: 'FCT_E024' })
  })
})

const ctxWith = (body: unknown, headers: Record<string, string> = {}) =>
  ({ body, headers: new Headers(headers), clientIp: '198.51.100.7', requestId: 'r1' }) as never

describe('turnstile middleware', () => {
  it('lets the request through when the token verifies, reading the body field', async () => {
    const mw = turnstile({ secretKey: 's', fetch: siteverify({ success: true }) })
    const response = await mw(ctxWith({ 'cf-turnstile-response': 'tok' }), async () => new Response('next', { status: 200 }))
    assert.equal(await response.text(), 'next')
  })

  it('reads the token from the header when the body has none', async () => {
    const calls: { url: string; form: URLSearchParams }[] = []
    const mw = turnstile({ secretKey: 's', fetch: siteverify({ success: true }, calls) })
    await mw(ctxWith({}, { 'cf-turnstile-response': 'from-header' }), async () => new Response('ok'))
    const [call] = calls
    assert.equal(call?.form.get('response'), 'from-header')
  })

  it('answers 422 FCT_E155 for a missing token and does not run the handler', async () => {
    let ran = false
    const mw = turnstile({ secretKey: 's', fetch: siteverify({ success: true }) })
    const response = await mw(ctxWith({}), async () => {
      ran = true
      return new Response('ok')
    })
    assert.equal(response.status, 422)
    assert.equal((await response.json() as { code: string }).code, 'FCT_E155')
    assert.equal(ran, false)
  })

  it('answers 422 for a failed action or hostname check', async () => {
    const mw = turnstile({ secretKey: 's', action: 'login', fetch: siteverify({ success: true, action: 'other' }) })
    const response = await mw(ctxWith({ 'cf-turnstile-response': 't' }), async () => new Response('ok'))
    assert.equal(response.status, 422)
  })

  it('refuses to build without a secret key', () => {
    assert.throws(() => turnstile({ secretKey: '' }), { code: 'FCT_E024' })
  })
})
