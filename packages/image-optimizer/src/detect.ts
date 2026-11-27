import type { ImageType } from './contracts.ts'

const JPEG_MAGIC = [0xff, 0xd8, 0xff]
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47]
const GIF_MAGIC = [0x47, 0x49, 0x46, 0x38]
const RIFF_MAGIC = [0x52, 0x49, 0x46, 0x46]
const WEBP_MAGIC = [0x57, 0x45, 0x42, 0x50]

function startsWithBytes(head: Buffer, bytes: readonly number[], at = 0): boolean {
  return bytes.every((byte, index) => head[at + index] === byte)
}

/**
 * Identifies an image from its first bytes (the first 1 KiB is enough for SVG), never from its name.
 * Returns `undefined` for anything that is not one of the supported types.
 */
export function sniffImageType(head: Buffer): ImageType | undefined {
  if (startsWithBytes(head, JPEG_MAGIC)) return 'jpeg'
  if (startsWithBytes(head, PNG_MAGIC)) return 'png'
  if (startsWithBytes(head, GIF_MAGIC)) return 'gif'
  if (startsWithBytes(head, RIFF_MAGIC) && startsWithBytes(head, WEBP_MAGIC, 8)) return 'webp'
  // SVG is text: an optional BOM and whitespace, then `<svg` or an XML declaration, with `<svg` inside the window.
  const text = head.toString('utf8').replace(/^\uFEFF/, '').trimStart()
  if (/^<(svg|\?xml)/i.test(text) && /<svg\b/i.test(head.toString('utf8'))) return 'svg'
  return undefined
}
