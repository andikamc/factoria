import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { displayFilename, parseMultipart } from '../src/index.ts'
import type { MultipartOptions, MultipartPart } from '../src/index.ts'
import { createTestServer, readJson } from './helpers.ts'

const encoder = new TextEncoder()
const BOUNDARY = '----factoria-test-boundary'

/** A body delivered in chunks of `size` bytes (1 = byte by byte). */
function chunked(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) return controller.close()
      controller.enqueue(bytes.slice(offset, offset + size))
      offset += size
    },
  })
}

function requestOf(body: Uint8Array | ReadableStream<Uint8Array>, contentType = `multipart/form-data; boundary=${BOUNDARY}`): Request {
  const stream = body instanceof Uint8Array ? chunked(body, 64 * 1024) : body
  return new Request('http://localhost/', { method: 'POST', headers: { 'content-type': contentType }, body: stream, duplex: 'half' } as RequestInit)
}

/** Collects every part; file bytes are read so later parts can be reached. */
async function collect(request: Request, options?: MultipartOptions): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = []
  for await (const part of parseMultipart(request, options)) out.push(await describePart(part))
  return out
}

async function describePart(part: MultipartPart): Promise<Record<string, unknown>> {
  if (part.kind === 'field') return { kind: 'field', name: part.name, value: part.value }
  const bytes = new Uint8Array(await new Response(part.stream).arrayBuffer())
  return { kind: 'file', name: part.name, filename: part.filename, type: part.type, text: new TextDecoder().decode(bytes) }
}

/** The display filename the parser yields for one file part with these disposition parameters. */
const filenameOf = async (disposition: string): Promise<unknown> => (await collect(requestOf(filePartBody(disposition))))[0]?.filename

/** An over-size multipart file: FCT_E043 (413), with the field and limit in meta. */
async function rejectsE043(promise: Promise<unknown>): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(isFactoriaError(error), `expected a FactoriaError, got ${String(error)}`)
    assert.equal(error.code, 'FCT_E043')
    assert.equal(error.status, 413)
    assert.equal(error.meta.maxFileSize, 4)
    return true
  })
}

async function rejectsE124(promise: Promise<unknown>, reason?: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(isFactoriaError(error), `expected a FactoriaError, got ${String(error)}`)
    assert.equal(error.code, 'FCT_E124')
    assert.equal(error.status, 400)
    if (reason !== undefined) assert.match(String(error.meta.reason), reason)
    return true
  })
}

const raw = (text: string): Uint8Array => encoder.encode(text)

/** One field `a=1` framed by `boundary`, with optional padding after the first boundary line. */
const oneFieldBody = (boundary: string, padding = ''): Uint8Array =>
  raw(`--${boundary}${padding}\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--${boundary}--\r\n`)

