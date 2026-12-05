import { readFile, realpath } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import { FactoriaError } from '@factoria-js/core'

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.pdf': 'application/pdf',
}

const CONTROL = /[\r\n\0]/
const PROTECTED_HEADERS = new Set(['content-type', 'content-length'])

/** Options of {@link staticFile}. */
export interface StaticFileOptions {
  /** `Cache-Control` header value. Default `no-cache`. */
  readonly cacheControl?: string
  /** `Content-Type` header value. Default: derived from the file extension (`application/octet-stream` if unknown). */
  readonly contentType?: string
  /** Extra response headers. CR, LF or NUL in names or values throws `FCT_E045`; `content-type` and `content-length` cannot be overridden. */
  readonly headers?: Readonly<Record<string, string>>
  /** Status code for a missing file or directory (`FCT_E105`). Default `404`. */
  readonly missingStatus?: 404 | 500
}

/**
 * Serves the file `name` inside the directory `root`, for example a static asset of a route. `name` is
 * resolved against `root` and refused (404, `FCT_E105`) when it is absolute, contains a NUL, or leaves
 * `root` through `..`. A symbolic link is resolved too: a link whose real location is outside `root` is
 * refused with the same 404, so a link planted in an upload directory cannot serve `/etc/passwd`. A missing
 * file or a directory throws `FCT_E105` with `missingStatus` (default 404).
 *
 * The file is read whole into memory, like `@factoria-js/vite`'s `serveAsset`. `content-type` comes from the
 * extension (unknown → `application/octet-stream`) unless `contentType` is given. `cacheControl` defaults to
 * `no-cache`. Any `cacheControl`, `contentType` or `headers` entry with CR, LF or NUL throws `FCT_E045`
 * instead of being sent, and `headers` cannot override `content-type` or `content-length`.
 *
 * Errors are thrown, not returned: the kernel turns `FCT_E105` into the Problem Details response like any route error.
 */
export async function staticFile(root: string, name: string, options: StaticFileOptions = {}): Promise<Response> {
  if (options.cacheControl !== undefined && CONTROL.test(options.cacheControl)) {
    throw new FactoriaError('FCT_E045', 'staticFile: cacheControl cannot contain CR, LF or NUL.')
  }
  if (options.contentType !== undefined && CONTROL.test(options.contentType)) {
    throw new FactoriaError('FCT_E045', 'staticFile: contentType cannot contain CR, LF or NUL.')
  }
  if (options.missingStatus !== undefined && options.missingStatus !== 404 && options.missingStatus !== 500) {
    throw new FactoriaError('FCT_E045', `staticFile: missingStatus must be 404 or 500, got ${String(options.missingStatus)}.`)
  }
  if (options.headers !== undefined) {
    for (const [headerName, headerValue] of Object.entries(options.headers)) {
      if (CONTROL.test(headerName) || CONTROL.test(headerValue)) {
        throw new FactoriaError('FCT_E045', 'staticFile: headers cannot contain CR, LF or NUL.')
      }
    }
  }
  const base = resolve(root)
  const path = resolve(base, name)
  const safe = name !== '' && !name.includes('\0') && path.startsWith(base + sep)
  if (!safe) throw new FactoriaError('FCT_E105', 'File not found.')
  let body: Buffer
  try {
    // A symlink is resolved before the read, and its real location has to stay inside the real root. The lexical
    // check above alone would let a link planted in `root` read any file the process can open.
    const realBase = await realpath(base)
    const realPath = await realpath(path)
    const inside = realPath === realBase || realPath.startsWith(realBase + sep)
    if (!inside) throw new FactoriaError('FCT_E105', 'File not found.', { status: options.missingStatus ?? 404 })
    body = await readFile(realPath)
  } catch (error) {
    if (error instanceof FactoriaError) throw error
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR' || code === 'ELOOP') {
      throw new FactoriaError('FCT_E105', 'File not found.', { status: options.missingStatus ?? 404, cause: error })
    }
    throw error
  }
  const headers = new Headers({
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
  })
  if (options.headers !== undefined) {
    for (const [headerName, headerValue] of Object.entries(options.headers)) {
      if (!PROTECTED_HEADERS.has(headerName.toLowerCase())) headers.set(headerName, headerValue)
    }
  }
  if (options.cacheControl !== undefined) headers.set('cache-control', options.cacheControl)
  headers.set('content-type', options.contentType ?? TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream')
  headers.set('content-length', String(body.byteLength))
  return new Response(new Uint8Array(body), { headers })
}
