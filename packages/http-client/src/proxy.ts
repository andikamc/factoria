import { Agent as HttpAgent } from 'node:http'
import { Agent as HttpsAgent } from 'node:https'
import { lookup } from 'node:dns/promises'
import { BlockList, connect as netConnect, isIP } from 'node:net'
import type { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { connect as tlsConnect } from 'node:tls'
import type { TLSSocket } from 'node:tls'
import { FactoriaError } from '@factoria-js/core'

/** A supported proxy scheme; `socks5h` sends the hostname to the proxy, which resolves it. */
export type ProxyProtocol = 'http' | 'https' | 'socks5' | 'socks5h'

/** A parsed `proxyUrl`. */
export interface ProxyConfig {
  readonly protocol: ProxyProtocol
  readonly host: string
  readonly port: number
  readonly username?: string
  readonly password?: string
  /** The URL with credentials replaced by `***`, safe for logs and errors. */
  readonly redacted: string
}

const DEFAULT_PORTS: Readonly<Record<ProxyProtocol, number>> = { http: 80, https: 443, socks5: 1080, socks5h: 1080 }

const invalid = (message: string): FactoriaError => new FactoriaError('FCT_E504', message, { expose: true })

/** Removes `user:pass@` from a proxy URL for display. */
export function redactProxyUrl(url: string): string {
  return url.replace(/^([a-z0-9+.-]+:\/\/)[^@/]*@/i, '$1***@')
}

/** Strips proxy credentials from anything that might echo them. */
function scrub(text: string, proxy: ProxyConfig): string {
  let out = text
  for (const secret of [proxy.password, proxy.username]) if (secret !== undefined && secret !== '') out = out.split(secret).join('***')
  return out
}

function proxyFailed(proxy: ProxyConfig, message: string): FactoriaError {
  return new FactoriaError('FCT_E502', `Proxy ${proxy.redacted}: ${scrub(message, proxy)}`)
}

/** Parses and validates a `proxyUrl`; throws FCT_E504 for a malformed URL or an unsupported scheme. */
export function parseProxyUrl(input: string): ProxyConfig {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw invalid(`Invalid proxyUrl ${JSON.stringify(redactProxyUrl(String(input)))}.`)
  }
  const protocol = url.protocol.slice(0, -1) as ProxyProtocol
  if (!Object.hasOwn(DEFAULT_PORTS, protocol)) throw invalid(`Unsupported proxy scheme "${url.protocol}"; use http, https, socks5 or socks5h.`)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (host === '') throw invalid('proxyUrl has no host.')
  if ((url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== '') throw invalid('proxyUrl must not contain a path, query or fragment.')
  const port = url.port === '' ? DEFAULT_PORTS[protocol] : Number(url.port)
  const username = url.username === '' ? undefined : decodeURIComponent(url.username)
  const password = url.password === '' ? undefined : decodeURIComponent(url.password)
  if (protocol.startsWith('socks') && (Buffer.byteLength(username ?? '') > 255 || Buffer.byteLength(password ?? '') > 255)) {
    throw invalid('SOCKS5 usernames and passwords are limited to 255 bytes (RFC 1929).')
  }
  return {
    protocol,
    host,
    port,
    ...(username === undefined ? {} : { username }),
    ...(password === undefined ? {} : { password }),
    redacted: `${protocol}://${username === undefined ? '' : '***@'}${url.host}`,
  }
}

/**
 * True when `host:port` must bypass the proxy. Entries: `*`, an exact host, `.suffix` or `*.suffix`
 * (the domain and its subdomains), `host:port`, an IP literal, or a CIDR range such as `10.0.0.0/8`.
 */
export function shouldBypassProxy(host: string, port: number, noProxy: readonly string[]): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '')
  const family = isIP(bare)
  for (const raw of noProxy) {
    const entry = raw.trim().toLowerCase()
    if (entry === '') continue
    if (entry === '*') return true
    const slash = entry.indexOf('/')
    if (slash !== -1) {
      const network = entry.slice(0, slash).replace(/^\[|\]$/g, '')
      const prefix = Number(entry.slice(slash + 1))
      const networkFamily = isIP(network)
      if (family === 0 || networkFamily !== family || !Number.isInteger(prefix)) continue
      const list = new BlockList()
      try {
        list.addSubnet(network, prefix, family === 4 ? 'ipv4' : 'ipv6')
      } catch {
        continue // an invalid CIDR entry never matches
      }
      if (list.check(bare, family === 4 ? 'ipv4' : 'ipv6')) return true
      continue
    }
    let name = entry
    const portMatch = /^(.+):(\d+)$/.exec(entry)
    if (portMatch !== null && isIP(entry.replace(/^\[|\]$/g, '')) === 0) {
      if (Number(portMatch[2]) !== port) continue
      name = portMatch[1] ?? entry
    }
    name = name.replace(/^\[|\]$/g, '')
    const suffix = name.startsWith('*.') ? name.slice(2) : name.startsWith('.') ? name.slice(1) : undefined
    if (suffix !== undefined ? bare === suffix || bare.endsWith(`.${suffix}`) : bare === name) return true
  }
  return false
}

