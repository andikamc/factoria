/**
 * A tiny in-process OpenID Connect provider for tests (node:http, port 0).
 *
 * `/authorize` immediately redirects back with a code and the caller's state for a fixed test user.
 * `/token` checks the PKCE verifier against the challenge stored with the code and returns an
 * RS256-signed ID token. `/jwks` serves the public key. `misbehave` switches on one fault at a time.
 */
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'


function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

export type Fault = 'tamper-signature' | 'wrong-nonce' | 'wrong-audience' | 'expired' | 'wrong-issuer' | 'alg-none' | 'wrong-key'

export interface TestProvider {
  readonly issuer: string
  readonly clientId: string
  readonly redirectUri: string
  /** Fault applied to the next ID tokens, or `undefined` for a correct provider. */
  fault: Fault | undefined
  /** Number of `/token` calls the provider refused (PKCE mismatch, unknown code). */
  refusals: number
  /** Number of JWKS fetches, to prove caching. */
  jwksFetches: number
  discoveryFetches: number
  close(): Promise<void>
}

export const TEST_USER = { sub: 'user-42', email: 'ana@example.test', name: 'Ana Test' }

const b64 = (value: string | Buffer): string => Buffer.from(value).toString('base64url')

const readForm = (req: IncomingMessage): Promise<URLSearchParams> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))))
    req.on('error', reject)
  })

interface Issued {
  readonly challenge: string
  readonly nonce: string
}

export async function startProvider(): Promise<TestProvider> {
  const signing = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const kid = 'test-key-1'
  const codes = new Map<string, Issued>()
  const clientId = 'fct-test-client'
  const redirectUri = 'http://127.0.0.1/callback'
  let issuer = ''

  const state: TestProvider = {
    get issuer() {
      return issuer
    },
    clientId,
    redirectUri,
    fault: undefined,
    refusals: 0,
    jwksFetches: 0,
    discoveryFetches: 0,
    close: () => Promise.resolve(),
  }

  function idToken(nonce: string): string {
    const fault = state.fault
    const seconds = Math.floor(Date.now() / 1000)
    const header = { alg: fault === 'alg-none' ? 'none' : 'RS256', typ: 'JWT', kid }
    const payload = {
      iss: fault === 'wrong-issuer' ? 'https://evil.example' : issuer,
      sub: TEST_USER.sub,
      aud: fault === 'wrong-audience' ? 'someone-else' : clientId,
      iat: seconds,
      exp: fault === 'expired' ? seconds - 3600 : seconds + 300,
      nonce: fault === 'wrong-nonce' ? 'not-the-nonce' : nonce,
      email: TEST_USER.email,
      name: TEST_USER.name,
    }
    const signingInput = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(payload))}`
    if (fault === 'alg-none') return `${signingInput}.`
    const signer = createSign('RSA-SHA256').update(signingInput)
    let signature = signer.sign(fault === 'wrong-key' ? other.privateKey : signing.privateKey)
    if (fault === 'tamper-signature') {
      signature = Buffer.from(signature)
      signature[0] = (signature[0] ?? 0) ^ 0xff
    }
    return `${signingInput}.${b64(signature)}`
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', issuer)
      if (url.pathname === '/.well-known/openid-configuration') {
        state.discoveryFetches++
        return send(res, 200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          id_token_signing_alg_values_supported: ['RS256'],
        })
      }
      if (url.pathname === '/jwks') {
        state.jwksFetches++
        return send(res, 200, { keys: [{ ...signing.publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' }] })
      }
      if (url.pathname === '/authorize') {
        const redirect = url.searchParams.get('redirect_uri')
        const challenge = url.searchParams.get('code_challenge')
        const nonce = url.searchParams.get('nonce')
        if (redirect === null || challenge === null || nonce === null || url.searchParams.get('code_challenge_method') !== 'S256' || url.searchParams.get('client_id') !== clientId) {
          return send(res, 400, { error: 'invalid_request' })
        }
        const code = randomBytes(16).toString('hex')
        codes.set(code, { challenge, nonce })
        const back = new URL(redirect)
        back.searchParams.set('code', code)
        back.searchParams.set('state', url.searchParams.get('state') ?? '')
        res.writeHead(302, { location: back.toString() })
        return res.end()
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        const form = await readForm(req)
        const issued = codes.get(form.get('code') ?? '')
        codes.delete(form.get('code') ?? '') // single use
        const verifier = form.get('code_verifier') ?? ''
        if (issued === undefined || createHash('sha256').update(verifier).digest('base64url') !== issued.challenge) {
          state.refusals++
          return send(res, 400, { error: 'invalid_grant' })
        }
        return send(res, 200, { access_token: 'at', token_type: 'Bearer', id_token: idToken(issued.nonce) })
      }
      send(res, 404, { error: 'not_found' })
    })().catch(() => {
      if (!res.headersSent) send(res, 500, { error: 'server_error' })
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    })
  return state
}
