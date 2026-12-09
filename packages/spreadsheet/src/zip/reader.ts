/**
 * A ZIP reader driven by the central directory, so entries are opened by offset and the order inside the
 * file does not matter: a sheet that comes before `sharedStrings.xml` is read without a temporary file or
 * a second pass. Every limit is enforced while inflating, not after.
 */
import { createInflateRaw, inflateRawSync } from 'node:zlib'
import { open } from '@factoria-js/support/fs/promises'
import type { FileHandle } from '@factoria-js/support/fs/promises'

const EOCD = 0x06054b50
const ZIP64_LOCATOR = 0x07064b50
const ZIP64_EOCD = 0x06064b50
const CENTRAL_HEADER = 0x02014b50
const LOCAL_HEADER = 0x04034b50
const CHUNK = 64 * 1024

export interface ReadLimits {
  /** Bytes a single entry may inflate to. Default 2 GiB. */
  readonly maxEntryBytes?: number
  /** Bytes every entry in the archive may inflate to. Default 4 GiB. */
  readonly maxTotalBytes?: number
  /** Compression ratio an entry may have (`size / compressedSize`). Default 200. */
  readonly maxRatio?: number
  /** Entries the archive may hold. Default 10 000. */
  readonly maxEntries?: number
}

export const DEFAULT_LIMITS: Required<ReadLimits> = {
  maxEntryBytes: 2 * 1024 * 1024 * 1024,
  maxTotalBytes: 4 * 1024 * 1024 * 1024,
  maxRatio: 200,
  maxEntries: 10_000,
}

export interface ZipEntry {
  readonly name: string
  readonly offset: number
  readonly compressedSize: number
  readonly size: number
  readonly method: number
  /** CRC-32 of the uncompressed bytes, from the central directory. */
  readonly crc: number
}

/** An entry as it is stored, for `ZipWriter.copyEntry()`: the compressed bytes, never inflated. */
export interface RawEntry {
  /** 0 (stored) or 8 (deflated). */
  readonly method: 0 | 8
  /** CRC-32 of the uncompressed bytes. */
  readonly crc: number
  /** Uncompressed size in bytes. */
  readonly size: number
  readonly compressedSize: number
  /** The compressed bytes, in chunks of at most 64 KiB. */
  chunks(): AsyncIterable<Uint8Array>
}

export type LimitName = keyof ReadLimits

/** A limit was exceeded: the caller maps this to FCT_E134 with `limit` in its meta. */
export class ZipLimitError extends Error {
  readonly limit: LimitName
  constructor(limit: LimitName, message: string) {
    super(message)
    this.name = 'ZipLimitError'
    this.limit = limit
  }
}

/** The archive is not a readable ZIP: the caller maps this to FCT_E135. */
export class ZipFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ZipFormatError'
  }
}

const readExact = async (handle: FileHandle, length: number, position: number): Promise<Buffer> => {
  const buffer = Buffer.alloc(length)
  const { bytesRead } = await handle.read(buffer, 0, length, position)
  return buffer.subarray(0, bytesRead)
}

/** Finds the end-of-central-directory record, scanning back over the comment (at most 65 535 + 22 bytes). */
async function findEocd(handle: FileHandle, size: number): Promise<{ readonly entries: number; readonly directoryOffset: number; readonly directorySize: number }> {
  const tailLength = Math.min(size, 22 + 0xffff)
  const tail = await readExact(handle, tailLength, size - tailLength)
  for (let index = tail.length - 22; index >= 0; index--) {
    if (tail.readUInt32LE(index) !== EOCD) continue
    if (index + 22 + tail.readUInt16LE(index + 20) > tail.length) continue
    let entries = tail.readUInt16LE(index + 10)
    let directoryOffset = tail.readUInt32LE(index + 16)
    let directorySize = tail.readUInt32LE(index + 12)
    const at = size - tailLength + index
    if (entries === 0xffff || directoryOffset === 0xffffffff || directorySize === 0xffffffff) {
      // ZIP64: the locator sits right before the EOCD record.
      const locator = await readExact(handle, 20, at - 20)
      if (locator.length === 20 && locator.readUInt32LE(0) === ZIP64_LOCATOR) {
        const recordOffset = Number(locator.readBigUInt64LE(8))
        const record = await readExact(handle, 56, recordOffset)
        if (record.length === 56 && record.readUInt32LE(0) === ZIP64_EOCD) {
          entries = Number(record.readBigUInt64LE(32))
          directorySize = Number(record.readBigUInt64LE(40))
          directoryOffset = Number(record.readBigUInt64LE(48))
        }
      }
    }
    return { entries, directoryOffset, directorySize }
  }
  throw new ZipFormatError('The file is not a ZIP archive: no end-of-central-directory record.')
}

