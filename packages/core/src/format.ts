const IEC_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const
const SI_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

/** Options for {@link formatBytes}. */
export interface FormatBytesOptions {
  /** Unit standard: `'iec'` (1024-based `KiB`…`TiB`, default) or `'si'` (1000-based `KB`…`TB`). */
  readonly standard?: 'iec' | 'si'
}

/** One decimal below 10, none from 10 up; a value that rounds up to 10 is shown without a decimal. */
function formatScaled(value: number): string {
  const tenths = Number(value.toFixed(1))
  return tenths < 10 ? tenths.toFixed(1) : String(Math.round(value))
}

/**
 * Formats a byte count with IEC (`B` to `TiB`, 1024 steps, default) or SI (`B` to `TB`, 1000 steps) units.
 * Whole bytes are shown as-is; larger values get one decimal below 10 and none from 10 up, so `1536` is
 * `1.5 KiB` and `10485760` is `10 MiB`. Negative finite values are formatted with a leading `-`.
 * Throws a `RangeError` for NaN or non-finite input.
 */
export function formatBytes(bytes: number, options: FormatBytesOptions = {}): string {
  if (!Number.isFinite(bytes)) throw new RangeError(`bytes must be a finite number, got ${bytes}`)
  const negative = bytes < 0
  const standard = options.standard ?? 'iec'
  const step = standard === 'si' ? 1000 : 1024
  const units = standard === 'si' ? SI_UNITS : IEC_UNITS
  let value = Math.abs(bytes)
  let unit = 0
  // A value that would display as `step` of the current unit moves up one unit, so `1048575` is `1.0 MiB`, not `1024 KiB`.
  while (unit < units.length - 1 && value >= (unit === 0 ? step : step - 0.5)) {
    value /= step
    unit++
  }
  if (unit === 0) {
    const rounded = Math.round(value)
    return `${negative && rounded > 0 ? '-' : ''}${rounded} B`
  }
  return `${negative ? '-' : ''}${formatScaled(value)} ${units[unit]}`
}

/**
 * Formats a duration in milliseconds: `<n> ms` below one second, seconds with one decimal below 10 s
 * (`1500` is `1.5 s`), `<m> min <s> s` below one hour, and `<h> h <m> min` from then on. Throws a
 * `RangeError` for a negative, NaN or non-finite duration.
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) throw new RangeError(`ms must be a non-negative finite number, got ${ms}`)
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${formatScaled(ms / 1000)} s`
  const total = Math.round(ms / 1000)
  if (total < 3600) return `${Math.floor(total / 60)} min ${total % 60} s`
  return `${Math.floor(total / 3600)} h ${Math.floor((total % 3600) / 60)} min`
}
