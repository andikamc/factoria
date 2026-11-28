/**
 * Public API of `@factoria-js/http-client`: a `fetch`-style client with retries,
 * timeouts, a concurrency pool, test fakes and SSRF protection for user-supplied URLs.
 */
export type * from './contracts.ts'
export { createHttpClient } from './client.ts'
export { isForbiddenAddress, vetUserUrl } from './ssrf.ts'
export { closeProxyPools, openTunnel, parseProxyUrl, proxyPoolCount, redactProxyUrl, shouldBypassProxy } from './proxy.ts'
export type { ProxyConfig, ProxyProtocol, TunnelTarget } from './proxy.ts'
