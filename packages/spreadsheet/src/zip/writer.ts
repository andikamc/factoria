/**
 * A streaming ZIP writer. Sizes are unknown when an entry starts, so each local header sets the
 * data-descriptor flag (bit 3) and the CRC and sizes follow the compressed bytes. One entry is open at a
 * time: `openEntry()` returns a sink, `sink.close()` writes the descriptor. The central directory is written
 * by `close()`, with ZIP64 records when an entry, an offset or the entry count needs them.
 *
 * Backpressure: `sink.write()` resolves only when deflate has drained and its output has been written to
 * the target and that target has drained, so memory stays at one chunk whatever the entry size.
 */
import { createDeflateRaw, crc32 } from 'node:zlib'
import type { DeflateRaw } from 'node:zlib'
import type { Writable } from 'node:stream'
import type { RawEntry } from './reader.ts'

const LOCAL_HEADER = 0x04034b50
const DATA_DESCRIPTOR = 0x08074b50
const CENTRAL_HEADER = 0x02014b50
const EOCD = 0x06054b50
const ZIP64_EOCD = 0x06064b50
const ZIP64_LOCATOR = 0x07064b50
const U32 = 0xffffffff
const U16 = 0xffff

// Version needed to extract. Excel refuses an archive whose entries say 4.5 (ZIP64) and also use data
// descriptors, so 2.0 is written unless an entry or the archive really needs ZIP64 records.
const VERSION = 20
const VERSION_ZIP64 = 45

interface Entry {
  readonly name: Buffer
  readonly method: number
  readonly time: number
  readonly date: number
  readonly offset: number
  crc: number
  size: number
  compressedSize: number
}

export interface EntrySink {
  write(chunk: Uint8Array): Promise<void>
  close(): Promise<void>
}

