import { readFile } from '@factoria-js/support/fs/promises'
import { extname, resolve, sep } from 'node:path'
import { FactoriaError } from '@factoria-js/core'

/** Built files carry a content hash in their name, so browsers may keep them forever. */
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable'

const TYPES: Readonly<Record<string, string>> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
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
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
}

/**
 * Serves one file of `<publicDir>/<buildDir>/assets/` for a request path `file`. Paths that leave the folder
 * (`..`, backslashes, NUL, absolute paths) are answered like a missing file.
 */
export async function serveAsset(assetsDir: string, file: string): Promise<Response> {
  const root = resolve(assetsDir)
  const path = resolve(root, file)
  const safe = file !== '' && !file.includes('\0') && !file.includes('\\') && path.startsWith(root + sep)
  if (!safe) throw new FactoriaError('FCT_E105', 'Asset not found.')
  let body: Buffer
  try {
    body = await readFile(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR') throw new FactoriaError('FCT_E105', 'Asset not found.', { cause: error })
    throw error
  }
  return new Response(new Uint8Array(body), {
    headers: {
      'content-type': TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
      'cache-control': IMMUTABLE_CACHE_CONTROL,
      'x-content-type-options': 'nosniff',
    },
  })
}