export class ZipArchive {
  readonly #handle: FileHandle
  readonly #entries = new Map<string, ZipEntry>()
  readonly #limits: Required<ReadLimits>
  #inflated = 0

  private constructor(handle: FileHandle, limits: Required<ReadLimits>) {
    this.#handle = handle
    this.#limits = limits
  }

  static async open(path: string, limits: ReadLimits = {}): Promise<ZipArchive> {
    const handle = await open(path, 'r')
    const resolved = { ...DEFAULT_LIMITS, ...limits }
    try {
      const { size } = await handle.stat()
      const archive = new ZipArchive(handle, resolved)
      const eocd = await findEocd(handle, size)
      if (eocd.entries > resolved.maxEntries) throw new ZipLimitError('maxEntries', `The archive holds ${eocd.entries} entries; the limit is ${resolved.maxEntries} (maxEntries). Raise maxEntries to read a trusted archive with more entries, for example a workbook with many pictures.`)
      const directory = await readExact(handle, eocd.directorySize, eocd.directoryOffset)
      let at = 0
      while (at + 46 <= directory.length && directory.readUInt32LE(at) === CENTRAL_HEADER) {
        const method = directory.readUInt16LE(at + 10)
        let compressedSize = directory.readUInt32LE(at + 20)
        let uncompressedSize = directory.readUInt32LE(at + 24)
        const nameLength = directory.readUInt16LE(at + 28)
        const extraLength = directory.readUInt16LE(at + 30)
        const commentLength = directory.readUInt16LE(at + 32)
        let offset = directory.readUInt32LE(at + 42)
        const crc = directory.readUInt32LE(at + 16)
        const name = directory.toString('utf8', at + 46, at + 46 + nameLength)
        // ZIP64 extra: only the values the header left as 0xffffffff are present, in this order.
        const extraStart = at + 46 + nameLength
        const extraEnd = extraStart + extraLength
        for (let extra = extraStart; extra + 4 <= extraEnd; ) {
          const id = directory.readUInt16LE(extra)
          const length = directory.readUInt16LE(extra + 2)
          if (id === 0x0001) {
            let field = extra + 4
            if (uncompressedSize === 0xffffffff) {
              uncompressedSize = Number(directory.readBigUInt64LE(field))
              field += 8
            }
            if (compressedSize === 0xffffffff) {
              compressedSize = Number(directory.readBigUInt64LE(field))
              field += 8
            }
            if (offset === 0xffffffff) offset = Number(directory.readBigUInt64LE(field))
          }
          extra += 4 + length
        }
        archive.#entries.set(name, { name, offset, compressedSize, size: uncompressedSize, method, crc })
        at += 46 + nameLength + extraLength + commentLength
      }
      // A name that escapes the archive is refused even though nothing is ever written from it.
      for (const name of archive.#entries.keys()) {
        if (name.startsWith('/') || name.includes('..') || name.includes('\\')) throw new ZipFormatError(`Unsafe entry name in the archive: ${name}`)
      }
      return archive
    } catch (error) {
      await handle.close()
      throw error
    }
  }