/** Reads exactly `n` bytes during a handshake, keeping any surplus in `state.buffer`. */
function readExactly(socket: Duplex, n: number, state: { buffer: Buffer }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const take = (): boolean => {
      if (state.buffer.length < n) return false
      const out = state.buffer.subarray(0, n)
      state.buffer = state.buffer.subarray(n)
      resolve(out)
      return true
    }
    if (take()) return
    const cleanup = (): void => {
      socket.off('data', onData)
      socket.off('end', onEnd)
      socket.off('close', onEnd)
      socket.off('error', onError)
    }
    const onData = (chunk: Buffer): void => {
      state.buffer = Buffer.concat([state.buffer, chunk])
      if (take()) cleanup()
    }
    const onEnd = (): void => {
      cleanup()
      reject(new Error('the proxy closed the connection during the handshake'))
    }
    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }
    socket.on('data', onData)
    socket.once('end', onEnd)
    socket.once('close', onEnd)
    socket.once('error', onError)
  })
}

const SOCKS_REPLIES: Readonly<Record<number, string>> = {
  1: 'general SOCKS server failure',
  2: 'connection not allowed by ruleset',
  3: 'network unreachable',
  4: 'host unreachable',
  5: 'connection refused',
  6: 'TTL expired',
  7: 'command not supported',
  8: 'address type not supported',
}

/** Where a tunnel goes. */
export interface TunnelTarget {
  /** A hostname (sent to the proxy as-is for `socks5h` and CONNECT) or an IP literal. */
  readonly host: string
  readonly port: number
}

function hexGroups(part: string): number[] {
  return part === '' ? [] : part.split(':').map((group) => Number.parseInt(group, 16))
}

function ipBytes(address: string): Buffer {
  if (isIP(address) === 4) return Buffer.from(address.split('.').map(Number))
  const [head = '', tail = ''] = address.split('::')
  const left = hexGroups(head)
  const right = address.includes('::') ? hexGroups(tail) : []
  const groups = [...left, ...Array.from({ length: 8 - left.length - right.length }, () => 0), ...right]
  const out = Buffer.alloc(16)
  groups.forEach((group, index) => out.writeUInt16BE(group, index * 2))
  return out
}

