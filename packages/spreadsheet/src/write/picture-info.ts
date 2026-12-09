import { open } from '@factoria-js/support/fs/promises'
import type { PictureBox } from './picture-types.ts'

export type PictureFormat = 'jpeg' | 'png' | 'gif'

export interface PictureInfo {
  readonly format: PictureFormat
  readonly width: number
  readonly height: number
}

/** Pixels between the cell edge and the picture. */
export const PICTURE_PADDING = 4
export const EMU_PER_PIXEL = 9525
export const DEFAULT_PICTURE_BOX: PictureBox = { width: 60, height: 60 }

/** Enough bytes for the PNG signature and IHDR, the longest header read here. */
const HEADER_BYTES = 26
/** Bound on JPEG segments walked before giving up, so a crafted file cannot loop. */
const MAX_JPEG_SEGMENTS = 1000

/**
 * Reads a picture's format and pixel size from its file header. Pixels are never decoded and the file is never
 * read whole. Returns `undefined` for bytes that are not a recognised, well-formed picture; an I/O error (such as
 * a missing file) still throws.
 */
export async function readPictureInfo(path: string): Promise<PictureInfo | undefined> {
  const handle = await open(path, 'r')
  try {
    const head = await readHead(handle)
    if (head.length < 10) return undefined
    if (isPng(head)) return pngInfo(head)
    if (isGif(head)) return gifInfo(head)
    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return await jpegInfo(handle)
    return undefined
  } finally {
    await handle.close()
  }
}

/** The size a picture is drawn at to fit `box`, keeping its proportions. Never enlarges. */
export function fitPicture(size: { readonly width: number; readonly height: number }, box: PictureBox): { width: number; height: number } {
  const scale = Math.min(1, box.width / size.width, box.height / size.height)
  return { width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) }
}

/** The row height in points that fits `box` with padding above and below (a pixel is 0.75 points). */
export function pictureRowHeight(box: PictureBox): number {
  return (box.height + 2 * PICTURE_PADDING) * 0.75
}

type FileHandle = Awaited<ReturnType<typeof open>>

/** The first bytes of the file, up to HEADER_BYTES; shorter when the file is shorter. */
async function readHead(handle: FileHandle): Promise<Buffer> {
  const buffer = Buffer.alloc(HEADER_BYTES)
  const { bytesRead } = await handle.read(buffer, 0, HEADER_BYTES, 0)
  return buffer.subarray(0, bytesRead)
}

/** Reads exactly `length` bytes at `position`; `undefined` when the file holds fewer (a short read). */
async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer | undefined> {
  const buffer = Buffer.alloc(length)
  const { bytesRead } = await handle.read(buffer, 0, length, position)
  return bytesRead < length ? undefined : buffer
}

const isPng = (head: Buffer): boolean =>
  head.length >= HEADER_BYTES && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && head.subarray(12, 16).toString('latin1') === 'IHDR'

const isGif = (head: Buffer): boolean => {
  const signature = head.subarray(0, 6).toString('latin1')
  return signature === 'GIF87a' || signature === 'GIF89a'
}

function pngInfo(head: Buffer): PictureInfo | undefined {
  return sized('png', head.readUInt32BE(16), head.readUInt32BE(20))
}

function gifInfo(head: Buffer): PictureInfo | undefined {
  return sized('gif', head.readUInt16LE(6), head.readUInt16LE(8))
}

/** Walks the JPEG segments from the second byte until the start-of-frame segment, which holds the size. */
async function jpegInfo(handle: FileHandle): Promise<PictureInfo | undefined> {
  let position = 2
  for (let iteration = 0; iteration < MAX_JPEG_SEGMENTS; iteration++) {
    const segment = await readAt(handle, position, 4)
    if (segment === undefined || segment[0] !== 0xff) return undefined
    const marker = segment[1] as number
    if (marker === 0xff) {
      position += 1
      continue
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      position += 2
      continue
    }
    // End of image, or start of scan before any frame.
    if (marker === 0xd9 || marker === 0xda) return undefined
    const length = segment.readUInt16BE(2)
    if (length < 2) return undefined
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const frame = await readAt(handle, position + 4, 5)
      if (frame === undefined) return undefined
      return sized('jpeg', frame.readUInt16BE(3), frame.readUInt16BE(1))
    }
    position += 2 + length
  }
  return undefined
}

