import assert from 'node:assert/strict'
import { mkdtemp, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { filesystem, local, s3, scoped, readOnly, restrictVisibility } from '../src/index.ts'
import type { Disk, S3Disk, S3DiskOptions } from '../src/index.ts'

const ENDPOINT = 'https://s3.example.test'
const KEYS = ['plain.txt', 'with space/a b.txt', 'plus+sign.txt', 'percent%25.txt', 'nested/ünïcode-文件.pdf']

function disk(extra: Partial<S3DiskOptions> = {}): S3Disk {
  return s3({
    endpoint: ENDPOINT,
    bucket: 'bkt',
    region: 'us-east-1',
    accessKeyId: 'AKIATEST',
    secretAccessKey: 'secret',
    forcePathStyle: true,
    ...extra,
  })
}

/** `keyFromUrl` must be present: every S3 disk and every local disk with a base URL has it. */
function keyFrom(target: Disk): (url: string) => string | undefined {
  assert.ok(target.keyFromUrl, 'keyFromUrl is missing')
  return (url) => target.keyFromUrl?.(url)
}

test('publicUrl is used by url() with one slash and per-segment encoding', () => {
  const target = disk({ publicUrl: 'https://cdn.example/files/' })
  assert.equal(target.url('with space/a b.txt'), 'https://cdn.example/files/with%20space/a%20b.txt')
  assert.equal(target.url('plus+sign.txt'), 'https://cdn.example/files/plus%2Bsign.txt')
})

test('presigned URLs keep using the bucket endpoint when publicUrl is set', async () => {
  const target = disk({ publicUrl: 'https://cdn.example/files' })
  const signed = await target.temporaryUrl('a.txt', 60)
  assert.ok(signed.startsWith(`${ENDPOINT}/bkt/a.txt?`), signed)
  const upload = await target.temporaryUploadUrl('a.txt', 60)
  assert.ok(upload.url.startsWith(`${ENDPOINT}/bkt/a.txt?`), upload.url)
})

test('keyFromUrl is the exact inverse of url() on S3 with publicUrl', () => {
  const target = disk({ publicUrl: 'https://cdn.example/files' })
  const back = keyFrom(target)
  for (const key of KEYS) assert.equal(back(target.url(key)), key, key)
})

test('keyFromUrl accepts raw bucket origin URLs (path-style and virtual-hosted) when publicUrl is set', async () => {
  const pathDisk = disk({ publicUrl: 'https://cdn.example/files', forcePathStyle: true })
  const vhostDisk = disk({ publicUrl: 'https://cdn.example/files', forcePathStyle: false })
  for (const target of [pathDisk, vhostDisk]) {
    const back = keyFrom(target)
    for (const key of KEYS) {
      const encoded = key.split('/').map(encodeURIComponent).join('/')
      assert.equal(back(`https://s3.example.test/bkt/${encoded}`), key, `path-style: ${key}`)
      assert.equal(back(`https://bkt.s3.example.test/${encoded}`), key, `virtual-hosted: ${key}`)
    }
    const signed = await target.temporaryUrl('nested/doc.pdf', 60)
    assert.equal(back(signed), 'nested/doc.pdf')
    assert.equal(back('https://other-bkt.s3.example.test/a.txt'), undefined)
    assert.equal(back('https://s3.example.test/other-bkt/a.txt'), undefined)
    assert.equal(back('https://evil.example/bkt/a.txt'), undefined)
  }
})

test('keyFromUrl is the exact inverse of url() on S3 without publicUrl', () => {
  const target = disk()
  const back = keyFrom(target)
  for (const key of KEYS) assert.equal(back(target.url(key)), key, key)
})

test('keyFromUrl ignores the query string and fragment', () => {
  const target = disk({ publicUrl: 'https://cdn.example/files' })
  assert.equal(keyFrom(target)('https://cdn.example/files/a.txt?x=1#frag'), 'a.txt')
})

test('keyFromUrl returns undefined for a foreign origin, a non-matching prefix and an unparsable URL', () => {
  const target = disk({ publicUrl: 'https://cdn.example/files' })
  const back = keyFrom(target)
  assert.equal(back('https://other.example/files/a.txt'), undefined)
  assert.equal(back('https://cdn.example/filesX/a.txt'), undefined)
  assert.equal(back('https://cdn.example/other/a.txt'), undefined)
  assert.equal(back('not a url'), undefined)
})

test('keyFromUrl returns undefined for a key that fails normalizePath', () => {
  const target = disk({ publicUrl: 'https://cdn.example/files' })
  const back = keyFrom(target)
  assert.equal(back('https://cdn.example/files/..%2Fsecret.txt'), undefined)
  assert.equal(back('https://cdn.example/files/a/..%2F..%2Fb.txt'), undefined)
  assert.equal(back('https://cdn.example/files/%2Fetc/passwd'), undefined)
  assert.equal(back('https://cdn.example/files/a%00b.txt'), undefined)
})

test('a bad publicUrl is refused at construction', () => {
  for (const bad of ['ftp://cdn.example/files', 'cdn.example/files', 'https://cdn.example/files?x=1', 'https://cdn.example/files#top']) {
    assert.throws(() => disk({ publicUrl: bad }), RangeError, bad)
  }
})

test('local disk round trip through baseUrl, and no keyFromUrl without it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fct-public-url-'))
  try {
    const withBase = local({ root: join(dir, 'root'), baseUrl: 'https://cdn.example/files/' })
    for (const key of KEYS) assert.equal(withBase.keyFromUrl?.(withBase.url(key)), key, key)
    assert.equal(withBase.keyFromUrl?.('https://other.example/files/a.txt'), undefined)
    const withoutBase = local({ root: join(dir, 'root2') })
    assert.equal(withoutBase.keyFromUrl, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('scoped() strips its prefix and returns undefined for keys outside the scope', () => {
  const target = disk({ publicUrl: 'https://cdn.example/files' })
  const inside = scoped(target, 'users/7')
  assert.equal(inside.keyFromUrl?.(target.url('users/7/avatar.png')), 'avatar.png')
  assert.equal(inside.keyFromUrl?.(target.url('users/8/avatar.png')), undefined)
})

test('readOnly() and restrictVisibility() forward keyFromUrl', () => {
  const target = disk({ publicUrl: 'https://cdn.example/files' })
  const url = target.url('a.txt')
  assert.equal(readOnly(target).keyFromUrl?.(url), 'a.txt')
  assert.equal(restrictVisibility(target, { publicPrefixes: [] }).keyFromUrl?.(url), 'a.txt')
  assert.equal(filesystem(target).keyFromUrl?.(url), 'a.txt')
})

test('an invalid key from a scoped disk is never returned by the wrapper', () => {
  const target = disk({ publicUrl: 'https://cdn.example/files' })
  try {
    scoped(target, '..')
    assert.fail('scoped should refuse ..')
  } catch (error) {
    assert.ok(isFactoriaError(error) && error.code === 'FCT_E104')
  }
})