/** SOCKS5 CONNECT (RFC 1928) with optional username/password auth (RFC 1929). */
async function socksHandshake(socket: Duplex, proxy: ProxyConfig, target: TunnelTarget): Promise<void> {
  const state = { buffer: Buffer.alloc(0) }
  const auth = proxy.username !== undefined
  socket.write(Buffer.from(auth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]))
  const [version, method] = await readExactly(socket, 2, state)
  if (version !== 0x05) throw new Error('not a SOCKS5 proxy')
  if (method === 0x02) {
    if (!auth) throw new Error('the proxy requires authentication')
    const user = Buffer.from(proxy.username ?? '', 'utf8')
    const pass = Buffer.from(proxy.password ?? '', 'utf8')
    socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]))
    const [, status] = await readExactly(socket, 2, state)
    if (status !== 0x00) throw new Error('authentication rejected')
  } else if (method !== 0x00) {
    throw new Error('no acceptable authentication method')
  }

  let address: Buffer
  const literal = isIP(target.host) !== 0 ? target.host : undefined
  if (proxy.protocol === 'socks5h' && literal === undefined) {
    // Remote DNS: the proxy resolves the name; this machine never does.
    const name = Buffer.from(target.host, 'utf8')
    if (name.length > 255) throw new Error('the target hostname is too long for SOCKS5')
    address = Buffer.concat([Buffer.from([0x03, name.length]), name])
  } else if (literal !== undefined) {
    address = Buffer.concat([Buffer.from([isIP(literal) === 4 ? 0x01 : 0x04]), ipBytes(literal)])
  } else {
    // socks5 (local DNS) with a hostname: resolve here, as curl does for socks5://.
    const resolved = await lookup(target.host)
    address = Buffer.concat([Buffer.from([resolved.family === 4 ? 0x01 : 0x04]), ipBytes(resolved.address)])
  }
  const port = Buffer.alloc(2)
  port.writeUInt16BE(target.port)
  socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address, port]))

  const [replyVersion, reply, , addressType] = await readExactly(socket, 4, state)
  if (replyVersion !== 0x05) throw new Error('invalid SOCKS5 reply')
  if (reply !== 0x00) throw new Error(`SOCKS5 CONNECT failed: ${SOCKS_REPLIES[reply ?? 1] ?? `code ${String(reply)}`}`)
  const skip = addressType === 0x01 ? 4 : addressType === 0x04 ? 16 : addressType === 0x03 ? ((await readExactly(socket, 1, state))[0] ?? 0) : -1
  if (skip < 0) throw new Error('invalid SOCKS5 bound address type')
  await readExactly(socket, skip + 2, state)
  if (state.buffer.length > 0) socket.unshift(state.buffer)
}

/** HTTP CONNECT tunnel (RFC 9110 §9.3.6) with optional Basic proxy auth. */
async function connectHandshake(socket: Duplex, proxy: ProxyConfig, target: TunnelTarget): Promise<void> {
  const authority = `${isIP(target.host) === 6 ? `[${target.host}]` : target.host}:${target.port}`
  const auth = proxy.username === undefined ? '' : `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password ?? ''}`).toString('base64')}\r\n`
  socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth}\r\n`)
  const { head, rest } = await new Promise<{ head: string; rest: Buffer }>((resolve, reject) => {
    let data = Buffer.alloc(0)
    const cleanup = (): void => {
      socket.off('data', onData)
      socket.off('end', onEnd)
      socket.off('close', onEnd)
      socket.off('error', onError)
    }
    const onData = (chunk: Buffer): void => {
      data = Buffer.concat([data, chunk])
      const end = data.indexOf('\r\n\r\n')
      if (end !== -1) {
        cleanup()
        resolve({ head: data.subarray(0, end).toString('latin1'), rest: data.subarray(end + 4) })
      } else if (data.length > 16_384) {
        cleanup()
        reject(new Error('the CONNECT response headers are too large'))
      }
    }
    const onEnd = (): void => {
      cleanup()
      reject(new Error('the proxy closed the connection during CONNECT'))
    }
    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }
    socket.on('data', onData)
    socket.once('end', onEnd)
    socket.once('close', onEnd)
    socket.once('error', onError)
  })
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1] ?? 0)
  if (status !== 200) throw new Error(`CONNECT was rejected with ${status === 0 ? 'an invalid response' : `HTTP ${status}`}`)
  if (rest.length > 0) socket.unshift(rest)
}