  get entries(): readonly ZipEntry[] {
    return [...this.#entries.values()]
  }

  has(name: string): boolean {
    return this.#entries.has(name)
  }

  /** The whole entry inflated in memory: for the small XML parts, which the limits keep small. */
  async bytes(name: string): Promise<Uint8Array> {
    const entry = this.#require(name)
    this.#checkRatio(entry)
    if (entry.size > this.#limits.maxEntryBytes) throw new ZipLimitError('maxEntryBytes', `Entry ${name} is ${entry.size} bytes uncompressed; the limit is ${this.#limits.maxEntryBytes}.`)
    const { dataOffset } = await this.#localHeader(entry)
    const raw = await readExact(this.#handle, entry.compressedSize, dataOffset)
    const bytes = entry.method === 0 ? new Uint8Array(raw) : new Uint8Array(inflateRawSync(raw, { maxOutputLength: Math.max(1, Math.min(entry.size, this.#limits.maxEntryBytes)) }))
    this.#count(bytes.byteLength)
    return bytes
  }

  async text(name: string): Promise<string> {
    return new TextDecoder().decode(await this.bytes(name))
  }

  /**
   * The entry as it is stored: its compressed bytes, never inflated, with what `ZipWriter.copyEntry()` needs.
   * The read limits are about inflating and do not apply here. Only stored (0) and deflated (8) entries that
   * are not encrypted can be copied.
   */
  async raw(name: string): Promise<RawEntry> {
    const entry = this.#require(name)
    if (entry.method !== 0 && entry.method !== 8) throw new ZipFormatError(`Entry ${name} uses compression method ${entry.method}, which cannot be copied.`)
    const { dataOffset, flags } = await this.#localHeader(entry)
    if ((flags & 1) !== 0) throw new ZipFormatError(`Entry ${name} is encrypted and cannot be copied.`)
    const handle = this.#handle
    return {
      method: entry.method as 0 | 8,
      crc: entry.crc,
      size: entry.size,
      compressedSize: entry.compressedSize,
      async *chunks() {
        let position = dataOffset
        let remaining = entry.compressedSize
        while (remaining > 0) {
          const length = Math.min(CHUNK, remaining)
          const slice = await readExact(handle, length, position)
          if (slice.byteLength < length) throw new ZipFormatError(`Entry ${name} is cut short in the archive.`)
          position += length
          remaining -= length
          yield new Uint8Array(slice)
        }
      },
    }
  }

  /**
   * Inflates `name` chunk by chunk: a 2 GiB sheet never sits in memory. The producer writes the next
   * compressed slice only when inflate has drained, and the limits are checked as bytes arrive.
   */
  async *stream(name: string): AsyncGenerator<Uint8Array, void, undefined> {
    const entry = this.#require(name)
    this.#checkRatio(entry)
    const { dataOffset } = await this.#localHeader(entry)
    let produced = 0
    const accept = (bytes: number): void => {
      produced += bytes
      if (produced > this.#limits.maxEntryBytes) throw new ZipLimitError('maxEntryBytes', `Entry ${name} exceeds ${this.#limits.maxEntryBytes} bytes uncompressed.`)
      this.#count(bytes)
    }
    if (entry.method === 0) {
      let position = dataOffset
      let remaining = entry.compressedSize
      while (remaining > 0) {
        const length = Math.min(CHUNK, remaining)
        const slice = await readExact(this.#handle, length, position)
        position += length
        remaining -= length
        accept(slice.byteLength)
        yield new Uint8Array(slice)
      }
      return
    }
    const inflate = createInflateRaw()
    const producer = (async (): Promise<void> => {
      let position = dataOffset
      let remaining = entry.compressedSize
      while (remaining > 0) {
        if (inflate.destroyed) return
        const length = Math.min(CHUNK, remaining)
        const slice = await readExact(this.#handle, length, position)
        if (inflate.destroyed) return
        position += length
        remaining -= length
        if (!inflate.write(slice)) {
          await new Promise<void>((resolve) => {
            const done = (): void => {
              inflate.off('drain', done)
              inflate.off('close', done)
              resolve()
            }
            inflate.once('drain', done)
            inflate.once('close', done)
          })
        }
      }
      inflate.end()
    })()
    producer.catch(() => undefined)
    try {
      for await (const chunk of inflate) {
        accept(chunk.byteLength)
        yield new Uint8Array(chunk)
      }
      await producer
    } finally {
      inflate.destroy()
      await producer.catch(() => undefined)
    }
  }

  #checkRatio(entry: ZipEntry): void {
    const ratio = entry.compressedSize === 0 ? entry.size : entry.size / entry.compressedSize
    if (ratio > this.#limits.maxRatio) throw new ZipLimitError('maxRatio', `Entry ${entry.name} expands ${ratio.toFixed(0)}×; the limit is ${this.#limits.maxRatio}×.`)
  }

  #count(bytes: number): void {
    this.#inflated += bytes
    if (this.#inflated > this.#limits.maxTotalBytes) throw new ZipLimitError('maxTotalBytes', `The archive inflated past ${this.#limits.maxTotalBytes} bytes.`)
  }

  async #localHeader(entry: ZipEntry): Promise<{ readonly dataOffset: number; readonly flags: number }> {
    const header = await readExact(this.#handle, 30, entry.offset)
    if (header.length < 30 || header.readUInt32LE(0) !== LOCAL_HEADER) throw new ZipFormatError(`No local header for ${entry.name}.`)
    return { dataOffset: entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28), flags: header.readUInt16LE(6) }
  }

  #require(name: string): ZipEntry {
    const entry = this.#entries.get(name)
    if (entry === undefined) throw new ZipFormatError(`The archive has no entry named ${name}.`)
    return entry
  }

  async close(): Promise<void> {
    await this.#handle.close()
  }
}
