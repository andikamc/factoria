import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { connect, createServer } from 'node:net'
import type { AddressInfo, Server } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { closeProxyPools, createHttpClient, parseProxyUrl, proxyPoolCount, redactProxyUrl, shouldBypassProxy } from '../src/index.ts'

const listen = (server: Server): Promise<number> =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)))

/** The address type and target a SOCKS5 CONNECT asked for, recorded per connection. */
interface SocksCall {
  readonly kind: 'domain' | 'ipv4' | 'ipv6'
  readonly host: string
  readonly port: number
  readonly user?: string
}

/** A minimal SOCKS5 proxy (RFC 1928 + 1929) that resolves `*.test` names to 127.0.0.1. */
function socksProxy(credentials?: { user: string; pass: string }): { server: Server; calls: SocksCall[] } {
  const calls: SocksCall[] = []
  const server = createServer((client) => {
    let buffer = Buffer.alloc(0)
    let stage: 'greet' | 'auth' | 'request' = 'greet'
    let user: string | undefined
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk])
      if (stage === 'greet' && buffer.length >= 2 && buffer.length >= 2 + (buffer[1] ?? 0)) {
        const methods = [...buffer.subarray(2, 2 + (buffer[1] ?? 0))]
        buffer = buffer.subarray(2 + (buffer[1] ?? 0))
        if (credentials !== undefined) {
          if (!methods.includes(0x02)) return void client.end(Buffer.from([0x05, 0xff]))
          client.write(Buffer.from([0x05, 0x02]))
          stage = 'auth'
        } else {
          client.write(Buffer.from([0x05, 0x00]))
          stage = 'request'
        }
      }
      if (stage === 'auth' && buffer.length >= 2) {
        const ulen = buffer[1] ?? 0
        if (buffer.length < 3 + ulen) return
        const plen = buffer[2 + ulen] ?? 0
        if (buffer.length < 3 + ulen + plen) return
        user = buffer.subarray(2, 2 + ulen).toString()
        const pass = buffer.subarray(3 + ulen, 3 + ulen + plen).toString()
        buffer = buffer.subarray(3 + ulen + plen)
        const ok = user === credentials?.user && pass === credentials.pass
        client.write(Buffer.from([0x01, ok ? 0x00 : 0x01]))
        if (!ok) return void client.end()
        stage = 'request'
      }
      if (stage === 'request' && buffer.length >= 5) {
        const atyp = buffer[3]
        let host: string
        let end: number
        let kind: SocksCall['kind']
        if (atyp === 0x01) {
          if (buffer.length < 10) return
          host = [...buffer.subarray(4, 8)].join('.')
          end = 8
          kind = 'ipv4'
        } else if (atyp === 0x03) {
          const length = buffer[4] ?? 0
          if (buffer.length < 7 + length) return
          host = buffer.subarray(5, 5 + length).toString()
          end = 5 + length
          kind = 'domain'
        } else {
          if (buffer.length < 22) return
          const groups: string[] = []
          for (let offset = 4; offset < 20; offset += 2) groups.push(buffer.readUInt16BE(offset).toString(16))
          host = groups.join(':')
          end = 20
          kind = 'ipv6'
        }
        const port = buffer.readUInt16BE(end)
        const rest = buffer.subarray(end + 2)
        client.off('data', onData)
        calls.push({ kind, host, port, ...(user === undefined ? {} : { user }) })
        // TEST-NET-3 is unroutable: answer "host unreachable" at once instead of waiting for the OS timeout.
        if (host.startsWith('203.0.113.')) return void client.end(Buffer.from([0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
        const upstream = connect({ host: host.endsWith('.test') ? '127.0.0.1' : host, port }, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
          if (rest.length > 0) upstream.write(rest)
          client.pipe(upstream).pipe(client)
        })
        upstream.on('error', () => client.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])))
      }
    }
    client.on('data', onData)
    client.on('error', () => {})
  })
  return { server, calls }
}

/** A minimal HTTP CONNECT proxy that records the authority and Proxy-Authorization it saw. */
function connectProxy(): { server: Server; calls: { authority: string; auth: string | undefined }[] } {
  const calls: { authority: string; auth: string | undefined }[] = []
  const server = createServer((client) => {
    let head = ''
    const onData = (chunk: Buffer): void => {
      head += chunk.toString('latin1')
      const end = head.indexOf('\r\n\r\n')
      if (end === -1) return
      client.off('data', onData)
      const [line = '', ...headers] = head.slice(0, end).split('\r\n')
      const authority = line.split(' ')[1] ?? ''
      const auth = headers.find((h) => h.toLowerCase().startsWith('proxy-authorization:'))?.split(': ')[1]
      calls.push({ authority, auth })
      const [host = '', port = '80'] = authority.split(/:(?=\d+$)/)
      const upstream = connect({ host: host.endsWith('.test') ? '127.0.0.1' : host, port: Number(port) }, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        client.pipe(upstream).pipe(client)
      })
      upstream.on('error', () => client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'))
    }
    client.on('data', onData)
    client.on('error', () => {})
  })
  return { server, calls }
}