function openProxySocket(proxy: ProxyConfig, timeoutMs: number): Promise<Socket | TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket =
      proxy.protocol === 'https'
        ? tlsConnect({ host: proxy.host, port: proxy.port, ...(isIP(proxy.host) === 0 ? { servername: proxy.host } : {}) })
        : netConnect({ host: proxy.host, port: proxy.port })
    const timer = setTimeout(() => socket.destroy(new Error(`connecting to the proxy timed out after ${timeoutMs} ms`)), timeoutMs)
    socket.once(proxy.protocol === 'https' ? 'secureConnect' : 'connect', () => {
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

/** Opens a raw tunnel through `proxy` to `target`; the returned socket speaks the target's protocol. */
export async function openTunnel(proxy: ProxyConfig, target: TunnelTarget, timeoutMs = 30_000): Promise<Duplex> {
  let socket: Socket | TLSSocket | undefined
  try {
    socket = await openProxySocket(proxy, timeoutMs)
    const current = socket
    const timer = setTimeout(() => current.destroy(new Error(`the proxy handshake timed out after ${timeoutMs} ms`)), timeoutMs)
    try {
      if (proxy.protocol === 'socks5' || proxy.protocol === 'socks5h') await socksHandshake(current, proxy, target)
      else await connectHandshake(current, proxy, target)
    } finally {
      clearTimeout(timer)
    }
    return current
  } catch (cause) {
    socket?.destroy()
    throw proxyFailed(proxy, cause instanceof Error ? cause.message : 'the tunnel failed')
  }
}

type CreateConnectionCallback = (error: Error | null, socket?: Duplex) => void

/** Request option carrying the SSRF-vetted address; Node's agent passes unknown request options through to `createConnection`. */
export const VETTED_ADDRESS_OPTION = 'factoriaVettedAddress'

interface ConnectionOptions {
  readonly host?: string | null
  readonly hostname?: string | null
  readonly port?: number | string | null
  readonly servername?: string
  readonly [VETTED_ADDRESS_OPTION]?: string
}

function createProxyAgent(proxy: ProxyConfig, secure: boolean, timeoutMs: number): HttpAgent {
  const agent = secure ? new HttpsAgent({ keepAlive: true, maxSockets: 32 }) : new HttpAgent({ keepAlive: true, maxSockets: 32 })
  const patched = agent as unknown as { createConnection(options: ConnectionOptions, callback: CreateConnectionCallback): undefined }
  patched.createConnection = (options, callback) => {
    const host = String(options.hostname ?? options.host ?? '').replace(/^\[|\]$/g, '')
    const port = Number(options.port ?? (secure ? 443 : 80))
    // A vetted (untrusted-mode) address wins even for socks5h: letting the proxy resolve the name again
    // would reopen the DNS-rebinding window the SSRF check closed.
    const address = options[VETTED_ADDRESS_OPTION]
    openTunnel(proxy, { host: address ?? host, port }, timeoutMs).then(
      (tunnel) => {
        if (!secure) {
          callback(null, tunnel)
          return
        }
        const tls = tlsConnect({ socket: tunnel, ...(isIP(host) === 0 ? { servername: options.servername ?? host } : {}) })
        tls.once('secureConnect', () => callback(null, tls))
        tls.once('error', (error) => callback(proxyFailed(proxy, `TLS to ${host} failed: ${error.message}`)))
      },
      (error: unknown) => callback(error instanceof Error ? error : new Error(String(error))),
    )
    return undefined
  }
  return agent
}

const agents = new Map<string, HttpAgent>()

/**
 * The keep-alive agent for `(proxy, scheme)`. Each proxy (for example one per upstream account) keeps
 * its own pool, so connections and exit IPs are never shared between proxies.
 */
export function proxyAgentFor(proxy: ProxyConfig, secure: boolean, timeoutMs = 30_000): HttpAgent {
  const key = `${proxy.protocol}://${proxy.username ?? ''}:${proxy.password ?? ''}@${proxy.host}:${proxy.port}|${secure ? 'https' : 'http'}`
  let agent = agents.get(key)
  if (agent === undefined) {
    agent = createProxyAgent(proxy, secure, timeoutMs)
    agents.set(key, agent)
  }
  return agent
}

/** How many proxy pools are open. */
export function proxyPoolCount(): number {
  return agents.size
}

/** Closes every proxy pool. */
export function closeProxyPools(): void {
  for (const agent of agents.values()) agent.destroy()
  agents.clear()
}
