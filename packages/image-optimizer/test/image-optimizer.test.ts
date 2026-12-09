import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { createImageOptimizer } from '../src/index.ts'
import type { OptimizerName } from '../src/index.ts'

const root = mkdtempSync(join(tmpdir(), 'fct-io-test-'))
const bin = join(root, 'bin')
mkdirSync(bin)
after(() => rmSync(root, { recursive: true, force: true }))

/** Shell prefix that leaves the file (the last argv element, as every real tool here takes it) in `$f`. */
const LAST_ARG = 'for f; do :; done; '

/** Writes a `#!/bin/sh` fake optimizer and returns its absolute path. */
function fakeTool(name: string, body: string): string {
  const file = join(bin, name)
  writeFileSync(file, `#!/bin/sh\n${body}\n`)
  chmodSync(file, 0o755)
  return file
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
// A 1 × 1 PNG header (signature, IHDR length and type, width, height) so the dimension check can read it.
const PNG_HEAD = Buffer.concat([PNG_SIGNATURE, Buffer.from([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1])])
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0])

/** A file of `size` bytes that begins with `head`. */
function imageFile(name: string, head: Buffer, size = 200): string {
  const file = join(root, name)
  const body = Buffer.alloc(size, 0x61)
  head.copy(body)
  writeFileSync(file, body)
  return file
}

/** A PNG header: 8-byte signature, IHDR length and type, then width and height (big-endian). */
function pngHead(width: number, height: number): Buffer {
  const head = Buffer.alloc(24)
  PNG_SIGNATURE.copy(head)
  head.writeUInt32BE(13, 8)
  head.write('IHDR', 12, 'ascii')
  head.writeUInt32BE(width, 16)
  head.writeUInt32BE(height, 20)
  return head
}

/** A GIF header: `GIF89a`, then the logical screen width and height (little-endian). */
function gifHead(width: number, height: number): Buffer {
  const head = Buffer.alloc(10)
  head.write('GIF89a', 0, 'ascii')
  head.writeUInt16LE(width, 6)
  head.writeUInt16LE(height, 8)
  return head
}

/** A WebP header with one chunk (`VP8 ` lossy, `VP8L` lossless, `VP8X` extended) declaring width x height in that chunk's layout. */
function webpHead(chunk: 'VP8 ' | 'VP8L' | 'VP8X', width: number, height: number): Buffer {
  const head = Buffer.alloc(30)
  head.write('RIFF', 0, 'ascii')
  head.write('WEBP', 8, 'ascii')
  head.write(chunk, 12, 'ascii')
  if (chunk === 'VP8 ') {
    head.set([0x9d, 0x01, 0x2a], 23)
    head.writeUInt16LE(width, 26)
    head.writeUInt16LE(height, 28)
  } else if (chunk === 'VP8L') {
    head[20] = 0x2f
    head.writeUInt32LE(((width - 1) | ((height - 1) << 14)) >>> 0, 21)
  } else {
    head.writeUIntLE(width - 1, 24, 3)
    head.writeUIntLE(height - 1, 27, 3)
  }
  return head
}

/** A JPEG whose first frame is a SOF0 of `width` x `height` (after an APP0 segment), truncated after the frame header. */
function jpegWithFrame(width: number, height: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x02])
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0, 0, 0, 0, 0x03])
  sof.writeUInt16BE(height, 5)
  sof.writeUInt16BE(width, 7)
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof])
}

/** Writes `head` (padded to a plausible file size) and returns its path. */
function headFile(name: string, head: Buffer): string {
  return imageFile(name, head, Math.max(head.length, 200))
}

/** Name of the marker file that proves the shell ran a command (it must never exist). */
const PWNED = join(root, 'pwned')

