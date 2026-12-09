import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createWriteStream } from '@factoria-js/support/fs'
import { readFile, writeFile } from '@factoria-js/support/fs/promises'
import { PassThrough } from 'node:stream'
import { after, describe, it } from 'node:test'
import { crc32, deflateRawSync } from 'node:zlib'
import { ZipArchive, ZipFormatError, ZipLimitError } from '../src/zip/reader.ts'
import { ZipWriter } from '../src/zip/writer.ts'
import { XmlScanError, XmlScanner, decodeEntities, scanXml } from '../src/xml/scan.ts'
import { cleanup, tempFile } from './helpers.ts'

after(cleanup)

const pythonZip = (path: string): { ok: boolean; out: string } => {
  const result = spawnSync('python3', ['-c', 'import zipfile,sys,json\nz=zipfile.ZipFile(sys.argv[1])\nprint(json.dumps({"bad":z.testzip(),"names":z.namelist(),"data":{n:z.read(n).decode() for n in z.namelist()}}))', path], { encoding: 'utf8' })
  return { ok: result.status === 0, out: result.status === 0 ? result.stdout : result.stderr }
}
const python = spawnSync('python3', ['--version']).status === 0 ? false : 'python3 is not installed'

/** The archive bytes a ZipWriter produces for the entries `write` adds, with the given writer options. */
const archiveBytes = async (options: { readonly offsetBase?: number }, write: (zip: ZipWriter) => Promise<void>): Promise<Buffer> => {
  const out = new PassThrough()
  const chunks: Buffer[] = []
  out.on('data', (chunk: Buffer) => chunks.push(chunk))
  const zip = new ZipWriter(out, options)
  await write(zip)
  await zip.close()
  return Buffer.concat(chunks)
}

/** The concatenated compressed bytes of a raw entry, as the writer would store them. */
const rawBytes = async (raw: { chunks(): AsyncIterable<Uint8Array> }): Promise<Buffer> => {
  const parts: Buffer[] = []
  for await (const chunk of raw.chunks()) parts.push(Buffer.from(chunk))
  return Buffer.concat(parts)
}

/** Every offset at which `signature` occurs in `bytes`. */
const offsetsOf = (bytes: Buffer, signature: Buffer): number[] => {
  const found: number[] = []
  for (let at = bytes.indexOf(signature); at !== -1; at = bytes.indexOf(signature, at + 1)) found.push(at)
  return found
}

