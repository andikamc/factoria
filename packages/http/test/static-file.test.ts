import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { staticFile } from '../src/index.ts'

const CSS = 'body { color: red; }\n'
let root: string
let outside: string

before(async () => {
  outside = await mkdtemp(join(tmpdir(), 'fct-static-outside-'))
  await writeFile(join(outside, 'secret'), 'top secret')
  root = await mkdtemp(join(tmpdir(), 'fct-static-root-'))
  await mkdir(join(root, 'dir'))
  await writeFile(join(root, 'site.css'), CSS)
})

after(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

async function refused(name: string): Promise<void> {
  await assert.rejects(staticFile(root, name), (error: unknown) => (error as { code?: string }).code === 'FCT_E105')
}

describe('staticFile', () => {
  it('serves a css file with type, length, nosniff and the default no-cache', async () => {
    const response = await staticFile(root, 'site.css')
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'text/css; charset=utf-8')
    assert.equal(response.headers.get('content-length'), String(Buffer.byteLength(CSS)))
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(response.headers.get('cache-control'), 'no-cache')
    assert.equal(await response.text(), CSS)
  })

  it('uses a custom cacheControl and contentType', async () => {
    const response = await staticFile(root, 'site.css', { cacheControl: 'public, max-age=60', contentType: 'text/plain' })
    assert.equal(response.headers.get('cache-control'), 'public, max-age=60')
    assert.equal(response.headers.get('content-type'), 'text/plain')
  })

  it('refuses paths that leave root, absolute paths, NUL, missing files and directories with 404', async () => {
    await refused('../secret')
    await refused(join(outside, 'secret'))
    await refused('site.css\0.txt')
    await refused('missing.css')
    await refused('dir')
    await refused('')
  })

  it('refuses CR, LF or NUL in cacheControl and contentType', async () => {
    for (const options of [{ cacheControl: 'no-cache\r\nset-cookie: x=1' }, { contentType: 'text/plain\nx: y' }, { cacheControl: 'a\0b' }]) {
      await assert.rejects(staticFile(root, 'site.css', options), (error: unknown) => (error as { code?: string }).code === 'FCT_E045')
    }
  })

  it('adds custom headers without overriding content-type or content-length, and refuses CR/LF/NUL', async () => {
    const response = await staticFile(root, 'site.css', {
      headers: {
        'Content-Type': 'text/html',
        'content-length': '1',
        'X-Custom': 'ok',
        'Cache-Control': 'public, max-age=10',
      },
    })
    assert.equal(response.headers.get('content-type'), 'text/css; charset=utf-8')
    assert.equal(response.headers.get('content-length'), String(Buffer.byteLength(CSS)))
    assert.equal(response.headers.get('x-custom'), 'ok')
    assert.equal(response.headers.get('cache-control'), 'public, max-age=10')

    const badHeaders: Readonly<Record<string, string>>[] = [
      { 'x-bad': 'a\r\nb' },
      { 'x-bad': 'a\nb' },
      { 'x-bad': 'a\0b' },
      { 'x\r\ny': 'ok' },
    ]
    for (const headers of badHeaders) {
      await assert.rejects(staticFile(root, 'site.css', { headers }), (error: unknown) => (error as { code?: string }).code === 'FCT_E045')
    }
  })

  it('serves a symlink that stays inside root', { skip: process.platform === 'win32' }, async () => {
    await symlink(join(root, 'site.css'), join(root, 'inner-link.css'))
    const response = await staticFile(root, 'inner-link.css')
    assert.equal(await response.text(), CSS)
  })

  it('refuses a symlink inside root that points to a file outside root with 404', { skip: process.platform === 'win32' }, async () => {
    await symlink(join(outside, 'secret'), join(root, 'escape-link'))
    await assert.rejects(staticFile(root, 'escape-link'), (error: unknown) => (error as { code?: string; status?: number }).code === 'FCT_E105' && (error as { status?: number }).status === 404)
  })

  it('serves files when root itself is a symlink to a real directory', { skip: process.platform === 'win32' }, async () => {
    const linkRoot = join(outside, 'root-link')
    await symlink(root, linkRoot)
    const response = await staticFile(linkRoot, 'site.css')
    assert.equal(await response.text(), CSS)
  })

  it('supports missingStatus 500 for missing files and directories while keeping traversal 404', async () => {
    await assert.rejects(
      staticFile(root, 'missing.css', { missingStatus: 500 }),
      (error: unknown) => (error as { code?: string; status?: number }).code === 'FCT_E105' && (error as { status?: number }).status === 500,
    )
    await assert.rejects(
      staticFile(root, 'dir', { missingStatus: 500 }),
      (error: unknown) => (error as { code?: string; status?: number }).code === 'FCT_E105' && (error as { status?: number }).status === 500,
    )
    await assert.rejects(
      staticFile(root, '../secret', { missingStatus: 500 }),
      (error: unknown) => (error as { code?: string; status?: number }).code === 'FCT_E105' && (error as { status?: number }).status === 404,
    )
    await assert.rejects(
      staticFile(root, 'site.css', { missingStatus: 403 as 404 }),
      (error: unknown) => (error as { code?: string }).code === 'FCT_E045',
    )
  })
})
