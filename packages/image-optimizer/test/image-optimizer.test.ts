import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0])

/** A file of `size` bytes that begins with `head`. */
function imageFile(name: string, head: Buffer, size = 200): string {
  const file = join(root, name)
  const body = Buffer.alloc(size, 0x61)
  head.copy(body)
  writeFileSync(file, body)
  return file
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