describe('ZipWriter / ZipArchive', () => {
  it('writes stored and deflated entries that its own reader and Python zipfile both read back', { skip: python }, async () => {
    const path = tempFile('plain.zip')
    const zip = new ZipWriter(createWriteStream(path))
    await zip.text('a.txt', 'hello', { level: 0 })
    const stored = await zip.openEntry('stored.bin', { compress: false })
    await stored.write(Buffer.from('raw bytes '))
    await stored.write(Buffer.from('in two chunks'))
    await stored.close()
    // Realistic, varied text: one repeated character compresses ~900× and is (rightly) refused as a zip bomb.
    await zip.text('naïve/ünïcode.txt', Array.from({ length: 10_000 }, (_, index) => `${(index * 2_654_435_761) >>> 0}`.padStart(10, '0')).join(''))
    await zip.close()

    await using archive = Object.assign(await ZipArchive.open(path), { async [Symbol.asyncDispose]() {} })
    assert.deepEqual(archive.entries.map((entry) => entry.name), ['a.txt', 'stored.bin', 'naïve/ünïcode.txt'])
    assert.equal(await archive.text('stored.bin'), 'raw bytes in two chunks')
    let streamed = ''
    for await (const chunk of archive.stream('naïve/ünïcode.txt')) streamed += Buffer.from(chunk).toString()
    assert.equal(streamed.length, 100_000)
    await archive.close()

    const py = pythonZip(path)
    assert.ok(py.ok, py.out)
    const parsed = JSON.parse(py.out) as { bad: string | null; names: string[]; data: Record<string, string> }
    assert.equal(parsed.bad, null, 'every CRC matches')
    assert.equal(parsed.data['stored.bin'], 'raw bytes in two chunks')
  })

  it('writes ZIP64 records when offsets pass 4 GiB (central directory, locator and end record)', async () => {
    const out = new PassThrough()
    const chunks: Buffer[] = []
    out.on('data', (chunk: Buffer) => chunks.push(chunk))
    const base = 5 * 1024 ** 3
    const zip = new ZipWriter(out, { offsetBase: base })
    await zip.text('far.txt', 'beyond four gigabytes')
    await zip.close()
    const bytes = Buffer.concat(chunks)
    const record = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x06, 0x06]))
    const locator = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x06, 0x07]))
    const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    assert.ok(record > 0 && locator > record, 'ZIP64 end record, then its locator')
    // The central header points at the entry with 0xffffffff and carries the real offset in the ZIP64 extra.
    assert.equal(bytes.readUInt32LE(central + 42), 0xffffffff)
    assert.equal(bytes.readUInt16LE(central + 46 + bytes.readUInt16LE(central + 28)), 0x0001)
    assert.equal(Number(bytes.readBigUInt64LE(central + 46 + bytes.readUInt16LE(central + 28) + 20)), base)
    assert.equal(Number(bytes.readBigUInt64LE(record + 48)), base + central, 'the end record holds the real directory offset')
  })

  it('declares ZIP version 2.0 in local and central headers, and 4.5 only for an entry that needs ZIP64', async () => {
    const LOCAL = Buffer.from([0x50, 0x4b, 0x03, 0x04])
    const CENTRAL = Buffer.from([0x50, 0x4b, 0x01, 0x02])

    const plain = await archiveBytes({}, async (zip) => {
      await zip.text('a.txt', 'hello')
      const stored = await zip.openEntry('b.bin', { compress: false })
      await stored.write(Buffer.from('raw'))
      await stored.close()
    })
    const locals = offsetsOf(plain, LOCAL)
    const centrals = offsetsOf(plain, CENTRAL)
    assert.equal(locals.length, 2)
    assert.equal(centrals.length, 2)
    const versions = [
      ...locals.map((at) => plain.readUInt16LE(at + 4)),
      ...centrals.flatMap((at) => [plain.readUInt16LE(at + 4), plain.readUInt16LE(at + 6)]),
    ]
    assert.deepEqual([...new Set(versions)], [20])

    const far = await archiveBytes({ offsetBase: 5 * 1024 ** 3 }, (zip) => zip.text('far.txt', 'beyond four gigabytes'))
    const farLocal = far.indexOf(LOCAL)
    const farCentral = far.indexOf(CENTRAL)
    assert.equal(far.readUInt16LE(farLocal + 4), 20, 'the local header of an entry under 4 GiB')
    assert.equal(far.readUInt16LE(farCentral + 4), 45, 'the central header version made by, for a ZIP64 entry')
    assert.equal(far.readUInt16LE(farCentral + 6), 45, 'the central header version needed, for a ZIP64 entry')
  })

  it('reads a ZIP64 archive: entry sizes and offsets from the extra field, the directory from the ZIP64 end record', async () => {
    // Built by hand so the reader is tested against the format, not against its own writer.
    const name = Buffer.from('big.txt')
    const body = Buffer.from('zip64 body')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(45, 4)
    local.writeUInt16LE(name.length, 26)
    const extra = Buffer.alloc(28)
    extra.writeUInt16LE(0x0001, 0)
    extra.writeUInt16LE(24, 2)
    extra.writeBigUInt64LE(BigInt(body.length), 4)
    extra.writeBigUInt64LE(BigInt(body.length), 12)
    extra.writeBigUInt64LE(0n, 20)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(45, 4)
    central.writeUInt16LE(45, 6)
    central.writeUInt32LE(0xffffffff, 20)
    central.writeUInt32LE(0xffffffff, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(extra.length, 30)
    central.writeUInt32LE(0xffffffff, 42)
    const directoryOffset = local.length + name.length + body.length
    const directory = Buffer.concat([central, name, extra])
    const record = Buffer.alloc(56)
    record.writeUInt32LE(0x06064b50, 0)
    record.writeBigUInt64LE(44n, 4)
    record.writeBigUInt64LE(1n, 24)
    record.writeBigUInt64LE(1n, 32)
    record.writeBigUInt64LE(BigInt(directory.length), 40)
    record.writeBigUInt64LE(BigInt(directoryOffset), 48)
    const locator = Buffer.alloc(20)
    locator.writeUInt32LE(0x07064b50, 0)
    locator.writeBigUInt64LE(BigInt(directoryOffset + directory.length), 8)
    locator.writeUInt32LE(1, 16)
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(0xffff, 8)
    end.writeUInt16LE(0xffff, 10)
    end.writeUInt32LE(0xffffffff, 12)
    end.writeUInt32LE(0xffffffff, 16)
    const path = tempFile('zip64.zip')
    await writeFile(path, Buffer.concat([local, name, body, directory, record, locator, end]))
    const archive = await ZipArchive.open(path)
    try {
      assert.deepEqual(archive.entries.map((entry) => [entry.name, entry.size, entry.offset]), [['big.txt', body.length, 0]])
      assert.equal(await archive.text('big.txt'), 'zip64 body')
    } finally {
      await archive.close()
    }
  })

  it('refuses archives that are not ZIP, too many entries, and a lying size header', async () => {
    const notZip = tempFile('not.zip')
    await writeFile(notZip, 'plain text, no end record')
    await assert.rejects(ZipArchive.open(notZip), ZipFormatError)

    const many = tempFile('many.zip')
    const zip = new ZipWriter(createWriteStream(many))
    for (let index = 0; index < 5; index++) await zip.text(`f${index}`, 'x')
    await zip.close()
    await assert.rejects(ZipArchive.open(many, { maxEntries: 4 }), (error: unknown) => error instanceof ZipLimitError && error.limit === 'maxEntries')

    // An entry whose header claims 10 bytes but inflates to 1 MiB: maxOutputLength stops it.
    const liar = tempFile('liar.zip')
    const writer = new ZipWriter(createWriteStream(liar))
    await writer.text('x', 'y'.repeat(1024 * 1024))
    await writer.close()
    const bytes = await readFile(liar)
    const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    bytes.writeUInt32LE(10, central + 24)
    await writeFile(liar, bytes)
    const archive = await ZipArchive.open(liar, { maxRatio: 1e9 })
    try {
      await assert.rejects(archive.bytes('x'))
    } finally {
      await archive.close()
    }
  })

  it('a missing entry and a damaged local header are format errors, not crashes', async () => {
    const path = tempFile('damaged.zip')
    const zip = new ZipWriter(createWriteStream(path))
    await zip.text('only.txt', 'x')
    await zip.close()
    const archive = await ZipArchive.open(path)
    try {
      await assert.rejects(archive.text('missing.txt'), ZipFormatError)
    } finally {
      await archive.close()
    }
    const bytes = await readFile(path)
    bytes.writeUInt32LE(0, 0) // break the local header signature
    await writeFile(path, bytes)
    const broken = await ZipArchive.open(path)
    try {
      await assert.rejects(broken.text('only.txt'), ZipFormatError)
    } finally {
      await broken.close()
    }
    assert.ok(deflateRawSync('x').length > 0)
  })

  it('copies a compressed entry byte for byte, without inflating or deflating it', async () => {
    const sourcePath = tempFile('copy-source.zip')
    const source = new ZipWriter(createWriteStream(sourcePath))
    // Level 1 on purpose: a copy that inflated and deflated again at the default level would not be byte-identical.
    await source.text('deflated.txt', Array.from({ length: 10_000 }, (_, index) => `${(index * 2_654_435_761) >>> 0}`.padStart(10, '0')).join(''), { level: 1 })
    const stored = await source.openEntry('stored.bin', { compress: false })
    await stored.write(Buffer.from('raw bytes '))
    await stored.write(Buffer.from('in two chunks'))
    await stored.close()
    await source.close()

    const targetPath = tempFile('copy-target.zip')
    const target = new ZipWriter(createWriteStream(targetPath))
    const input = await ZipArchive.open(sourcePath)
    try {
      await target.copyEntry('deflated.txt', await input.raw('deflated.txt'))
      await target.copyEntry('renamed/stored.bin', await input.raw('stored.bin'))
      await target.text('new.txt', 'added')
      await target.close()
    } finally {
      await input.close()
    }

    const reading = await ZipArchive.open(sourcePath)
    const copied = await ZipArchive.open(targetPath)
    try {
      assert.deepEqual(copied.entries.map((entry) => entry.name), ['deflated.txt', 'renamed/stored.bin', 'new.txt'])
      assert.equal(await copied.text('deflated.txt'), await reading.text('deflated.txt'))
      assert.equal(await copied.text('renamed/stored.bin'), 'raw bytes in two chunks')
      for (const [from, to] of [['deflated.txt', 'deflated.txt'], ['stored.bin', 'renamed/stored.bin']] as const) {
        const before = reading.entries.find((entry) => entry.name === from)
        const copy = copied.entries.find((entry) => entry.name === to)
        assert.ok(before !== undefined && copy !== undefined, `${from} and ${to} are both in the archives`)
        assert.equal(copy.method, before.method)
        assert.equal(copy.crc, before.crc)
        assert.equal(copy.size, before.size)
        assert.equal(copy.compressedSize, before.compressedSize)
        assert.deepEqual(await rawBytes(await copied.raw(to)), await rawBytes(await reading.raw(from)))
      }
    } finally {
      await reading.close()
      await copied.close()
    }
  })

  it('a copied deflated entry is read by Python zipfile with matching CRCs', { skip: python }, async () => {
    const sourcePath = tempFile('py-source.zip')
    const source = new ZipWriter(createWriteStream(sourcePath))
    await source.text('deflated.txt', Array.from({ length: 10_000 }, (_, index) => `${(index * 2_654_435_761) >>> 0}`.padStart(10, '0')).join(''), { level: 1 })
    await source.close()
    const targetPath = tempFile('py-target.zip')
    const target = new ZipWriter(createWriteStream(targetPath))
    const input = await ZipArchive.open(sourcePath)
    try {
      await target.copyEntry('deflated.txt', await input.raw('deflated.txt'))
      await target.close()
    } finally {
      await input.close()
    }
    const py = pythonZip(targetPath)
    assert.ok(py.ok, py.out)
    const parsed = JSON.parse(py.out) as { bad: string | null; data: Record<string, string> }
    assert.equal(parsed.bad, null, 'every CRC matches')
    assert.equal(parsed.data['deflated.txt']?.length, 100_000)
  })

  it('ZipEntry.crc is the CRC-32 of the uncompressed content', async () => {
    const path = tempFile('crc.zip')
    const zip = new ZipWriter(createWriteStream(path))
    await zip.text('a.txt', 'hello')
    await zip.close()
    const archive = await ZipArchive.open(path)
    try {
      const [entry] = archive.entries
      assert.ok(entry !== undefined, 'the archive holds a.txt')
      assert.equal(entry.crc >>> 0, crc32(Buffer.from('hello')) >>> 0)
    } finally {
      await archive.close()
    }
  })

  it('the read limits do not apply to a raw copy', async () => {
    const sourcePath = tempFile('bomb-source.zip')
    const source = new ZipWriter(createWriteStream(sourcePath))
    await source.text('bomb.txt', 'a'.repeat(1_000_000))
    await source.close()
    const input = await ZipArchive.open(sourcePath)
    try {
      await assert.rejects(input.text('bomb.txt'), (error: unknown) => error instanceof ZipLimitError && error.limit === 'maxRatio')
      const targetPath = tempFile('bomb-target.zip')
      const target = new ZipWriter(createWriteStream(targetPath))
      await target.copyEntry('bomb.txt', await input.raw('bomb.txt'))
      await target.close()
      const copied = await ZipArchive.open(targetPath, { maxRatio: 1_000_000 })
      try {
        assert.equal((await copied.text('bomb.txt')).length, 1_000_000)
      } finally {
        await copied.close()
      }
    } finally {
      await input.close()
    }
  })

  it('copyEntry refuses bytes that do not add up to the declared compressed size', async () => {
    const path = tempFile('short-copy.zip')
    const zip = new ZipWriter(createWriteStream(path))
    try {
      await assert.rejects(
        zip.copyEntry('x.bin', { method: 0, crc: 0, size: 10, compressedSize: 10, async *chunks() { yield new Uint8Array(4) } }),
        (error: unknown) => error instanceof Error && error.message.includes('were expected'),
      )
    } finally {
      zip.abort()
    }
  })

  it('raw() refuses an unsupported compression method and an encrypted entry', async () => {
    const path = tempFile('flags.zip')
    const zip = new ZipWriter(createWriteStream(path))
    await zip.text('only.txt', 'x')
    await zip.close()
    const original = await readFile(path)

    const unsupported = Buffer.from(original)
    unsupported.writeUInt16LE(99, unsupported.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 10)
    const methodPath = tempFile('method.zip')
    await writeFile(methodPath, unsupported)
    const methodArchive = await ZipArchive.open(methodPath)
    try {
      await assert.rejects(methodArchive.raw('only.txt'), (error: unknown) => error instanceof ZipFormatError && error.message.includes('compression method 99'))
    } finally {
      await methodArchive.close()
    }

    const encrypted = Buffer.from(original)
    encrypted.writeUInt16LE(encrypted.readUInt16LE(6) | 1, 6)
    const encryptedPath = tempFile('encrypted.zip')
    await writeFile(encryptedPath, encrypted)
    const encryptedArchive = await ZipArchive.open(encryptedPath)
    try {
      await assert.rejects(encryptedArchive.raw('only.txt'), (error: unknown) => error instanceof ZipFormatError && error.message.includes('encrypted'))
    } finally {
      await encryptedArchive.close()
    }
  })
})

