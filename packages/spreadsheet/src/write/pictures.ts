/**
 * The pictures of one workbook (ADR 0019). `add()` registers a picture when its row is written and never
 * waits; `write()` awaits what is still pending and writes the drawing, relationship and media parts.
 * Memory is one record per registered picture: bytes live in a spool on disk until they are copied.
 * A picture whose cell has a link opens that link when clicked.
 */
import { createHash } from 'node:crypto'
import { createReadStream } from '@factoria-js/support/fs'
import { mkdtemp, rm, statfs, writeFile } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FactoriaError } from '@factoria-js/core'
import { escapeAttribute } from '../xml/escape.ts'
import type { ZipWriter } from '../zip/writer.ts'
import { DEFAULT_PICTURE_BOX, EMU_PER_PIXEL, PICTURE_PADDING, fitPicture, pictureRowHeight, readPictureInfo } from './picture-info.ts'
import type { PictureFormat } from './picture-info.ts'
import type { PictureBox, PictureOptions, PictureResult, PictureSource, PictureValue } from './picture-types.ts'

export const DEFAULT_MAX_PICTURES = 10_000
export const DEFAULT_MAX_PICTURE_BYTES = 300 * 1024 * 1024
/** Excel's largest row height, in points. */
const MAX_ROW_HEIGHT = 409
const CHUNK_CHARS = 256 * 1024
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const NS_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships'
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const NS_DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing'
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const REL_DRAWING = `${NS_REL}/drawing`
const REL_IMAGE = `${NS_REL}/image`
const REL_HYPERLINK = `${NS_REL}/hyperlink`
/** Excel's documented limit of hyperlinks in one worksheet; the same is assumed for the picture links of one sheet part. */
const MAX_PICTURE_LINKS = 65_530
/** The longest URL Excel accepts in a hyperlink. */
const MAX_LINK_LENGTH = 2079

type Limit = NonNullable<PictureResult['stoppedBy']>

interface Media {
  readonly id: number
  readonly path: string
  readonly format: PictureFormat
  readonly width: number
  readonly height: number
  readonly bytes: number
}

interface PictureRecord {
  /** 1-based index of the sheet part (`xl/worksheets/sheetN.xml`). */
  readonly part: number
  /** Zero-based row and column of the cell. */
  readonly row: number
  readonly column: number
  readonly box: PictureBox
  readonly alt: string | undefined
  /** The cell's link, which also makes the picture clickable. */
  readonly link: string | undefined
  /** Set when the source settles: the file to place, or why there is none. */
  outcome: { readonly path: string; readonly key: string | undefined } | 'failed' | 'skipped' | undefined
}

interface Placed {
  readonly record: PictureRecord
  readonly media: Media
}

export interface WrittenPictures {
  /** Each sheet part that holds pictures, with the number of its drawing part. */
  readonly drawings: readonly { readonly part: number; readonly drawing: number }[]
  /** The picture formats in use, for `[Content_Types].xml`. */
  readonly extensions: readonly PictureFormat[]
  readonly result: PictureResult
}

export interface PictureRegistry {
  /** Picture cells seen so far, placed or not. */
  readonly requested: number
  /**
   * Registers the picture of one cell. Returns its box, or `undefined` when a limit has stopped pictures
   * (the cell keeps its link). Throws FCT_E136 for a box that cannot fit a row, and for a limit in `'error'` mode.
   */
  add(part: number, row: number, column: number, value: PictureValue): PictureBox | undefined
  /** True when a picture was registered on this sheet part, so the sheet needs a `<drawing>` element. */
  hasPart(part: number): boolean
  /** Awaits the pending pictures, then writes the drawing, relationship and media parts. */
  write(zip: ZipWriter, level: number): Promise<WrittenPictures>
  /** Removes the spool. Safe to call more than once, and while sources are still arriving. */
  dispose(): Promise<void>
}

async function hashFile(path: string): Promise<{ sha: string; bytes: number }> {
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer)
    bytes += (chunk as Buffer).byteLength
  }
  return { sha: hash.digest('hex'), bytes }
}

