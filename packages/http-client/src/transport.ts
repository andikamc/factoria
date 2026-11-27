import { request as httpRequest } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { LookupFunction } from 'node:net'
import { Readable } from 'node:stream'
import type { HttpTransport, ResolvedAddress } from './contracts.ts'
import { VETTED_ADDRESS_OPTION, parseProxyUrl, proxyAgentFor } from './proxy.ts'

function pinnedLookup(pinned: ResolvedAddress): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all === true) callback(null, [{ address: pinned.address, family: pinned.family }])
    else callback(null, pinned.address, pinned.family)
  }
}

const NULL_BODY_STATUS = new Set([101, 204, 205, 304])

function toHeaders(message: IncomingMessage): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(message.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) for (const item of value) headers.append(name, item)
    else headers.set(name, value)
  }
  return headers
}

/**
 * Default transport over `node:http` / `node:https`. Redirects are never followed here.
 * With `pinned` the socket connects to that exact address while the URL host still drives
 * the `Host` header, TLS SNI and certificate verification, so DNS cannot change between the
 * vetting and the connection (no DNS rebinding window).
 *
 * With `proxyUrl` the exchange runs through a pooled tunnel to that proxy; a pinned address is what
 * the tunnel connects to, so a proxy cannot reopen the rebinding window either.
 */
export const nodeTransport: HttpTransport = async (request, pinned, transportOptions) => {
  const url = new URL(request.url)
  const proxy = transportOptions?.proxyUrl === undefined ? undefined : parseProxyUrl(transportOptions.proxyUrl)
  const body = request.body === null ? undefined : Buffer.from(await request.arrayBuffer())
  return new Promise<Response>((resolve, reject) => {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    const headers: Record<string, string> = {}
    request.headers.forEach((value, name) => {
      headers[name] = value
    })
    if (body !== undefined && headers['content-length'] === undefined) headers['content-length'] = String(body.byteLength)
    const hostname = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname
    const outgoing = send(
      {
        protocol: url.protocol,
        hostname,
        port: url.port === '' ? undefined : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: request.method,
        headers,
        signal: request.signal,
        ...(proxy === undefined
          ? pinned === undefined ? {} : { lookup: pinnedLookup(pinned) }
          : { agent: proxyAgentFor(proxy, url.protocol === 'https:'), ...(pinned === undefined ? {} : { [VETTED_ADDRESS_OPTION]: pinned.address }) }),
      },
      (message) => {
        const status = message.statusCode ?? 502
        const responseBody = request.method === 'HEAD' || NULL_BODY_STATUS.has(status) ? null : (Readable.toWeb(message) as ReadableStream<Uint8Array>)
        if (responseBody === null) message.resume()
        resolve(new Response(responseBody, { status, statusText: message.statusMessage ?? '', headers: toHeaders(message) }))
      },
    )
    outgoing.on('error', reject)
    outgoing.end(body)
  })
}