const dosTime = (date: Date): { time: number; date: number } => ({
  time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
  date: (Math.max(0, date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
})

export class ZipWriter {
  readonly #out: Writable
  readonly #entries: Entry[] = []
  readonly #date: Date
  #offset = 0
  #open = false
  #closed = false
  #failure: Error | undefined

  /**
   * `offsetBase` starts the offsets this archive records at that value, as if that many bytes came first.
   * It exists so the ZIP64 records (offsets past 4 GiB) can be tested without writing 4 GiB.
   */
  constructor(out: Writable, options: { readonly date?: Date; readonly offsetBase?: number } = {}) {
    this.#out = out
    this.#date = options.date ?? new Date()
    this.#offset = options.offsetBase ?? 0
    out.on('error', (error: Error) => {
      this.#failure ??= error
    })
  }

  /** Bytes written to the target so far. */
  get bytes(): number {
    return this.#offset
  }

  async #emit(chunk: Uint8Array): Promise<void> {
    if (this.#failure !== undefined) throw this.#failure
    this.#offset += chunk.byteLength
    if (!this.#out.write(chunk)) {
      await new Promise<void>((resolve, reject) => {
        const done = (): void => {
          this.#out.off('drain', done)
          this.#out.off('error', fail)
          resolve()
        }
        const fail = (error: Error): void => {
          this.#out.off('drain', done)
          reject(error)
        }
        this.#out.once('drain', done)
        this.#out.once('error', fail)
      })
    }
  }

  /** Writes the local header of a new entry and marks it open. */
  async #begin(name: string, method: number): Promise<Entry> {
    if (this.#closed) throw new Error('The ZIP archive is already closed.')
    if (this.#open) throw new Error('Another ZIP entry is still open.')
    this.#open = true
    const { time, date } = dosTime(this.#date)
    const fileName = Buffer.from(name, 'utf8')
    const entry: Entry = { name: fileName, method, time, date, offset: this.#offset, crc: 0, size: 0, compressedSize: 0 }
    const header = Buffer.alloc(30)
    header.writeUInt32LE(LOCAL_HEADER, 0)
    header.writeUInt16LE(VERSION, 4) // 2.0; Excel rejects 4.5 together with data descriptors
    header.writeUInt16LE(0x0808, 6) // bit 3 (data descriptor) + bit 11 (UTF-8 name)
    header.writeUInt16LE(method, 8)
    header.writeUInt16LE(time, 10)
    header.writeUInt16LE(date, 12)
    header.writeUInt16LE(fileName.byteLength, 26)
    await this.#emit(header)
    await this.#emit(fileName)
    return entry
  }

  /** Starts an entry. `compress: false` stores it (method 0); otherwise deflate at `level` (0–9). */
  async openEntry(name: string, options: { readonly compress?: boolean; readonly level?: number } = {}): Promise<EntrySink> {
    const method = options.compress === false ? 0 : 8
    const entry = await this.#begin(name, method)

    if (method === 0) {
      return {
        write: async (chunk) => {
          entry.crc = crc32(chunk, entry.crc)
          entry.size += chunk.byteLength
          entry.compressedSize += chunk.byteLength
          await this.#emit(chunk)
        },
        close: () => this.#finish(entry),
      }
    }

    const deflate: DeflateRaw = createDeflateRaw({ level: Math.min(9, Math.max(0, options.level ?? 6)) })
    // Deflate output is collected synchronously by the 'data' listener and written after each input chunk,
    // so the queue holds at most what one input chunk produced.
    const produced: Buffer[] = []
    deflate.on('data', (chunk: Buffer) => produced.push(chunk))
    const flushProduced = async (): Promise<void> => {
      while (produced.length > 0) {
        const chunk = produced.shift()!
        entry.compressedSize += chunk.byteLength
        await this.#emit(chunk)
      }
    }
    return {
      write: async (chunk) => {
        entry.crc = crc32(chunk, entry.crc)
        entry.size += chunk.byteLength
        await new Promise<void>((resolve, reject) => deflate.write(chunk, (error) => (error ? reject(error) : resolve())))
        await flushProduced()
      },
      close: async () => {
        await new Promise<void>((resolve, reject) => {
          deflate.once('end', resolve)
          deflate.once('error', reject)
          deflate.end()
        })
        await flushProduced()
        await this.#finish(entry)
      },
    }
  }

  /**
   * Copies an entry from another archive as it is stored: the compressed bytes are written without inflating or
   * deflating them. `raw` comes from `ZipArchive.raw(name)`. Throws when the bytes do not add up to
   * `raw.compressedSize`; the archive is then unusable and should be aborted.
   */
  async copyEntry(name: string, raw: RawEntry): Promise<void> {
    const entry = await this.#begin(name, raw.method)
    entry.crc = raw.crc
    entry.size = raw.size
    for await (const chunk of raw.chunks()) {
      entry.compressedSize += chunk.byteLength
      await this.#emit(chunk)
    }
    if (entry.compressedSize !== raw.compressedSize) throw new Error(`Entry ${name} gave ${entry.compressedSize} compressed bytes; ${raw.compressedSize} were expected.`)
    await this.#finish(entry)
  }

  async #finish(entry: Entry): Promise<void> {
    const zip64 = entry.size > U32 || entry.compressedSize > U32
    const descriptor = Buffer.alloc(zip64 ? 24 : 16)
    descriptor.writeUInt32LE(DATA_DESCRIPTOR, 0)
    descriptor.writeUInt32LE(entry.crc >>> 0, 4)
    if (zip64) {
      descriptor.writeBigUInt64LE(BigInt(entry.compressedSize), 8)
      descriptor.writeBigUInt64LE(BigInt(entry.size), 16)
    } else {
      descriptor.writeUInt32LE(entry.compressedSize, 8)
      descriptor.writeUInt32LE(entry.size, 12)
    }
    await this.#emit(descriptor)
    this.#entries.push(entry)
    this.#open = false
  }

  /** A whole entry from one string (the small XML parts). */
  async text(name: string, content: string, options: { readonly level?: number } = {}): Promise<void> {
    const sink = await this.openEntry(name, options)
    await sink.write(Buffer.from(content, 'utf8'))
    await sink.close()
  }

  /** Writes the central directory and ends the target; resolves when the target has finished. */
  async close(): Promise<void> {
    if (this.#closed) return
    if (this.#open) throw new Error('A ZIP entry is still open.')
    this.#closed = true
    const directoryStart = this.#offset
    for (const entry of this.#entries) {
      const zip64 = entry.size > U32 || entry.compressedSize > U32 || entry.offset > U32
      const extra = zip64 ? Buffer.alloc(28) : Buffer.alloc(0)
      if (zip64) {
        extra.writeUInt16LE(0x0001, 0)
        extra.writeUInt16LE(24, 2)
        extra.writeBigUInt64LE(BigInt(entry.size), 4)
        extra.writeBigUInt64LE(BigInt(entry.compressedSize), 12)
        extra.writeBigUInt64LE(BigInt(entry.offset), 20)
      }
      const header = Buffer.alloc(46)
      header.writeUInt32LE(CENTRAL_HEADER, 0)
      header.writeUInt16LE(zip64 ? VERSION_ZIP64 : VERSION, 4)
      header.writeUInt16LE(zip64 ? VERSION_ZIP64 : VERSION, 6)
      header.writeUInt16LE(0x0808, 8)
      header.writeUInt16LE(entry.method, 10)
      header.writeUInt16LE(entry.time, 12)
      header.writeUInt16LE(entry.date, 14)
      header.writeUInt32LE(entry.crc >>> 0, 16)
      header.writeUInt32LE(zip64 ? U32 : entry.compressedSize, 20)
      header.writeUInt32LE(zip64 ? U32 : entry.size, 24)
      header.writeUInt16LE(entry.name.byteLength, 28)
      header.writeUInt16LE(extra.byteLength, 30)
      header.writeUInt32LE(zip64 ? U32 : entry.offset, 42)
      await this.#emit(header)
      await this.#emit(entry.name)
      if (zip64) await this.#emit(extra)
    }
    const directorySize = this.#offset - directoryStart
    if (this.#entries.length > U16 || directoryStart > U32 || directorySize > U32 || this.#entries.some((entry) => entry.size > U32 || entry.compressedSize > U32 || entry.offset > U32)) {
      const recordOffset = this.#offset
      const record = Buffer.alloc(56)
      record.writeUInt32LE(ZIP64_EOCD, 0)
      record.writeBigUInt64LE(44n, 4)
      record.writeUInt16LE(45, 12)
      record.writeUInt16LE(45, 14)
      record.writeBigUInt64LE(BigInt(this.#entries.length), 24)
      record.writeBigUInt64LE(BigInt(this.#entries.length), 32)
      record.writeBigUInt64LE(BigInt(directorySize), 40)
      record.writeBigUInt64LE(BigInt(directoryStart), 48)
      await this.#emit(record)
      const locator = Buffer.alloc(20)
      locator.writeUInt32LE(ZIP64_LOCATOR, 0)
      locator.writeBigUInt64LE(BigInt(recordOffset), 8)
      locator.writeUInt32LE(1, 16)
      await this.#emit(locator)
    }
    const end = Buffer.alloc(22)
    end.writeUInt32LE(EOCD, 0)
    end.writeUInt16LE(Math.min(this.#entries.length, U16), 8)
    end.writeUInt16LE(Math.min(this.#entries.length, U16), 10)
    end.writeUInt32LE(Math.min(directorySize, U32), 12)
    end.writeUInt32LE(Math.min(directoryStart, U32), 16)
    await this.#emit(end)
    await new Promise<void>((resolve, reject) => {
      if (this.#failure !== undefined) return reject(this.#failure)
      this.#out.once('error', reject)
      this.#out.end(() => resolve())
    })
  }

  /** Stops writing after a failure or a cancel; the target is destroyed, nothing more is written. */
  abort(reason?: unknown): void {
    this.#closed = true
    this.#out.destroy(reason instanceof Error ? reason : undefined)
  }
}