/** The link as a relationship target, or `undefined` for one Excel cannot take: not a URL, or too long. */
function linkTarget(link: string | undefined): string | undefined {
  if (link === undefined || !URL.canParse(link)) return undefined
  // The parsed form is percent-encoded, so a space or a quote in the link cannot make the relationship invalid.
  const href = new URL(link).href
  return href.length > MAX_LINK_LENGTH ? undefined : href
}

function anchorXml(number: number, record: PictureRecord, media: Media, rel: number, linkRel: number | undefined): string {
  const size = fitPicture(media, record.box)
  const cx = size.width * EMU_PER_PIXEL
  const cy = size.height * EMU_PER_PIXEL
  const offset = PICTURE_PADDING * EMU_PER_PIXEL
  const description = record.alt === undefined ? '' : ` descr="${escapeAttribute(record.alt)}"`
  const click = linkRel === undefined ? '/>' : `><a:hlinkClick r:id="rId${linkRel}"/></xdr:cNvPr>`
  return (
    `<xdr:oneCellAnchor><xdr:from><xdr:col>${record.column}</xdr:col><xdr:colOff>${offset}</xdr:colOff><xdr:row>${record.row}</xdr:row><xdr:rowOff>${offset}</xdr:rowOff></xdr:from>` +
    `<xdr:ext cx="${cx}" cy="${cy}"/>` +
    `<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${number + 1}" name="Picture ${number}"${description}${click}<xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>` +
    `<xdr:blipFill><a:blip r:embed="rId${rel}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>` +
    `<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:oneCellAnchor>`
  )
}

/** One drawing part, streamed in chunks, then its relationships and the sheet's relationship to it. */
async function writeDrawing(zip: ZipWriter, level: number, part: number, drawing: number, placed: readonly Placed[]): Promise<void> {
  const relationships: string[] = []
  const mediaRels = new Map<Media, number>()
  const linkRels = new Map<string, number>()
  const sink = await zip.openEntry(`xl/drawings/drawing${drawing}.xml`, { level })
  let buffer = `${XML}<xdr:wsDr xmlns:xdr="${NS_DRAWING}" xmlns:a="${NS_A}" xmlns:r="${NS_REL}">`
  let number = 0
  for (const { record, media } of placed) {
    let rel = mediaRels.get(media)
    if (rel === undefined) {
      relationships.push(`<Relationship Id="rId${relationships.length + 1}" Type="${REL_IMAGE}" Target="../media/image${media.id}.${media.format}"/>`)
      rel = relationships.length
      mediaRels.set(media, rel)
    }
    let linkRel: number | undefined
    const target = linkTarget(record.link)
    if (target !== undefined) {
      linkRel = linkRels.get(target)
      // Past the limit the picture is still placed, without a link of its own; its cell keeps the link.
      if (linkRel === undefined && linkRels.size < MAX_PICTURE_LINKS) {
        relationships.push(`<Relationship Id="rId${relationships.length + 1}" Type="${REL_HYPERLINK}" Target="${escapeAttribute(target)}" TargetMode="External"/>`)
        linkRel = relationships.length
        linkRels.set(target, linkRel)
      }
    }
    number += 1
    buffer += anchorXml(number, record, media, rel, linkRel)
    if (buffer.length >= CHUNK_CHARS) {
      await sink.write(Buffer.from(buffer, 'utf8'))
      buffer = ''
    }
  }
  await sink.write(Buffer.from(`${buffer}</xdr:wsDr>`, 'utf8'))
  await sink.close()
  await zip.text(
    `xl/drawings/_rels/drawing${drawing}.xml.rels`,
    `${XML}<Relationships xmlns="${NS_PKG_REL}">${relationships.join('')}</Relationships>`,
    { level },
  )
  await zip.text(
    `xl/worksheets/_rels/sheet${part}.xml.rels`,
    `${XML}<Relationships xmlns="${NS_PKG_REL}"><Relationship Id="rId1" Type="${REL_DRAWING}" Target="../drawings/drawing${drawing}.xml"/></Relationships>`,
    { level },
  )
}

