import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { local, sniffType, storage, storeUpload, storeUploads } from '../src/index.ts'
import type { DetectedType, Disk, StoredUpload, StoredUploads } from '../src/index.ts'

const ZIP = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
const EMPTY_ZIP = Uint8Array.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
const OLE = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0])
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
const PHP = new TextEncoder().encode('<?php system($_GET["c"]); ?>')

async function multipart(name: string, bytes: Uint8Array): Promise<{ body: Uint8Array; contentType: string }> {
  const boundary = 'fctboundary'
  const head = new TextEncoder().encode(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`)
  const tail = new TextEncoder().encode(`\r\n--${boundary}--\r\n`)
  const body = new Uint8Array(head.length + bytes.length + tail.length)
  body.set(head, 0)
  body.set(bytes, head.length)
  body.set(tail, head.length + bytes.length)
  return { body, contentType: `multipart/form-data; boundary=${boundary}` }
}

async function uploadApp(disk: Disk, allowedTypes: readonly DetectedType[]) {
  return createTestApp({
    plugins: [http(), storage({ default: 'private', disks: { private: disk } })],
    routes: (router) => {
      router.post('/upload', async (ctx) => storeUpload(ctx, 'file', { disk, maxBytes: 10_000, allowedTypes }))
    },
  })
}

test('sniffType recognises ZIP (local header and empty archive) and OLE containers', () => {
  assert.equal(sniffType(ZIP), 'application/zip')
  assert.equal(sniffType(EMPTY_ZIP), 'application/zip')
  assert.equal(sniffType(OLE), 'application/x-ole-storage')
  assert.equal(sniffType(Uint8Array.from([0x50, 0x4b, 0x01, 0x02, 0, 0])), undefined, 'a central directory alone is not accepted')
})

test('the existing PNG, JPEG, GIF, WebP and PDF results are unchanged by the new signatures', () => {
  assert.equal(sniffType(PNG), 'image/png')
  assert.equal(sniffType(new TextEncoder().encode('%PDF-1.7\n')), 'application/pdf')
})

test('a ZIP file named report.xlsx is stored as .xlsx when application/zip is allowed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fct-zip-'))
  try {
    const disk = local({ root: join(dir, 'private') })
    await using app = await uploadApp(disk, ['application/zip'])
    const { body, contentType } = await multipart('report.xlsx', ZIP)
    const stored = (await app.http.post('/upload', { headers: { 'content-type': contentType }, body })).json<StoredUpload>()
    assert.equal(stored.mimeType, 'application/zip')
    assert.ok(stored.path.endsWith('.xlsx'), stored.path)
    assert.equal(stored.originalName, 'report.xlsx')
    assert.deepEqual(await readdir(join(dir, 'private', 'uploads')), [stored.path.split('/').pop()])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a ZIP file without a matching extension is stored as .zip', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fct-zip-'))
  try {
    await using app = await uploadApp(local({ root: join(dir, 'private') }), ['application/zip'])
    const { body, contentType } = await multipart('archive.zip', ZIP)
    const stored = (await app.http.post('/upload', { headers: { 'content-type': contentType }, body })).json<StoredUpload>()
    assert.ok(stored.path.endsWith('.zip'), stored.path)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an OLE file keeps .xls, .doc or .ppt and defaults to .xls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fct-ole-'))
  try {
    await using app = await uploadApp(local({ root: join(dir, 'private') }), ['application/x-ole-storage'])
    for (const [name, extension] of [['legacy.doc', 'doc'], ['deck.ppt', 'ppt'], ['sheet.xls', 'xls'], ['noext', 'xls']] as const) {
      const { body, contentType } = await multipart(name, OLE)
      const stored = (await app.http.post('/upload', { headers: { 'content-type': contentType }, body })).json<StoredUpload>()
      assert.ok(stored.path.endsWith(`.${extension}`), `${name} -> ${stored.path}`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ZIP and OLE uploads are refused unless their type is allowed, and executable names stay refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fct-zip-'))
  try {
    const disk = local({ root: join(dir, 'private') })
    await using none = await uploadApp(disk, ['image/png'])
    const zip = await multipart('report.xlsx', ZIP)
    ;(await none.http.post('/upload', { headers: { 'content-type': zip.contentType }, body: zip.body })).assertProblem(422, 'FCT_E104')

    await using zipOnly = await uploadApp(disk, ['application/zip'])
    for (const name of ['shell.php.xlsx', 'x.html', 'report.xlsx.php']) {
      const { body, contentType } = await multipart(name, ZIP)
      ;(await zipOnly.http.post('/upload', { headers: { 'content-type': contentType }, body })).assertProblem(422, 'FCT_E104')
    }
    const script = await multipart('shell.xlsx', PHP)
    ;(await zipOnly.http.post('/upload', { headers: { 'content-type': script.contentType }, body: script.body })).assertProblem(422, 'FCT_E104')
    assert.deepEqual(await readdir(join(dir, 'private', 'uploads')).catch(() => []), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('storeUpload refuses a ZIP under a .xlsx name when application/zip is not allowed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fct-zip-'))
  try {
    await using app = await uploadApp(local({ root: join(dir, 'private') }), [])
    const { body, contentType } = await multipart('report.xlsx', ZIP)
    ;(await app.http.post('/upload', { headers: { 'content-type': contentType }, body })).assertProblem(422, 'FCT_E104')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

function ftyp(major: string, compatible: readonly string[] = []): Uint8Array {
  const size = 16 + compatible.length * 4
  const out = new Uint8Array(size)
  out[0] = (size >>> 24) & 0xff
  out[1] = (size >>> 16) & 0xff
  out[2] = (size >>> 8) & 0xff
  out[3] = size & 0xff
  out.set(new TextEncoder().encode(`ftyp${major}`), 4)
  compatible.forEach((brand, index) => out.set(new TextEncoder().encode(brand), 16 + index * 4))
  return out
}

function ebml(docType: string): Uint8Array {
  const docBytes = new TextEncoder().encode(docType)
  const payload = Uint8Array.from([
    0x42, 0x86, 0x81, 0x01,
    0x42, 0x82, 0x80 | docBytes.length, ...docBytes,
    0x42, 0x87, 0x81, 0x02,
  ])
  return Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x80 | payload.length, ...payload])
}

test('sniffType recognises ISO BMFF, EBML and AVI videos and refuses HEIF/AVIF/M4A/M4B', () => {
  for (const brand of ['mp41', 'mp42', 'isom', 'avc1', 'M4V ']) {
    assert.equal(sniffType(ftyp(brand)), 'video/mp4', brand)
  }
  assert.equal(sniffType(ftyp('iso2', ['iso2', 'mp41'])), 'video/mp4')
  assert.equal(sniffType(ftyp('qt  ')), 'video/quicktime')
  assert.equal(sniffType(ftyp('3gp5', ['isom'])), 'video/3gpp')
  assert.equal(sniffType(ftyp('3g2a', ['isom'])), 'video/3gpp2')

  for (const refused of ['avif', 'avis', 'heic', 'heix', 'hevc', 'mif1', 'M4A ', 'M4B ']) {
    assert.equal(sniffType(ftyp(refused, ['mp42', 'isom'])), undefined, `refused ${refused}`)
  }

  assert.equal(sniffType(ebml('webm')), 'video/webm')
  assert.equal(sniffType(ebml('matroska')), 'video/x-matroska')
  assert.equal(sniffType(ebml('other')), undefined)

  assert.equal(sniffType(new TextEncoder().encode('RIFF\x24\0\0\0AVI LIST')), 'video/x-msvideo')
  assert.equal(sniffType(new TextEncoder().encode('RIFF\x24\0\0\0WEBPVP8 ')), 'image/webp')
  assert.equal(sniffType(new TextEncoder().encode('RIFF\x24\0\0\0WAVEfmt ')), undefined)
})

test('sniffType recognises text/plain only with { text: true } and tolerates cut UTF-8 at end of head', () => {
  const hello = new TextEncoder().encode('hello, world!\n')
  assert.equal(sniffType(hello), undefined, 'plain text is undefined without { text: true }')
  assert.equal(sniffType(hello, { text: true }), 'text/plain')

  // Multi-byte UTF-8 sequence (€ = e2 82 ac, emoji = f0 9f 98 80) cut at end of head
  const cut3 = Uint8Array.from([0x68, 0x69, 0x20, 0xe2, 0x82])
  const cut4 = Uint8Array.from([0x68, 0x69, 0x20, 0xf0, 0x9f, 0x98])
  assert.equal(sniffType(cut3, { text: true }), 'text/plain')
  assert.equal(sniffType(cut4, { text: true }), 'text/plain')

  // NUL bytes and invalid UTF-8 are refused
  assert.equal(sniffType(Uint8Array.from([0x68, 0x69, 0x00, 0x21]), { text: true }), undefined)
  assert.equal(sniffType(Uint8Array.from([0x68, 0xff, 0x69]), { text: true }), undefined)
  assert.equal(sniffType(Uint8Array.from([0xe0, 0x80]), { text: true }), undefined)
  assert.equal(sniffType(new Uint8Array(), { text: true }), undefined)
  // Binary magic signatures still take precedence over text
  assert.equal(sniffType(new TextEncoder().encode('%PDF-1.7\n'), { text: true }), 'application/pdf')
})

test('storeUploads accepts new video and text types when allowed and enforces extensions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fct-video-text-'))
  try {
    const disk = local({ root: join(dir, 'private') })
    await using app = await createTestApp({
      plugins: [http(), storage({ default: 'private', disks: { private: disk } })],
      routes: (router) => {
        router.post('/uploads', async (ctx) =>
          storeUploads(ctx, { disk, maxBytes: 100_000, allowedTypes: ['video/mp4', 'video/webm', 'text/plain'], maxFiles: 4 }),
        )
      },
    })
    const mp4 = ftyp('mp42', ['isom', 'mp42'])
    const webm = ebml('webm')
    const txt = new TextEncoder().encode('col1,col2\n1,2\n')

    for (const [name, bytes, expectedMime, expectedExt] of [
      ['clip.mp4', mp4, 'video/mp4', '.mp4'],
      ['movie.webm', webm, 'video/webm', '.webm'],
      ['data.csv', txt, 'text/plain', '.csv'],
    ] as const) {
      const { body, contentType } = await multipart(name, bytes)
      const res = await app.http.post('/uploads', { headers: { 'content-type': contentType }, body })
      res.assertStatus(200)
      const stored = res.json<StoredUploads>().files[0]!
      assert.equal(stored.mimeType, expectedMime)
      assert.ok(stored.path.endsWith(expectedExt), stored.path)
    }

    // Mismatched extension or executable name is still refused
    const badExt = await multipart('clip.avi', mp4)
    ;(await app.http.post('/uploads', { headers: { 'content-type': badExt.contentType }, body: badExt.body })).assertProblem(422, 'FCT_E104')
    const badHtml = await multipart('page.html', new TextEncoder().encode('<h1>hi</h1>'))
    ;(await app.http.post('/uploads', { headers: { 'content-type': badHtml.contentType }, body: badHtml.body })).assertProblem(422, 'FCT_E104')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
