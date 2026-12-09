import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { local } from '../src/index.ts'
import type { LocalDisk } from '../src/index.ts'

async function withDisk(run: (disk: LocalDisk, dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-local-ops-'))
  try {
    await run(local({ root: join(dir, 'root') }), dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function collect(entries: AsyncIterable<{ path: string; type: string }>): Promise<string[]> {
  const out: string[] = []
  for await (const entry of entries) out.push(`${entry.type}:${entry.path}`)
  return out
}

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<void> {
  let caught: unknown
  try {
    await promise
  } catch (error) {
    caught = error
  }
  assert.ok(isFactoriaError(caught) && caught.code === code, `expected ${code}, got ${String(caught)}`)
}

describe('local disk operations', () => {
  it('stores private files at 0o600 by default and public ones at 0o644', () =>
    withDisk(async (disk, dir) => {
      await disk.put('a/default.txt', 'x')
      await disk.put('a/private.txt', 'x', { visibility: 'private' })
      await disk.put('a/public.txt', 'x', { visibility: 'public' })
      const mode = async (path: string): Promise<number> => (await stat(join(dir, 'root', path))).mode & 0o777
      assert.equal(await mode('a/default.txt'), 0o600)
      assert.equal(await mode('a/private.txt'), 0o600)
      assert.equal(await mode('a/public.txt'), 0o644)
    }))

  it('reports and sets visibility through the other-read bit', () =>
    withDisk(async (disk) => {
      await disk.put('v.txt', 'x')
      assert.equal(await disk.getVisibility('v.txt'), 'private')
      await disk.setVisibility('v.txt', 'public')
      assert.equal(await disk.getVisibility('v.txt'), 'public')
      await disk.setVisibility('v.txt', 'private')
      assert.equal(await disk.getVisibility('v.txt'), 'private')
      const controller = new AbortController()
      controller.abort()
      await disk.setVisibility('v.txt', 'public', { signal: controller.signal })
      assert.equal(await disk.getVisibility('v.txt'), 'public')
      await rejectsWith(disk.getVisibility('missing.txt'), 'FCT_E105')
      await rejectsWith(disk.setVisibility('missing.txt', 'public'), 'FCT_E105')
    }))

  it('copies a file, leaving the source in place, and refuses a missing source', () =>
    withDisk(async (disk) => {
      await disk.put('src/a.txt', 'hello')
      await disk.copy('src/a.txt', 'dst/nested/b.txt')
      assert.equal(new TextDecoder().decode(await disk.get('src/a.txt')), 'hello')
      assert.equal(new TextDecoder().decode(await disk.get('dst/nested/b.txt')), 'hello')
      await rejectsWith(disk.copy('src/none.txt', 'dst/c.txt'), 'FCT_E105')
      assert.deepEqual(await collect(disk.list('dst', { recursive: true })), ['directory:dst/nested', 'file:dst/nested/b.txt'])
    }))

  it('moves a file into a new nested directory and removes the source', () =>
    withDisk(async (disk) => {
      await disk.put('old/c.txt', 'moved')
      await disk.move('old/c.txt', 'new/deep/d.txt')
      assert.equal(await disk.exists('old/c.txt'), false)
      assert.equal(new TextDecoder().decode(await disk.get('new/deep/d.txt')), 'moved')
      await rejectsWith(disk.move('old/c.txt', 'x.txt'), 'FCT_E105')
    }))

  it('stats a file and refuses a missing one', () =>
    withDisk(async (disk) => {
      await disk.put('s.txt', 'twelve bytes')
      const info = await disk.stat('s.txt')
      assert.equal(info.size, 12)
      assert.ok(info.lastModified instanceof Date)
      assert.equal(info.contentType, undefined)
      await rejectsWith(disk.stat('nope.txt'), 'FCT_E105')
    }))

  it('lists the root, nested directories, recursively, and skips .tmp files', () =>
    withDisk(async (disk, dir) => {
      await disk.put('b.txt', '1')
      await disk.put('a/x.txt', '2')
      await disk.put('a/inner/y.txt', '3')
      await writeFile(join(dir, 'root', 'a', 'busy.txt.0f1e2d3c-4b5a-4968-8777-665544332211.tmp'), 'partial')
      assert.deepEqual(await collect(disk.list('')), ['directory:a', 'file:b.txt'])
      assert.deepEqual(await collect(disk.list('.')), ['directory:a', 'file:b.txt'])
      assert.deepEqual(await collect(disk.list('a')), ['directory:a/inner', 'file:a/x.txt'])
      assert.deepEqual(await collect(disk.list('', { recursive: true })), ['directory:a', 'directory:a/inner', 'file:a/inner/y.txt', 'file:a/x.txt', 'file:b.txt'])
      assert.deepEqual(await collect(disk.list('missing')), [])
    }))

  it('lists a user file named notes.tmp but hides the disk temporary files', () =>
    withDisk(async (disk, dir) => {
      await disk.put('a.txt', 'kept')
      await writeFile(join(dir, 'root', 'notes.tmp'), 'mine')
      await writeFile(join(dir, 'root', 'a.txt.0f1e2d3c-4b5a-4968-8777-665544332211.tmp'), 'partial')
      assert.deepEqual(await collect(disk.list('')), ['file:a.txt', 'file:notes.tmp'])
    }))

  it('does not follow or list a symlink that points outside the root', () =>
    withDisk(async (disk, dir) => {
      const outside = join(dir, 'outside')
      await mkdir(outside)
      await writeFile(join(dir, 'outside.txt'), 'outside')
      await disk.makeDirectory('box')
      await symlink(join(dir, 'outside.txt'), join(dir, 'root', 'link.txt'))
      await symlink(outside, join(dir, 'root', 'linkdir'))
      await disk.put('inside.txt', 'in')
      assert.deepEqual(await collect(disk.list('', { recursive: true })), ['directory:box', 'file:inside.txt'])
    }))

  it('refuses to delete the disk root, with FCT_E104 and reason root', async () => {
    await withDisk(async (disk, dir) => {
      await disk.put('keep.txt', 'stay')
      for (const root of ['', '.', './']) {
        let caught: unknown
        try {
          await disk.deleteDirectory(root)
        } catch (error) {
          caught = error
        }
        assert.ok(isFactoriaError(caught) && caught.code === 'FCT_E104', `root "${root}"`)
        assert.equal(caught.meta.reason, 'root')
      }
      assert.equal(await readFile(join(dir, 'root', 'keep.txt'), 'utf8'), 'stay')
    })
  })

  it('deletes a directory recursively and tolerates a missing one', () =>
    withDisk(async (disk) => {
      await disk.put('gone/a/1.txt', '1')
      await disk.put('gone/2.txt', '2')
      await disk.deleteDirectory('gone')
      assert.equal(await disk.exists('gone/2.txt'), false)
      await disk.deleteDirectory('never-existed')
    }))

  it('makes a directory inside the root, nested', () =>
    withDisk(async (disk, dir) => {
      await disk.makeDirectory('x/y/z')
      assert.ok((await stat(join(dir, 'root', 'x', 'y', 'z'))).isDirectory())
    }))

  it('path() returns the absolute location of a key inside the root', () =>
    withDisk(async (disk, dir) => {
      assert.equal(disk.path('reports/q1.pdf'), join(dir, 'root', 'reports', 'q1.pdf'))
      assert.equal(disk.path('./a//b'), join(dir, 'root', 'a', 'b'))
    }))

  it('refuses path traversal on every new method', () =>
    withDisk(async (disk) => {
      const bad = '../escape'
      await disk.put('ok.txt', 'ok')
      await rejectsWith(disk.copy(bad, 'ok.txt'), 'FCT_E104')
      await rejectsWith(disk.copy('ok.txt', bad), 'FCT_E104')
      await rejectsWith(disk.move(bad, 'ok.txt'), 'FCT_E104')
      await rejectsWith(disk.move('ok.txt', bad), 'FCT_E104')
      await rejectsWith(disk.stat(bad), 'FCT_E104')
      await rejectsWith(disk.getVisibility(bad), 'FCT_E104')
      await rejectsWith(disk.setVisibility(bad, 'public'), 'FCT_E104')
      await rejectsWith(disk.deleteDirectory('a/../../x'), 'FCT_E104')
      await rejectsWith(disk.makeDirectory('../x'), 'FCT_E104')
      await rejectsWith((async () => collect(disk.list('../x')))(), 'FCT_E104')
      assert.throws(() => disk.path(bad), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E104')
    }))
})
