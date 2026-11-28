import { FactoriaError } from '@factoria-js/core'

function unsafe(path: string, reason: string): never {
  throw new FactoriaError('FCT_E104', `Unsafe file path: ${reason}.`, { meta: { reason }, expose: false })
}

/**
 * Normalises a disk path to `a/b/c`: `\` is a separator, `.` and empty segments vanish.
 * Refuses NUL bytes, control characters, absolute paths (`/x`, `C:\x`, `//host`), `..` segments
 * and the empty path with FCT_E104. Pure; does no I/O.
 */
export function normalizePath(path: string): string {
  if (typeof path !== 'string') unsafe(String(path), 'the path is not a string')
  if (path.includes('\0')) unsafe(path, 'the path contains a NUL byte')
  // eslint-disable-next-line no-control-regex
  if (/[\u0001-\u001f\u007f]/.test(path)) unsafe(path, 'the path contains a control character')
  const slashed = path.replaceAll('\\', '/')
  if (slashed.startsWith('/') || /^[a-zA-Z]:/.test(slashed)) unsafe(path, 'absolute paths are not allowed')
  const segments: string[] = []
  for (const segment of slashed.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') unsafe(path, 'the path leaves the disk root')
    segments.push(segment)
  }
  if (segments.length === 0) unsafe(path, 'the path is empty')
  return segments.join('/')
}

/**
 * The key a public URL points to, for `keyFromUrl`. `url` must be `base`, a slash, and the key encoded segment by
 * segment with `encodeSegment` (exactly what `url()` builds); a query or fragment is ignored. Any other form
 * (another origin, a non-canonical escape such as `%2F`, a key that fails `normalizePath`) gives `undefined`.
 * Pure; does no I/O.
 */
export function keyUnder(url: string, base: string, encodeSegment: (segment: string) => string): string | undefined {
  if (URL.parse(url) === null) return undefined
  const bare = url.replace(/[?#].*$/s, '')
  if (!bare.startsWith(`${base}/`)) return undefined
  const encoded = bare.slice(base.length + 1)
  let key: string
  try {
    key = encoded
      .split('/')
      .map((segment) => decodeURIComponent(segment))
      .join('/')
  } catch {
    return undefined
  }
  if (
    key
      .split('/')
      .map((segment) => encodeSegment(segment))
      .join('/') !== encoded
  )
    return undefined
  try {
    return normalizePath(key) === key ? key : undefined
  } catch {
    return undefined
  }
}

const SLUG_MAX_LENGTH = 120

/** Sanitises one ASCII-only slug piece: NFKD, strip diacritics, keep `[A-Za-z0-9._-]`, collapse runs, trim dots/dashes. */
function slugPiece(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/_{2,}/g, '_')
    .replace(/^[.-]+|[.-]+$/g, '')
}

/**
 * Turns a client-supplied file name into an ASCII-safe single key segment (max 120 characters):
 * NFKD-normalises and strips diacritics, keeps `[A-Za-z0-9._-]`, collapses runs, trims leading/trailing
 * dots and dashes, preserves the extension when present, and falls back to `fallback` (default `'file'`)
 * so the result is never empty, `.`, or `..`. Pure; does no I/O.
 */
export function slugFilename(name: string, fallback = 'file'): string {
  const safeFallback = (() => {
    const cleaned = slugPiece(fallback.replaceAll('\\', '/').split('/').pop() ?? '')
    return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'file' : cleaned.slice(0, SLUG_MAX_LENGTH)
  })()

  const base = (name.replaceAll('\\', '/').split('/').pop() ?? '').trim()
  const dot = base.lastIndexOf('.')
  const rawStem = dot > 0 ? base.slice(0, dot) : base
  const rawExt = dot > 0 ? base.slice(dot + 1) : ''

  const ext = slugPiece(rawExt).replace(/\./g, '')
  let stem = slugPiece(rawStem)

  if (ext.length > 0 && ext.length + 1 < SLUG_MAX_LENGTH) {
    const maxStem = SLUG_MAX_LENGTH - ext.length - 1
    if (stem.length > maxStem) stem = stem.slice(0, maxStem).replace(/[.-]+$/g, '')
    if (stem === '' || stem === '.' || stem === '..') {
      stem = safeFallback.slice(0, maxStem).replace(/[.-]+$/g, '') || 'f'
    }
    const result = `${stem}.${ext}`
    return result === '.' || result === '..' ? safeFallback : result
  }

  if (ext.length > 0) {
    const combined = slugPiece(`${stem || safeFallback}.${ext}`).slice(0, SLUG_MAX_LENGTH).replace(/[.-]+$/g, '')
    return combined === '' || combined === '.' || combined === '..' ? safeFallback : combined
  }

  if (stem.length > SLUG_MAX_LENGTH) stem = stem.slice(0, SLUG_MAX_LENGTH).replace(/[.-]+$/g, '')
  return stem === '' || stem === '.' || stem === '..' ? safeFallback : stem
}