export function createPictureRegistry(options: PictureOptions = {}, signal?: AbortSignal): PictureRegistry {
  const maxCount = options.maxCount ?? DEFAULT_MAX_PICTURES
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_PICTURE_BYTES
  const strict = options.onLimit === 'error'
  const records: PictureRecord[] = []
  const pending: Promise<void>[] = []
  const partsWithPictures = new Set<number>()
  /** Spool file per SHA-256 of a `{ bytes }` source; sources that arrive together share the promise. */
  const spooled = new Map<string, Promise<string | undefined>>()
  /** Hash and size of each spool file, known when it is written, so `write()` does not read it again. */
  const known = new Map<string, { readonly sha: string; readonly bytes: number }>()
  let spoolDirectory: Promise<string | undefined> | undefined
  let spoolChain: Promise<unknown> = Promise.resolve()
  let spoolBytes = 0
  let spoolFiles = 0
  let requested = 0
  let skipped = 0
  let stoppedBy: Limit | undefined
  let limitFailure: FactoriaError | undefined
  let disposed = false

  /** Records the first limit reached; in `'error'` mode it also becomes the failure `add()` and `write()` throw. */
  const trip = (limit: Limit): void => {
    stoppedBy ??= limit
    if (strict) limitFailure ??= new FactoriaError('FCT_E136', `The workbook reached its picture limit "${limit}".`, { meta: { limit } })
  }

  /** Creates the spool directory once. `undefined` when the disk has less free space than `maxBytes`. */
  const openSpool = (): Promise<string | undefined> => {
    spoolDirectory ??= (async () => {
      const parent = options.spoolDir ?? tmpdir()
      // Some file systems do not answer statfs; without a number there is nothing to compare, so the write goes ahead.
      const free = await statfs(parent).then(
        (info) => info.bavail * info.bsize,
        () => undefined,
      )
      if (free !== undefined && free < maxBytes) {
        trip('spoolSpace')
        return undefined
      }
      return mkdtemp(join(parent, 'fct-pictures-'))
    })()
    return spoolDirectory
  }

  /** Writes `bytes` to the spool once per distinct content. Resolves to the file, or `undefined` when a limit stopped it. */
  const spool = (bytes: Uint8Array): Promise<string | undefined> => {
    const sha = createHash('sha256').update(bytes).digest('hex')
    const existing = spooled.get(sha)
    if (existing !== undefined) return existing
    if (disposed) return Promise.resolve(undefined)
    const size = bytes.byteLength
    if (spoolBytes + size > maxBytes) {
      trip('maxBytes')
      return Promise.resolve(undefined)
    }
    spoolBytes += size
    // One write at a time: a burst of sources must not open a file handle each.
    const written = spoolChain.then(async () => {
      const directory = await openSpool()
      if (directory === undefined || disposed) return undefined
      spoolFiles += 1
      const path = join(directory, String(spoolFiles))
      await writeFile(path, bytes)
      known.set(path, { sha, bytes: size })
      return path
    })
    spoolChain = written.catch(() => undefined)
    spooled.set(sha, written)
    return written
  }

  const settle = async (record: PictureRecord, source: PictureSource | undefined): Promise<void> => {
    if (source === undefined) {
      record.outcome = 'skipped'
      return
    }
    if ('path' in source) {
      record.outcome = { path: source.path, key: source.key }
      return
    }
    const path = await spool(source.bytes)
    record.outcome = path === undefined ? 'skipped' : { path, key: source.key }
  }

  /** Resolves when every registered source has settled, or rejects with FCT_E133 when `signal` aborts first. */
  const settled = async (): Promise<void> => {
    const all = Promise.all(pending)
    if (signal === undefined) {
      await all
      return
    }
    let cancel!: (reason: FactoriaError) => void
    const aborted = new Promise<never>((_resolve, reject) => {
      cancel = reject
    })
    const onAbort = (): void => cancel(new FactoriaError('FCT_E133', 'The workbook write was cancelled.', { cause: signal.reason }))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    try {
      await Promise.race([all, aborted])
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  return {
    get requested() {
      return requested
    },

    add(part, row, column, value) {
      requested += 1
      if (limitFailure !== undefined) throw limitFailure
      if (stoppedBy === undefined && records.length >= maxCount) {
        trip('maxCount')
        if (limitFailure !== undefined) throw limitFailure
      }
      if (stoppedBy !== undefined) {
        skipped += 1
        return undefined
      }
      const box = value.box ?? DEFAULT_PICTURE_BOX
      if (!(Number.isFinite(box.width) && Number.isFinite(box.height) && box.width > 0 && box.height > 0) || pictureRowHeight(box) > MAX_ROW_HEIGHT) {
        throw new FactoriaError('FCT_E136', `A picture box must be positive and fit Excel's ${MAX_ROW_HEIGHT}-point row limit; got ${box.width} × ${box.height} px.`, { meta: { box } })
      }
      const record: PictureRecord = { part, row, column, box, alt: value.alt, link: value.link, outcome: undefined }
      records.push(record)
      partsWithPictures.add(part)
      // The handlers are attached here, in the same call, so a source that rejects is never an unhandled rejection.
      pending.push(
        Promise.resolve(value.picture)
          .then((source) => settle(record, source))
          .catch(() => {
            record.outcome = 'failed'
          }),
      )
      return box
    },

    hasPart(part) {
      return partsWithPictures.has(part)
    },

    async write(zip, level) {
      await settled()
      if (limitFailure !== undefined) throw limitFailure
      const byKey = new Map<string, Media | 'failed' | 'skipped'>()
      const bySha = new Map<string, Media>()
      const media: Media[] = []
      const byPart = new Map<number, Placed[]>([...partsWithPictures].toSorted((a, b) => a - b).map((part): [number, Placed[]] => [part, []]))
      let mediaBytes = 0
      let failed = 0
      let placed = 0

      /** The media part for a file: an existing one with the same content, a new one, or why there is none. */
      const resolveMedia = async (path: string): Promise<Media | 'failed' | 'skipped'> => {
        let format: PictureFormat
        let width: number
        let height: number
        let file = known.get(path)
        try {
          const info = await readPictureInfo(path)
          if (info === undefined) return 'failed'
          ;({ format, width, height } = info)
          file ??= await hashFile(path)
        } catch {
          return 'failed'
        }
        const same = bySha.get(file.sha)
        if (same !== undefined) return same
        if (mediaBytes + file.bytes > maxBytes) {
          trip('maxBytes')
          if (limitFailure !== undefined) throw limitFailure
          return 'skipped'
        }
        mediaBytes += file.bytes
        const entry: Media = { id: media.length + 1, path, format, width, height, bytes: file.bytes }
        media.push(entry)
        bySha.set(file.sha, entry)
        return entry
      }

      for (const record of records) {
        const outcome = record.outcome
        if (outcome === undefined || outcome === 'failed') {
          failed += 1
          continue
        }
        if (outcome === 'skipped') {
          skipped += 1
          continue
        }
        const cacheKey = outcome.key === undefined ? `path:${outcome.path}` : `key:${outcome.key}`
        let found = byKey.get(cacheKey)
        if (found === undefined) {
          found = await resolveMedia(outcome.path)
          byKey.set(cacheKey, found)
        }
        if (found === 'failed') failed += 1
        else if (found === 'skipped') skipped += 1
        else {
          placed += 1
          byPart.get(record.part)?.push({ record, media: found })
        }
      }

      const drawings: { part: number; drawing: number }[] = []
      for (const [part, list] of byPart) {
        const drawing = drawings.length + 1
        drawings.push({ part, drawing })
        await writeDrawing(zip, level, part, drawing, list)
      }
      for (const entry of media) {
        // Stored, not deflated: JPEG, PNG and GIF do not shrink.
        const sink = await zip.openEntry(`xl/media/image${entry.id}.${entry.format}`, { compress: false })
        for await (const chunk of createReadStream(entry.path)) await sink.write(chunk as Buffer)
        await sink.close()
      }
      const result: PictureResult = { requested, placed, failed, skipped, distinct: media.length, bytes: mediaBytes, ...(stoppedBy === undefined ? {} : { stoppedBy }) }
      return { drawings, extensions: [...new Set(media.map((entry) => entry.format))], result }
    },

    async dispose() {
      disposed = true
      await spoolChain
      const directory = await spoolDirectory?.catch(() => undefined)
      if (directory !== undefined) await rm(directory, { recursive: true, force: true })
    },
  }
}