/** Normalised image extension returned by `imageExtensionFromUrl`. */
export type ImageExtension = 'jpg' | 'png' | 'gif' | 'webp'

const IMAGE_EXTENSIONS: Readonly<Record<string, ImageExtension>> = {
  jpg: 'jpg',
  jpeg: 'jpg',
  png: 'png',
  gif: 'gif',
  webp: 'webp',
}

/**
 * Returns `'jpg' | 'png' | 'gif' | 'webp'` from an image URL path or `data:image/...` URI (ignoring any query
 * string or fragment), or `undefined` when the value has none of those image types.
 */
export function imageExtensionFromUrl(value: string): ImageExtension | undefined {
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (/^data:/i.test(trimmed)) {
    const match = /^data:image\/([a-z0-9.+-]+)(?:[;,?#]|$)/i.exec(trimmed)
    return match === null ? undefined : IMAGE_EXTENSIONS[match[1]!.toLowerCase()]
  }
  let path: string
  if (URL.canParse(trimmed)) {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'file:') return undefined
    path = url.pathname
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return undefined
  } else {
    path = trimmed.split(/[?#]/, 1)[0]!
  }
  const filename = path.slice(path.lastIndexOf('/') + 1)
  const dot = filename.lastIndexOf('.')
  if (dot <= 0) return undefined
  return IMAGE_EXTENSIONS[filename.slice(dot + 1).toLowerCase()]
}

/**
 * Image type named by `imageFileExtension`. It is wider than `ImageExtension` and includes types a picture cannot
 * be embedded as, so it is only for naming and detecting image links.
 */
export type ImageFileExtension = 'jpg' | 'png' | 'gif' | 'webp' | 'bmp' | 'tiff' | 'svg' | 'heic' | 'heif' | 'avif'

/** Every extension spelling `imageFileExtension` accepts, mapped to its normalised form. A Map, so `constructor` is not a hit. */
const IMAGE_FILE_EXTENSIONS = new Map<string, ImageFileExtension>([
  ['jpg', 'jpg'],
  ['jpeg', 'jpg'],
  ['png', 'png'],
  ['gif', 'gif'],
  ['webp', 'webp'],
  ['bmp', 'bmp'],
  ['tiff', 'tiff'],
  ['tif', 'tiff'],
  ['svg', 'svg'],
  ['heic', 'heic'],
  ['heif', 'heif'],
  ['avif', 'avif'],
])

/**
 * Returns the image type named by an image URL path or `data:image/...` URI (ignoring any query string or fragment),
 * or `undefined` when the value names none of the listed types. For naming and detecting image links. NOT every
 * returned type can be embedded as a picture: Excel cannot embed HEIC, HEIF or AVIF, so use `imageExtensionFromUrl`
 * to decide whether the XLSX writer can embed a photo.
 */
export function imageFileExtension(value: string): ImageFileExtension | undefined {
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (/^data:/i.test(trimmed)) {
    const match = /^data:image\/([a-z0-9.+-]+)(?:[;,?#]|$)/i.exec(trimmed)
    if (match === null) return undefined
    const subtype = match[1]!.toLowerCase()
    return IMAGE_FILE_EXTENSIONS.get(subtype === 'svg+xml' ? 'svg' : subtype)
  }
  const path = (URL.canParse(trimmed) ? new URL(trimmed).pathname : trimmed).replace(/[?#].*$/, '')
  const filename = path.slice(path.lastIndexOf('/') + 1)
  const dot = filename.lastIndexOf('.')
  if (dot < 0) return undefined
  return IMAGE_FILE_EXTENSIONS.get(filename.slice(dot + 1).toLowerCase())
}

function sized(format: PictureInfo['format'], width: number, height: number): PictureInfo | undefined {
  return width === 0 || height === 0 ? undefined : { format, width, height }
}
