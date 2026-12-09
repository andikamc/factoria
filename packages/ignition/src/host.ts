/**
 * Which Host names may see sensitive pages. A DNS-rebinding page keeps its own Host name (`attacker.test`)
 * while the name resolves to 127.0.0.1, so only loopback names and names the app lists are served.
 */

/** The host name without port, brackets or trailing dot, lowercased; `''` when it is not a valid host. */
function hostName(raw: string): string {
  let host: string
  try {
    // The WHATWG parser lowercases, strips the port and canonicalises IPv4 (`127.1` → `127.0.0.1`).
    host = new URL(`http://${raw}`).hostname
  } catch {
    return ''
  }
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  return host.endsWith('.') ? host.slice(0, -1) : host
}

function isLoopback(name: string): boolean {
  return name === 'localhost' || name.endsWith('.localhost') || name === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name)
}

/**
 * True when the request's Host is loopback or listed in `hosts`. A leading `.` matches the domain and its
 * subdomains (`.dev.test` allows `dev.test` and `app.dev.test`); other entries match exactly.
 */
export function hostAllowed(ctx: { readonly headers: Headers; readonly url: URL }, hosts: readonly string[] = []): boolean {
  const name = hostName(ctx.headers.get('host') ?? ctx.url.host)
  if (name === '') return false
  if (isLoopback(name)) return true
  return hosts.some((entry) => {
    const domain = entry.startsWith('.')
    const listed = hostName(domain ? entry.slice(1) : entry)
    if (listed === '') return false
    return domain ? name === listed || name.endsWith(`.${listed}`) : name === listed
  })
}
