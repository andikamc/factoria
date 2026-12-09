import type { ImageType } from './contracts.ts'

/**
 * Reads the pixel dimensions a raster image declares in its header, without decoding it. Every read is bounds-checked:
 * a header that is cut short, or a marker chain that runs out, yields `undefined` (malformed) and never throws.
 * SVG is text with no pixel grid, so it returns `undefined` here and the caller skips the check for it.
 */
export function readDimensions(head: Buffer, type: ImageType): { width: number; height: number } | undefined {
  switch (type) {
    case 'png':
      return pngDimensions(head)
    case 'gif':
      return gifDimensions(head)
    case 'webp':
      return webpDimensions(head)
    case 'jpeg':
      return jpegDimensions(head)
    case 'svg':
      return undefined
  }
}

/** PNG: the IHDR chunk is always first, width and height are big-endian at bytes 16-23. */
function pngDimensions(head: Buffer): { width: number; height: number } | undefined {
  if (head.length < 24 || head.toString('ascii', 12, 16) !== 'IHDR') return undefined
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) }
}

/** GIF: the logical screen width and height are little-endian at bytes 6-9. */
function gifDimensions(head: Buffer): { width: number; height: number } | undefined {
  if (head.length < 10) return undefined
  return { width: head.readUInt16LE(6), height: head.readUInt16LE(8) }
}

/**
 * WebP: the RIFF container holds one of three bitstreams at offset 12.
 * VP8  (lossy): 14-bit width and height, little-endian, at 26-29.
 * VP8L (lossless): 14-bit width-1 and height-1 packed into 32 bits at 21-24.
 * VP8X (extended): 24-bit canvas width-1 and height-1, little-endian, at 24-29.
 */
function webpDimensions(head: Buffer): { width: number; height: number } | undefined {
  if (head.length < 30) return undefined
  const chunk = head.toString('ascii', 12, 16)
  if (chunk === 'VP8 ') {
    if (head[23] !== 0x9d || head[24] !== 0x01 || head[25] !== 0x2a) return undefined
    return { width: head.readUInt16LE(26) & 0x3fff, height: head.readUInt16LE(28) & 0x3fff }
  }
  if (chunk === 'VP8L') {
    if (head[20] !== 0x2f) return undefined
    const packed = head.readUInt32LE(21)
    return { width: (packed & 0x3fff) + 1, height: ((packed >>> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8X') {
    return { width: head.readUIntLE(24, 3) + 1, height: head.readUIntLE(27, 3) + 1 }
  }
  return undefined
}

/** Start-of-frame markers that carry the dimensions: SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC). */
const isFrameMarker = (marker: number): boolean => marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc

/**
 * JPEG: walks the marker segments from the start of the file until the first frame header, which holds the height and
 * width as big-endian 16-bit values after the precision byte. Fill bytes (0xFF) before a marker are skipped. The walk
 * stops at SOS or EOI, before any frame, and a segment that runs past the end is malformed.
 */
function jpegDimensions(head: Buffer): { width: number; height: number } | undefined {
  if (head.length < 2 || head[0] !== 0xff || head[1] !== 0xd8) return undefined
  let at = 2
  while (at < head.length) {
    if (head[at] !== 0xff) return undefined
    while (at < head.length && head[at] === 0xff) at += 1
    if (at >= head.length) return undefined
    const marker = head[at] ?? 0
    at += 1
    if (marker === 0xd9 || marker === 0xda) return undefined // EOI or SOS: no frame header came first
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue // standalone markers carry no length
    if (at + 2 > head.length) return undefined
    const length = head.readUInt16BE(at)
    if (length < 2) return undefined
    if (isFrameMarker(marker)) {
      if (at + 7 > head.length) return undefined
      return { height: head.readUInt16BE(at + 3), width: head.readUInt16BE(at + 5) }
    }
    at += length
  }
  return undefined
}