/** Scanner events for `xml` fed in `chunk`-sized pieces, with adjacent text joined. */
function collect(xml: string, chunk = 3): string[] {
  const events: string[] = []
  const scanner = new XmlScanner({
    open: (name, attributes, selfClosing) => events.push(`<${name}${Object.entries(attributes).map(([key, value]) => ` ${key}=${value}`).join('')}${selfClosing ? '/' : ''}>`),
    close: (name) => events.push(`</${name}>`),
    text: (text) => events.push(text),
  })
  for (let at = 0; at < xml.length; at += chunk) scanner.write(xml.slice(at, at + chunk))
  scanner.end()
  // Text may arrive split across chunks; join adjacent text events so the assertion is about content.
  return events.reduce<string[]>((joined, event) => {
    const last = joined.at(-1)
    if (!event.startsWith('<') && last !== undefined && !last.startsWith('<')) joined[joined.length - 1] = last + event
    else joined.push(event)
    return joined
  }, [])
}

describe('XmlScanner', () => {
  it('gives the same events whatever the chunk size, with entities, CDATA, comments and prefixes', () => {
    const xml = '<?xml version="1.0"?><!-- note --><x:row r="1" t=\'a>b\'><c>A &amp; B &#x41;&#66;</c><v/><t><![CDATA[<raw>]]></t></x:row>'
    const expected = ['<row r=1 t=a>b>', '<c>', 'A & B AB', '</c>', '<v/>', '</v>', '<t>', '<raw>', '</t>', '</row>']
    for (const size of [1, 2, 3, 7, 64, 4096]) assert.deepEqual(collect(xml, size), expected, `chunk ${size}`)
  })

  it('refuses a DOCTYPE and a document cut inside a tag', () => {
    assert.throws(() => scanXml('<!DOCTYPE x [<!ENTITY a "b">]><x>&a;</x>', { open() {}, close() {}, text() {} }), XmlScanError)
    assert.throws(() => scanXml('<row r="1"', { open() {}, close() {}, text() {} }), XmlScanError)
    assert.equal(decodeEntities('&unknown; &#x110000; &lt;'), '&unknown;  <')
  })
})