describe('proxy configuration', () => {
  it('parses schemes, default ports and credentials, and redacts them', () => {
    const proxy = parseProxyUrl('socks5h://user:p%40ss@127.0.0.1')
    assert.deepEqual([proxy.protocol, proxy.host, proxy.port, proxy.username, proxy.password], ['socks5h', '127.0.0.1', 1080, 'user', 'p@ss'])
    assert.equal(proxy.redacted, 'socks5h://***@127.0.0.1')
    assert.equal(parseProxyUrl('http://proxy.example:3128').port, 3128)
    assert.equal(redactProxyUrl('http://a:b@host:1'), 'http://***@host:1')
  })

  it('refuses malformed URLs and unsupported schemes with FCT_E504, without echoing secrets', () => {
    for (const bad of ['not a url', 'ftp://proxy:21', 'socks4://proxy:1080', 'http://proxy:3128/path', 'http://:pw@/']) {
      assert.throws(() => parseProxyUrl(bad), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E504')
    }
    assert.throws(() => parseProxyUrl('ftp://user:hunter2@proxy'), (error: unknown) => !String((error as Error).message).includes('hunter2'))
    assert.throws(() => createHttpClient({ proxyUrl: 'gopher://x' }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E504')
  })

  it('matches noProxy entries: wildcard, suffix, host:port, IP and CIDR', () => {
    assert.equal(shouldBypassProxy('anything', 80, ['*']), true)
    assert.equal(shouldBypassProxy('api.internal', 443, ['.internal']), true)
    assert.equal(shouldBypassProxy('internal', 443, ['*.internal']), true)
    assert.equal(shouldBypassProxy('notinternal', 443, ['.internal']), false)
    assert.equal(shouldBypassProxy('svc', 8080, ['svc:8080']), true)
    assert.equal(shouldBypassProxy('svc', 9090, ['svc:8080']), false)
    assert.equal(shouldBypassProxy('10.1.2.3', 80, ['10.0.0.0/8']), true)
    assert.equal(shouldBypassProxy('11.1.2.3', 80, ['10.0.0.0/8']), false)
    assert.equal(shouldBypassProxy('[::1]', 80, ['::1/128']), true)
    assert.equal(shouldBypassProxy('127.0.0.1', 80, ['127.0.0.1']), true)
    assert.equal(shouldBypassProxy('host', 80, ['bad/cidr']), false)
  })
})

describe('requests through a real proxy', () => {
  let origin: ReturnType<typeof createHttpServer>
  let originPort = 0
  const socks = socksProxy()
  const socksAuth = socksProxy({ user: 'acct-1', pass: 's3cret' })
  const tunnel = connectProxy()
  let socksPort = 0
  let socksAuthPort = 0
  let tunnelPort = 0
  const seenHosts: string[] = []

  before(async () => {
    origin = createHttpServer((req, res) => {
      seenHosts.push(req.headers.host ?? '')
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ path: req.url, via: req.socket.remoteAddress }))
    })
    // Dual-stack, so `localhost` works whether it resolves to 127.0.0.1 or ::1.
    originPort = await new Promise<number>((resolve) => origin.listen({ port: 0, host: '::', ipv6Only: false }, () => resolve((origin.address() as AddressInfo).port)))
    ;[socksPort, socksAuthPort, tunnelPort] = await Promise.all([listen(socks.server), listen(socksAuth.server), listen(tunnel.server)])
  })
  after(() => {
    closeProxyPools()
    origin.close()
    socks.server.close()
    socksAuth.server.close()
    tunnel.server.close()
  })

  it('socks5h sends the hostname to the proxy, so this machine never resolves it', async () => {
    const client = createHttpClient({ proxyUrl: `socks5h://127.0.0.1:${socksPort}` })
    const body = await client.json<{ path: string }>(`http://upstream.test:${originPort}/hello`)
    assert.equal(body.path, '/hello')
    assert.deepEqual(socks.calls.at(-1), { kind: 'domain', host: 'upstream.test', port: originPort })
    assert.equal(seenHosts.at(-1), `upstream.test:${originPort}`)
  })

  it('socks5 resolves locally and sends an IP address', async () => {
    const client = createHttpClient({ proxyUrl: `socks5://127.0.0.1:${socksPort}` })
    await client.json(`http://localhost:${originPort}/local-dns`)
    const call = socks.calls.at(-1)
    assert.notEqual(call?.kind, 'domain')
  })

  it('authenticates to SOCKS5 with username and password (RFC 1929)', async () => {
    const client = createHttpClient({ proxyUrl: `socks5h://acct-1:s3cret@127.0.0.1:${socksAuthPort}` })
    await client.json(`http://upstream.test:${originPort}/auth`)
    assert.equal(socksAuth.calls.at(-1)?.user, 'acct-1')
  })

  it('reports a rejected login as FCT_E502 without leaking the password', async () => {
    const client = createHttpClient({ proxyUrl: `socks5h://acct-1:wrong-pass@127.0.0.1:${socksAuthPort}` })
    await assert.rejects(client.get(`http://upstream.test:${originPort}/x`), (error: unknown) => {
      const chain = [error, (error as { cause?: unknown }).cause].map((e) => String((e as Error | undefined)?.message ?? ''))
      assert.ok(chain.every((message) => !message.includes('wrong-pass')), chain.join(' | '))
      return chain.some((message) => message.includes('authentication rejected'))
    })
  })

  it('tunnels through HTTP CONNECT with Basic proxy auth', async () => {
    const client = createHttpClient({ proxyUrl: `http://bob:pw@127.0.0.1:${tunnelPort}` })
    await client.json(`http://upstream.test:${originPort}/connect`)
    const call = tunnel.calls.at(-1)
    assert.equal(call?.authority, `upstream.test:${originPort}`)
    assert.equal(call?.auth, `Basic ${Buffer.from('bob:pw').toString('base64')}`)
  })

  it('per-request proxyUrl overrides the client, null goes direct, and noProxy bypasses', async () => {
    const client = createHttpClient({ proxyUrl: `socks5h://127.0.0.1:${socksPort}`, noProxy: ['bypass.test'] })
    const callsBefore = socks.calls.length
    const tunnelBefore = tunnel.calls.length
    await client.json(`http://upstream.test:${originPort}/override`, { proxyUrl: `http://127.0.0.1:${tunnelPort}` })
    assert.equal(tunnel.calls.length, tunnelBefore + 1)
    await client.json(`http://127.0.0.1:${originPort}/direct`, { proxyUrl: null })
    await client.json(`http://127.0.0.1:${originPort}/no-proxy`, { noProxy: ['127.0.0.0/8'] })
    assert.equal(socks.calls.length, callsBefore, 'none of these went through the client proxy')
  })

  it('keeps one pool per proxy and reuses its connections', async () => {
    closeProxyPools()
    const a = createHttpClient({ proxyUrl: `socks5h://127.0.0.1:${socksPort}` })
    const b = createHttpClient({ proxyUrl: `http://127.0.0.1:${tunnelPort}` })
    const callsBefore = socks.calls.length
    for (let n = 0; n < 3; n++) await a.json(`http://upstream.test:${originPort}/pool/${n}`)
    await b.json(`http://upstream.test:${originPort}/pool/b`)
    assert.equal(proxyPoolCount(), 2)
    assert.equal(socks.calls.length - callsBefore, 1, 'three sequential requests reused one tunnel')
  })

  it('untrusted mode tunnels to the vetted address, even with socks5h', async () => {
    const vetted: string[] = []
    const client = createHttpClient({
      untrusted: true,
      proxyUrl: `socks5h://127.0.0.1:${socksPort}`,
      resolver: async (hostname) => {
        vetted.push(hostname)
        return [{ address: '203.0.113.9', family: 4 }]
      },
    })
    // The fake proxy refuses 203.0.113.9; what matters is what it was asked to connect to.
    await assert.rejects(client.get('http://public.test:81/x'), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E502')
    assert.deepEqual(vetted, ['public.test'])
    assert.deepEqual(socks.calls.at(-1), { kind: 'ipv4', host: '203.0.113.9', port: 81 })
  })

  it('untrusted mode still refuses a private address before touching the proxy', async () => {
    const callsBefore = socks.calls.length
    const client = createHttpClient({ untrusted: true, proxyUrl: `socks5h://127.0.0.1:${socksPort}`, resolver: async () => [{ address: '10.0.0.5', family: 4 }] })
    await assert.rejects(client.get('http://internal.test/x'), (error: unknown) => isFactoriaError(error))
    assert.equal(socks.calls.length, callsBefore)
  })
})