/** One file part with the given Content-Disposition parameters after `name="f"`. */
const filePartBody = (disposition: string): Uint8Array =>
  raw(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="f"; ${disposition}\r\n\r\nx\r\n--${BOUNDARY}--`)

/** A body whose file content contains near-boundary bytes, so a split delimiter is a real risk. */
const TRICKY = raw(
  [
    'preamble is ignored',
    `--${BOUNDARY}`,
    'Content-Disposition: form-data; name="title"',
    '',
    'line one\r\nline two',
    `--${BOUNDARY}`,
    'Content-Disposition: form-data; name="doc"; filename="report.txt"',
    'Content-Type: Text/Plain',
    '',
    `almost\r\n--${BOUNDARY.slice(0, 10)} but not the boundary\r\n-\r\n--`,
    `--${BOUNDARY}--`,
    'epilogue is ignored',
  ].join('\r\n'),
)

const TRICKY_PARTS = [
  { kind: 'field', name: 'title', value: 'line one\r\nline two' },
  { kind: 'file', name: 'doc', filename: 'report.txt', type: 'text/plain', text: `almost\r\n--${BOUNDARY.slice(0, 10)} but not the boundary\r\n-\r\n--` },
]

describe('parseMultipart', () => {
  it('parses a browser FormData body: fields, files, an empty file, UTF-8 values', async () => {
    const form = new FormData()
    form.set('name', 'Añá 漢字')
    form.set('avatar', new File([raw('PNGDATA') as Uint8Array<ArrayBuffer>], 'me.png', { type: 'image/png' }))
    form.set('empty', new File([], 'nothing.bin'))
    const built = new Request('http://localhost/', { method: 'POST', body: form })
    const parts = await collect(requestOf(new Uint8Array(await built.arrayBuffer()), built.headers.get('content-type') ?? ''))
    assert.deepEqual(parts, [
      { kind: 'field', name: 'name', value: 'Añá 漢字' },
      { kind: 'file', name: 'avatar', filename: 'me.png', type: 'image/png', text: 'PNGDATA' },
      { kind: 'file', name: 'empty', filename: 'nothing.bin', type: 'application/octet-stream', text: '' },
    ])
  })

  it('keeps CRLF inside values, ignores preamble and epilogue, handles near-boundary bytes', async () => {
    assert.deepEqual(await collect(requestOf(TRICKY)), TRICKY_PARTS)
  })

  it('finds the boundary split across chunks at every offset (1-byte chunks and every chunk size)', async () => {
    assert.deepEqual(await collect(requestOf(chunked(TRICKY, 1))), TRICKY_PARTS, '1-byte chunks')
    for (let size = 2; size <= 80; size++) {
      assert.deepEqual(await collect(requestOf(chunked(TRICKY, size))), TRICKY_PARTS, `chunk size ${size}`)
    }
    // Two chunks split at every position of the body, so the delimiter is cut at every offset.
    for (let cut = 1; cut < TRICKY.length; cut++) {
      const pieces = [TRICKY.slice(0, cut), TRICKY.slice(cut)]
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = pieces.shift()
          if (next === undefined) controller.close()
          else controller.enqueue(next)
        },
      })
      assert.deepEqual(await collect(requestOf(body)), TRICKY_PARTS, `cut at ${cut}`)
    }
  })

  it('accepts a quoted or unquoted boundary, and boundary padding before CRLF', async () => {
    const body = oneFieldBody
    assert.deepEqual(await collect(requestOf(body('simple'), 'multipart/form-data; boundary=simple')), [{ kind: 'field', name: 'a', value: '1' }])
    assert.deepEqual(await collect(requestOf(body('with space'), 'multipart/form-data; boundary="with space"')), [{ kind: 'field', name: 'a', value: '1' }])
    assert.deepEqual(await collect(requestOf(body('x', ' \t '), 'Multipart/Form-Data; charset=utf-8; boundary=x')), [{ kind: 'field', name: 'a', value: '1' }])
  })

  it('decodes filename*= (RFC 5987) in preference to filename, and sanitises it for display', async () => {
    assert.equal(await filenameOf(`filename="fallback.txt"; filename*=UTF-8''%E2%82%AC%20rates.pdf`), '€ rates.pdf')
    assert.equal(await filenameOf(`filename*=iso-8859-1'en'%A3%20prices.txt`), '£ prices.txt')
    assert.equal(await filenameOf(`filename="fallback.txt"; filename*=UTF-8''%FF%FE`), 'fallback.txt', 'invalid UTF-8 falls back')
    assert.equal(await filenameOf('filename="../../etc/passwd"'), 'passwd')
    assert.equal(await filenameOf('filename="C:\\\\Users\\\\a\\\\evil.exe"'), 'evil.exe')
    assert.equal(await filenameOf(`filename="a\u202Egnp.exe"`), 'agnp.exe', 'bidi override stripped')
    assert.equal(await filenameOf('filename="say \\"hi\\".txt"'), 'say "hi".txt', 'quoted-pair unescaped')
    assert.equal(await filenameOf('filename=".."'), '')
    assert.equal(await filenameOf('filename=""'), '', 'an empty filename is still a file part')
    assert.equal(displayFilename('dir/sub\\name\u0000\u0007.txt'), 'name.txt')
  })

  it('yields nothing extra for a form without files, and fields only', async () => {
    const form = new FormData()
    form.set('a', '1')
    form.append('a', '2')
    const built = new Request('http://localhost/', { method: 'POST', body: form })
    assert.deepEqual(await collect(requestOf(new Uint8Array(await built.arrayBuffer()), built.headers.get('content-type') ?? '')), [
      { kind: 'field', name: 'a', value: '1' },
      { kind: 'field', name: 'a', value: '2' },
    ])
    const empty = raw(`--${BOUNDARY}--\r\n`)
    assert.deepEqual(await collect(requestOf(empty)), [], 'a body with only the closing boundary has no parts')
  })

  it('drains an unread file when the next part is asked for, and errors a late read', async () => {
    const body = raw(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="skip"; filename="a.bin"\r\n\r\n${'x'.repeat(200_000)}\r\n` +
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="after"\r\n\r\nseen\r\n--${BOUNDARY}--`,
    )
    const seen: string[] = []
    let skipped: ReadableStream<Uint8Array> | undefined
    for await (const part of parseMultipart(requestOf(chunked(body, 1000)))) {
      if (part.kind === 'file') skipped = part.stream
      else seen.push(`${part.name}=${part.value}`)
    }
    assert.deepEqual(seen, ['after=seen'])
    await assert.rejects(new Response(skipped).arrayBuffer(), /read after the next multipart part/)
  })

  it('refuses malformed framing with FCT_E124', async () => {
    const header = (rest: string): Uint8Array => raw(`--${BOUNDARY}\r\n${rest}`)
    await rejectsE124(collect(requestOf(raw('x'), 'application/json')), /not multipart/)
    await rejectsE124(collect(requestOf(raw('x'), 'multipart/form-data')), /boundary/)
    await rejectsE124(collect(requestOf(raw('x'), `multipart/form-data; boundary=${'b'.repeat(71)}`)), /boundary/)
    await rejectsE124(collect(requestOf(raw('x'), 'multipart/form-data; boundary="unclosed')), /quoted/)
    await rejectsE124(collect(requestOf(raw('no boundary anywhere'))), /boundary/)
    await rejectsE124(collect(requestOf(header('Content-Disposition: form-data; name="a"\r\n\r\nvalue without end'))), /not terminated/)
    await rejectsE124(collect(requestOf(header('Content-Disposition: form-data; name="a"'))), /inside its headers/)
    await rejectsE124(collect(requestOf(header('Content-Type: text/plain\r\n\r\nx\r\n--' + BOUNDARY + '--'))), /Content-Disposition/)
    await rejectsE124(collect(requestOf(header('Content-Disposition: attachment; name="a"\r\n\r\nx\r\n--' + BOUNDARY + '--'))), /form-data/)
    await rejectsE124(collect(requestOf(header('Content-Disposition: form-data; name="a"; name="b"\r\n\r\nx\r\n--' + BOUNDARY + '--'))), /repeated/)
    await rejectsE124(collect(requestOf(header('Content-Disposition: form-data; name="a"\r\nContent-Disposition: form-data; name="b"\r\n\r\nx\r\n--' + BOUNDARY + '--'))), /repeated/)
    await rejectsE124(collect(requestOf(header('Content-Disposition: form-data;\r\n name="a"\r\n\r\nx\r\n--' + BOUNDARY + '--'))), /folded/)
    await rejectsE124(collect(requestOf(raw(`--${BOUNDARY}garbage\r\n`))), /CRLF/)
  })

  it('enforces maxHeaderSize, maxParts, maxFields, maxFiles, maxFieldSize and maxFileSize', async () => {
    const field = (name: string, value: string): string => `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
    const file = (name: string, value: string): string => `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"; filename="${name}.bin"\r\n\r\n${value}\r\n`
    const end = `--${BOUNDARY}--`
    await rejectsE124(collect(requestOf(raw(`--${BOUNDARY}\r\nX-Long: ${'h'.repeat(10_000)}\r\n\r\nx\r\n${end}`))), /maxHeaderSize/)
    await rejectsE124(collect(requestOf(chunked(raw(`--${BOUNDARY}\r\nX-Long: ${'h'.repeat(10_000)}\r\n\r\nx\r\n${end}`), 1))), /maxHeaderSize/)
    await rejectsE124(collect(requestOf(raw(`${'p'.repeat(10_000)}\r\n${field('a', '1')}${end}`))), /start with the boundary/)
    await rejectsE124(collect(requestOf(raw(field('a', '1') + field('b', '2') + field('c', '3') + end)), { maxParts: 2 }), /maxParts/)
    await rejectsE124(collect(requestOf(raw(field('a', '1') + field('b', '2') + end)), { maxFields: 1 }), /maxFields/)
    await rejectsE124(collect(requestOf(raw(file('a', '1') + file('b', '2') + end)), { maxFiles: 1 }), /maxFiles/)
    await rejectsE124(collect(requestOf(raw(field('a', '12345') + end)), { maxFieldSize: 4 }), /maxFieldSize/)
    await rejectsE043(collect(requestOf(raw(file('a', '12345') + end)), { maxFileSize: 4 }))
    // Exactly at the limits is fine.
    assert.equal((await collect(requestOf(raw(field('a', '1234') + file('b', '1234') + end)), { maxFieldSize: 4, maxFileSize: 4, maxParts: 2, maxFiles: 1, maxFields: 1 })).length, 2)
    // An unread file still counts against maxFileSize while it is drained.
    await rejectsE043(
      (async () => {
        for await (const part of parseMultipart(requestOf(raw(file('a', '12345') + field('b', '1') + end)), { maxFileSize: 4 })) void part
      })(),
    )
    assert.throws(() => parseMultipart(requestOf(raw(end)), { maxFiles: -1 }), RangeError)
    assert.throws(() => parseMultipart(requestOf(raw(end), 'text/plain')), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E124', 'checked before reading')
  })

  it('streams a 200 MB file with heap growth far below its size', async () => {
    const size = 200 * 1024 * 1024
    const chunk = new Uint8Array(64 * 1024).map((_, index) => (index * 31 + 7) & 0xff)
    const head = raw(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="big"; filename="big.bin"\r\n\r\n`)
    const tail = raw(`\r\n--${BOUNDARY}--\r\n`)
    let sent = -1
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === -1) {
          controller.enqueue(head)
          sent = 0
        } else if (sent < size) {
          controller.enqueue(chunk.slice())
          sent += chunk.length
        } else {
          controller.enqueue(tail)
          controller.close()
        }
      },
    })
    const expected = createHash('sha256')
    for (let done = 0; done < size; done += chunk.length) expected.update(chunk)

    globalThis.gc?.()
    const before = process.memoryUsage().heapUsed
    let peak = before
    let received = 0
    const hash = createHash('sha256')
    for await (const part of parseMultipart(requestOf(body))) {
      assert.equal(part.kind, 'file')
      if (part.kind !== 'file') continue
      for await (const piece of part.stream) {
        hash.update(piece)
        received += piece.byteLength
        if ((received & 0xffffff) < piece.byteLength) peak = Math.max(peak, process.memoryUsage().heapUsed)
      }
    }
    assert.equal(received, size)
    assert.equal(hash.digest('hex'), expected.digest('hex'))
    const growthMiB = (peak - before) / 1024 / 1024
    console.log(`parser: 200 MiB streamed, heap growth ${growthMiB.toFixed(1)} MiB`)
    assert.ok(growthMiB < 48, `heap grew ${growthMiB.toFixed(1)} MiB while streaming 200 MiB`)
  })
})

describe('parseMultipart through the kernel', () => {
  it('the route bodyLimit still applies (413), and a malformed body is a 400 problem', async () => {
    const server = await createTestServer({
      register: (router) => {
        router.post('/up', { bodyLimit: 1024 }, async (ctx) => {
          let files = 0
          for await (const part of parseMultipart(ctx.request)) if (part.kind === 'file') files += (await new Response(part.stream).arrayBuffer()).byteLength
          return { files }
        })
      },
    })
    try {
      const body = (size: number): Uint8Array =>
        raw(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="f"; filename="f.bin"\r\n\r\n${'z'.repeat(size)}\r\n--${BOUNDARY}--`)
      const ok = await server.request('/up', { method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` }, body: chunked(body(100), 7), duplex: 'half' } as RequestInit)
      assert.equal(ok.status, 200)
      assert.deepEqual(await readJson(ok), { files: 100 })
      const big = await server.request('/up', { method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` }, body: chunked(body(5000), 512), duplex: 'half' } as RequestInit)
      assert.equal(big.status, 413)
      assert.equal((await readJson(big)).code, 'FCT_E043')
      const bad = await server.request('/up', { method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` }, body: raw('not multipart at all') })
      assert.equal(bad.status, 400)
      assert.equal((await readJson(bad)).code, 'FCT_E124')
    } finally {
      await server.app.shutdown()
    }
  })
})