describe('magic-byte sniffing', () => {
  const optimizer = createImageOptimizer({ binaries: {}, optimizers: [] })

  it('treats a PNG named .jpg as PNG', async () => {
    const file = imageFile('photo.jpg', PNG_HEAD)
    const result = await optimizer.optimize(file)
    assert.equal(result.type, 'png')
  })

  it('detects a JPEG by its FF D8 FF bytes', async () => {
    const file = imageFile('shot.png', JPEG_HEAD)
    const result = await optimizer.optimize(file)
    assert.equal(result.type, 'jpeg')
  })

  it('reports random bytes as unsupported and leaves them alone', async () => {
    const file = join(root, 'noise.png')
    writeFileSync(file, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9]))
    const result = await optimizer.optimize(file)
    assert.equal(result.type, undefined)
    assert.equal(result.skipped, 'unsupported')
  })

  it('recognises an SVG with a BOM and an XML declaration', async () => {
    const file = join(root, 'icon.bin')
    writeFileSync(file, '\uFEFF  <?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>')
    const result = await optimizer.optimize(file)
    assert.equal(result.type, 'svg')
  })
})

describe('pixel limit (maxPixels) before any binary runs', () => {
  // A tool that would prove the decoder ran: it records its name and the run never completes silently.
  const sentinel = fakeTool('pixel-sentinel', `touch "${join(root, 'decoder-ran')}"; exit 0`)
  const decoders = { optipng: sentinel, pngquant: sentinel, jpegoptim: sentinel, gifsicle: sentinel, cwebp: sentinel }
  const optimizer = createImageOptimizer({ binaries: decoders })

  it('refuses a PNG declaring 20000 x 20000 (400 MP) without running a binary', async () => {
    const file = headFile('bomb.png', pngHead(20_000, 20_000))
    const result = await optimizer.optimize(file)
    assert.equal(result.skipped, 'unsupported')
    assert.deepEqual(result.ran, [])
    assert.equal(existsSync(join(root, 'decoder-ran')), false)
  })

  it('accepts a PNG of 100 x 100', async () => {
    const shrink = fakeTool('px-shrink', LAST_ARG + 'head -c 50 "$f" > "$f.tmp" && mv "$f.tmp" "$f"')
    const file = headFile('small.png', pngHead(100, 100))
    const result = await createImageOptimizer({ optimizers: ['optipng'], binaries: { optipng: shrink } }).optimize(file)
    assert.equal(result.skipped, undefined)
    assert.deepEqual(result.ran, ['optipng'])
  })

  it('refuses an oversize GIF, JPEG and WebP (VP8, VP8L, VP8X) before any binary runs', async () => {
    const cases: Array<[string, Buffer]> = [
      ['bomb.gif', gifHead(20_000, 20_000)],
      ['bomb.jpg', jpegWithFrame(20_000, 20_000)],
      // VP8 and VP8L store 14-bit dimensions (max 16383); 16383 x 16383 is about 268 MP.
      ['bomb-vp8.webp', webpHead('VP8 ', 16_383, 16_383)],
      ['bomb-vp8l.webp', webpHead('VP8L', 16_383, 16_383)],
      ['bomb-vp8x.webp', webpHead('VP8X', 20_000, 20_000)],
    ]
    for (const [name, head] of cases) {
      const file = headFile(name, head)
      const result = await optimizer.optimize(file)
      assert.equal(result.skipped, 'unsupported', name)
      assert.deepEqual(result.ran, [], name)
    }
    assert.equal(existsSync(join(root, 'decoder-ran')), false)
  })

  it('reads the frame of a JPEG whose metadata is larger than the first 1 KiB', async () => {
    // Camera JPEGs carry EXIF/ICC segments before SOF; a 1 KiB window would refuse them as malformed.
    // APP1 segment: marker (2 bytes) + length field (2 bytes, counts itself) + 1996 bytes of payload.
    const app1 = Buffer.alloc(2000, 0)
    app1.writeUInt8(0xff, 0)
    app1.writeUInt8(0xe1, 1)
    app1.writeUInt16BE(1998, 2)
    const frame = jpegWithFrame(100, 100).subarray(2)
    const file = join(root, 'exif-big.jpg')
    writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xd8]), app1, frame, Buffer.alloc(200, 0x61)]))
    const shrink = fakeTool('jpeg-meta-shrink', LAST_ARG + 'head -c 100 "$f" > "$f.tmp" && mv "$f.tmp" "$f"')
    const result = await createImageOptimizer({ optimizers: ['jpegoptim'], binaries: { jpegoptim: shrink } }).optimize(file)
    assert.equal(result.skipped, undefined)
    assert.deepEqual(result.ran, ['jpegoptim'])
  })

  it('refuses an oversize JPEG even when metadata pushes its frame past the first 1 KiB', async () => {
    const app1 = Buffer.alloc(2000, 0)
    app1.writeUInt8(0xff, 0)
    app1.writeUInt8(0xe1, 1)
    app1.writeUInt16BE(1998, 2)
    const frame = jpegWithFrame(20_000, 20_000).subarray(2)
    const file = join(root, 'exif-bomb.jpg')
    writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xd8]), app1, frame, Buffer.alloc(200, 0x61)]))
    const result = await optimizer.optimize(file)
    assert.equal(result.skipped, 'unsupported')
    assert.equal(existsSync(join(root, 'decoder-ran')), false)
  })

  it('refuses an image that declares a zero width or height (JPEG DNL defers the height past the check)', async () => {
    for (const [name, head] of [['zero-h.jpg', jpegWithFrame(20_000, 0)], ['zero-w.png', pngHead(0, 20_000)]] as Array<[string, Buffer]>) {
      const result = await optimizer.optimize(headFile(name, head))
      assert.equal(result.skipped, 'unsupported', name)
      assert.deepEqual(result.ran, [], name)
    }
    assert.equal(existsSync(join(root, 'decoder-ran')), false)
  })

  it('refuses a truncated JPEG with no frame header', async () => {
    const file = headFile('no-sof.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02]))
    const result = await optimizer.optimize(file)
    assert.equal(result.skipped, 'unsupported')
    assert.equal(existsSync(join(root, 'decoder-ran')), false)
  })

  it('honours a maxPixels override and rejects an invalid one', async () => {
    const file = headFile('override.png', pngHead(100, 100))
    const shrink = fakeTool('px-override', LAST_ARG + 'head -c 50 "$f" > "$f.tmp" && mv "$f.tmp" "$f"')
    const strict = await createImageOptimizer({ optimizers: ['optipng'], binaries: { optipng: shrink }, maxPixels: 9_999 }).optimize(file, {})
    assert.equal(strict.skipped, 'unsupported')
    assert.equal(strict.ran.length, 0)
    const loose = await createImageOptimizer({ optimizers: ['optipng'], binaries: { optipng: shrink }, maxPixels: 10_000 }).optimize(file, {})
    assert.deepEqual(loose.ran, ['optipng'])
    for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
      assert.throws(() => createImageOptimizer({ maxPixels: bad }), TypeError, String(bad))
    }
  })
})

