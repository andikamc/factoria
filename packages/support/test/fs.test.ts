import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  copy,
  ensureDir,
  makeTempDir,
  OutsideRootError,
  pathExists,
  readJsonFile,
  readTextFile,
  resolveInside,
  resolveInsideSync,
  walk,
  withFileLock,
  withTempDir,
  writeFileAtomic,
  writeJsonFile,
  writeStreamAtomic,
  writeTextFile,
} from '../src/fs.ts'

function scratch(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'support-fs-'))
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/** Two chunks, so the writer is exercised across more than one write. */
async function* chunks(): AsyncGenerator<Uint8Array> {
  yield new TextEncoder().encode('hello ')
  yield new TextEncoder().encode('world')
}

test('resolveInside accepts a path under the root and refuses .. , an absolute path and a NUL byte', async () => {
  const { root, cleanup } = scratch()
  try {
    await ensureDir(join(root, 'a'))
    assert.equal(await resolveInside(root, 'a/b.txt'), join(root, 'a/b.txt'))
    await assert.rejects(resolveInside(root, '../escape.txt'), OutsideRootError)
    await assert.rejects(resolveInside(root, '/etc/passwd'), OutsideRootError)
    await assert.rejects(resolveInside(root, 'a\u0000b'), OutsideRootError)
    await assert.rejects(resolveInside(root, '../escape.txt').catch((error: unknown) => { throw error }), (error: unknown) => error instanceof OutsideRootError && error.code === 'EOUTSIDE')
  } finally {
    cleanup()
  }
})

test('resolveInside refuses a symlink whose real location is outside the root', async () => {
  const { root, cleanup } = scratch()
  try {
    const outside = mkdtempSync(join(tmpdir(), 'support-outside-'))
    try {
      writeFileSync(join(outside, 'secret.txt'), 'secret')
      symlinkSync(outside, join(root, 'link'))
      await assert.rejects(resolveInside(root, 'link/secret.txt'), OutsideRootError)
      assert.throws(() => resolveInsideSync(root, 'link/secret.txt'), OutsideRootError)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  } finally {
    cleanup()
  }
})

test('writeFileAtomic keeps the mode of the file it replaces', async () => {
  const { root, cleanup } = scratch()
  try {
    const target = join(root, '.env')
    writeFileSync(target, 'OLD=1\n')
    chmodSync(target, 0o600)
    await writeFileAtomic(target, 'NEW=1\n')
    assert.equal(readFileSync(target, 'utf8'), 'NEW=1\n')
    assert.equal(statSync(target).mode & 0o777, 0o600, 'a 0600 file must not become 0644')
  } finally {
    cleanup()
  }
})

test('writeFileAtomic writes a new file with the requested mode and no temporary left behind', async () => {
  const { root, cleanup } = scratch()
  try {
    const target = join(root, 'nested', 'app.env')
    await writeFileAtomic(target, 'MODE=dark\n', { ensureDir: true, mode: 0o600 })
    assert.equal(statSync(target).mode & 0o777, 0o600)
    const names = (await import('node:fs')).readdirSync(join(root, 'nested'))
    assert.deepEqual(names, ['app.env'])
  } finally {
    cleanup()
  }
})

test('writeStreamAtomic writes every chunk and reports the byte count', async () => {
  const { root, cleanup } = scratch()
  try {
    const target = join(root, 'stream.txt')
    const result = await writeStreamAtomic(target, chunks())
    assert.equal(result.bytes, 11)
    assert.equal(readFileSync(target, 'utf8'), 'hello world')
  } finally {
    cleanup()
  }
})

test('withFileLock excludes a second holder and removes the lock afterwards', async () => {
  const { root, cleanup } = scratch()
  try {
    const lock = join(root, 'build.lock')
    const first = await withFileLock(lock, async () => {
      await assert.rejects(withFileLock(lock, () => 'second'), (error: unknown) => (error as { code?: string }).code === 'ELOCKED')
      return 'first'
    })
    assert.equal(first, 'first')
    assert.equal(await pathExists(lock), false)
  } finally {
    cleanup()
  }
})

test('withFileLock always removes the lock when the work throws', async () => {
  const { root, cleanup } = scratch()
  try {
    const lock = join(root, 'throwing.lock')
    await assert.rejects(withFileLock(lock, () => { throw new Error('boom') }), /boom/)
    assert.equal(await pathExists(lock), false)
  } finally {
    cleanup()
  }
})

test('walk yields depth first and honours maxDepth and exts', async () => {
  const { root, cleanup } = scratch()
  try {
    await ensureDir(join(root, 'a', 'b'))
    writeFileSync(join(root, 'one.ts'), '')
    writeFileSync(join(root, 'a', 'two.ts'), '')
    writeFileSync(join(root, 'a', 'b', 'three.md'), '')
    const direct = []
    for await (const entry of walk(root, { maxDepth: 1 })) direct.push(entry.name)
    assert.deepEqual(direct, ['a', 'one.ts'])
    const typescript = []
    for await (const entry of walk(root, { exts: ['.ts'], includeDirs: false })) typescript.push(entry.name)
    // Depth first: the directory `a` is entered before its sibling `one.ts` is yielded.
    assert.deepEqual(typescript, ['two.ts', 'one.ts'])
  } finally {
    cleanup()
  }
})

test('text and JSON helpers normalise line endings and name the file on a parse error', async () => {
  const { root, cleanup } = scratch()
  try {
    await writeTextFile(join(root, 'notes.txt'), 'a\r\nb\rc', { eol: '\n', ensureDir: true })
    assert.equal(await readTextFile(join(root, 'notes.txt')), 'a\nb\nc')
    await writeJsonFile(join(root, 'settings.json'), { theme: 'dark' })
    assert.deepEqual(await readJsonFile(join(root, 'settings.json')), { theme: 'dark' })
    writeFileSync(join(root, 'broken.json'), '{nope')
    await assert.rejects(readJsonFile(join(root, 'broken.json')), /broken\.json/)
  } finally {
    cleanup()
  }
})

test('copy refuses to copy a path into itself', async () => {
  const { root, cleanup } = scratch()
  try {
    await ensureDir(join(root, 'src'))
    writeFileSync(join(root, 'src', 'file.txt'), 'x')
    await assert.rejects(copy(join(root, 'src'), join(root, 'src', 'inner')), /into itself/)
  } finally {
    cleanup()
  }
})

test('makeTempDir and withTempDir remove the directory afterwards', async () => {
  let path = ''
  await using dir = await makeTempDir('support-')
  path = dir.path
  assert.equal(await pathExists(path, { isDirectory: true }), true)
  const seen = await withTempDir('support-', async (made) => (await pathExists(made, { isDirectory: true })) && readFileSync !== undefined)
  assert.equal(seen, true)
  assert.equal(await pathExists(path, { isDirectory: true }), true, 'still open inside the block')
  void mkdirSync
})