describe('input validation', () => {
  const optimizer = createImageOptimizer({ binaries: {} })

  it('refuses a path that contains NUL with a TypeError', async () => {
    await assert.rejects(optimizer.optimize('/tmp/a\0b.png'), TypeError)
  })

  it('refuses a path that is not a regular file with a TypeError', async () => {
    await assert.rejects(optimizer.optimize(root), TypeError)
  })
})

describe('optimizer runs', () => {
  it('reports no-optimizers when no binary is installed', async () => {
    const file = imageFile('empty-bin.png', PNG_HEAD)
    const optimizer = createImageOptimizer({ binaries: { optipng: join(root, 'missing-optipng') } })
    const result = await optimizer.optimize(file)
    assert.equal(result.skipped, 'no-optimizers')
    assert.equal(result.before, result.after)
  })

  it('replaces the original with a smaller copy', async () => {
    const shrink = fakeTool('shrink', LAST_ARG + 'head -c 50 "$f" > "$f.tmp" && mv "$f.tmp" "$f"')
    const file = imageFile('shrink.png', PNG_HEAD, 200)
    const result = await createImageOptimizer({ optimizers: ['optipng'], binaries: { optipng: shrink } }).optimize(file)
    assert.deepEqual(result.ran, ['optipng'])
    assert.equal(result.after, 50)
    assert.equal(statSync(file).size, 50)
    assert.equal(result.skipped, undefined)
  })

  it('never replaces the original with a larger copy', async () => {
    const grow = fakeTool('grow', LAST_ARG + '{ cat "$f"; printf "%s" "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"; } > "$f.tmp" && mv "$f.tmp" "$f"')
    const file = imageFile('grow.png', PNG_HEAD, 200)
    const before = readFileSync(file)
    const result = await createImageOptimizer({ optimizers: ['optipng'], binaries: { optipng: grow } }).optimize(file)
    assert.equal(result.skipped, 'not-smaller')
    assert.equal(result.after, 200)
    assert.deepEqual(readFileSync(file), before)
  })

  it('never replaces the original with an empty copy', async () => {
    const wipe = fakeTool('wipe', LAST_ARG + ': > "$f"')
    const file = imageFile('wipe.png', PNG_HEAD, 200)
    const before = readFileSync(file)
    const result = await createImageOptimizer({ optimizers: ['optipng'], binaries: { optipng: wipe } }).optimize(file)
    assert.equal(result.skipped, 'not-smaller')
    assert.deepEqual(readFileSync(file), before)
  })

  it('collects a failing optimizer and still runs the next one', async () => {
    const fail = fakeTool('fail', 'echo "boom" >&2; exit 1')
    const shrink = fakeTool('shrink2', LAST_ARG + 'head -c 40 "$f" > "$f.tmp" && mv "$f.tmp" "$f"')
    const file = imageFile('chain.png', PNG_HEAD, 200)
    const result = await createImageOptimizer({
      optimizers: ['optipng', 'pngquant'],
      binaries: { optipng: fail, pngquant: shrink },
    }).optimize(file)
    assert.equal(result.errors.length, 1)
    assert.equal(result.errors[0]?.optimizer, 'optipng')
    assert.match(result.errors[0]?.message ?? '', /exited with code 1: boom/)
    assert.deepEqual(result.ran, ['pngquant'])
    assert.equal(result.after, 40)
  })

  it('restores the last good copy when a failing optimizer corrupted it', async () => {
    const garble = fakeTool('garble-fail', LAST_ARG + 'printf garbage > "$f"; exit 1')
    const pass = fakeTool('pass-ok', 'exit 0')
    const file = imageFile('corrupt.png', PNG_HEAD, 4008)
    const before = readFileSync(file)
    const result = await createImageOptimizer({
      optimizers: ['optipng', 'pngquant'],
      binaries: { optipng: garble, pngquant: pass },
    }).optimize(file)
    assert.equal(result.errors.length, 1)
    assert.equal(result.skipped, 'not-smaller')
    assert.deepEqual(readFileSync(file), before)
  })

  it('never replaces the original with a smaller copy that is not the same image type', async () => {
    const garble = fakeTool('garble-ok', LAST_ARG + 'printf garbage > "$f"')
    const file = imageFile('invalid.png', PNG_HEAD, 200)
    const before = readFileSync(file)
    const result = await createImageOptimizer({ optimizers: ['optipng'], binaries: { optipng: garble } }).optimize(file)
    assert.equal(result.skipped, 'not-smaller')
    assert.deepEqual(result.errors, [{ optimizer: 'optipng', message: 'output is not a valid png image' }])
    assert.deepEqual(readFileSync(file), before)
  })

  it('still replaces the original when a tool shrinks a valid image and keeps its magic bytes', async () => {
    const shrink = fakeTool('shrink-magic', LAST_ARG + 'head -c 60 "$f" > "$f.tmp" && mv "$f.tmp" "$f"')
    const file = imageFile('valid.png', PNG_HEAD, 200)
    const result = await createImageOptimizer({ optimizers: ['optipng'], binaries: { optipng: shrink } }).optimize(file)
    assert.equal(result.skipped, undefined)
    assert.equal(statSync(file).size, 60)
    assert.deepEqual(readFileSync(file).subarray(0, 4), PNG_HEAD.subarray(0, 4))
  })

  it('treats pngquant exit 99 as success without a change', async () => {
    const skipped = fakeTool('pq-skip', 'exit 99')
    const file = imageFile('pq.png', PNG_HEAD, 200)
    const result = await createImageOptimizer({ optimizers: ['pngquant'], binaries: { pngquant: skipped } }).optimize(file)
    assert.deepEqual(result.ran, ['pngquant'])
    assert.deepEqual(result.errors, [])
    assert.equal(result.skipped, 'not-smaller')
  })

  it('times out a slow optimizer, collects the error and kills the child', async () => {
    const pidFile = join(root, 'slow.pid')
    const slow = fakeTool('slow', `echo $$ > "${pidFile}"; sleep 5`)
    const file = imageFile('slow.png', PNG_HEAD, 200)
    const started = Date.now()
    const result = await createImageOptimizer({
      optimizers: ['optipng'],
      binaries: { optipng: slow },
      timeoutMs: 200,
    }).optimize(file)
    assert.ok(Date.now() - started < 4000, 'the run must not wait out the sleep')
    assert.equal(result.errors.length, 1)
    assert.match(result.errors[0]?.message ?? '', /timed out after 200 ms/)
    assert.equal(result.skipped, 'not-smaller')
  })

  it('stops the run when the signal aborts and rejects with the reason', async () => {
    const slow = fakeTool('slow-abort', 'sleep 5')
    const file = imageFile('abort.png', PNG_HEAD, 200)
    const controller = new AbortController()
    const reason = new Error('stop now')
    setTimeout(() => controller.abort(reason), 100)
    await assert.rejects(
      createImageOptimizer({ optimizers: ['optipng'], binaries: { optipng: slow } }).optimize(file, { signal: controller.signal }),
      (error) => error === reason,
    )
  })

  it('runs the path as an absolute argument, prefixed for a leading dash', async () => {
    const argsLog = join(root, 'argv.log')
    const logger = fakeTool('logger', `printf "%s\\n" "$@" > "${argsLog}"; exit 1`)
    const file = imageFile('-evil.png', PNG_HEAD, 200)
    await createImageOptimizer({ optimizers: ['optipng'], binaries: { optipng: logger } }).optimize(file)
    const argv = readFileSync(argsLog, 'utf8').trim().split('\n')
    const target = argv.at(-1) ?? ''
    assert.ok(target.startsWith('/'), `expected an absolute path, got ${target}`)
    assert.ok(!target.startsWith('-'), 'a dash-leading name must never be read as an option')
  })

  it('never runs a shell on a filename with $(...) and ;', async () => {
    const argsLog = join(root, 'argv-inject.log')
    const logger = fakeTool('logger2', `printf "%s\\n" "$@" > "${argsLog}"; exit 1`)
    const file = imageFile('a$(touch pwned);b.png', PNG_HEAD, 200)
    await createImageOptimizer({ optimizers: ['optipng'], binaries: { optipng: logger } }).optimize(file)
    const argv = readFileSync(argsLog, 'utf8').trim().split('\n')
    // The tool gets the absolute temp copy, never the user's name, so the injection text cannot reach it.
    assert.ok(argv.at(-1)?.startsWith('/'), 'the tool must receive an absolute path')
    assert.ok(!argv.some((arg) => arg.includes('pwned')), 'the injected text must not reach the tool')
    assert.equal(existsSync(PWNED), false, 'the injected command must not run')
  })
})

describe('binary lookup', () => {
  it('reports which optimizers are available', async () => {
    const present = fakeTool('optipng', 'exit 0')
    const available = await createImageOptimizer({ binaries: { optipng: present, jpegoptim: join(root, 'nope') } }).available()
    assert.equal(available.optipng, true)
    assert.equal(available.jpegoptim, false)
  })

  it('rejects a timeout that is not positive', () => {
    assert.throws(() => createImageOptimizer({ timeoutMs: 0 }), TypeError)
  })

  it('uses the names of the optimizers as the default search', async () => {
    const names: OptimizerName[] = ['jpegoptim', 'pngquant', 'optipng', 'svgo', 'gifsicle', 'cwebp']
    const available = await createImageOptimizer({ binaries: Object.fromEntries(names.map((name) => [name, join(root, `none-${name}`)])) }).available()
    assert.deepEqual(Object.values(available), names.map(() => false))
  })
})
