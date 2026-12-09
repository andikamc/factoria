import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
import * as fs from '../src/fs.ts'

const posix = process.platform !== 'win32'
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'support-resolve-')))

const root = join(sandbox, 'data')
const outside = join(sandbox, 'outside')

before(() => {
  mkdirSync(root)
  mkdirSync(outside)
  mkdirSync(join(root, 'real'))
  writeFileSync(join(root, 'real', 'file.txt'), 'in')
  writeFileSync(join(outside, 'secret.txt'), 'out')
  mkdirSync(join(root, 'inner-dir'))
  symlinkSync(join(root, 'real'), join(root, 'link-inside'))
  if (posix) {
    symlinkSync(outside, join(root, 'link-dir'))
    symlinkSync(join(outside, 'secret.txt'), join(root, 'link-file'))
  }
})

after(() => rmSync(sandbox, { recursive: true, force: true }))

/** Asserts the same rejection from both variants. */
async function assertOutside(path: string, base = root): Promise<void> {
  await assert.rejects(fs.resolveInside(base, path), { code: 'EOUTSIDE' })
  assert.throws(() => fs.resolveInsideSync(base, path), { code: 'EOUTSIDE' })
}

describe('resolveInside: lexical checks', () => {
  it('resolves a relative path under the root to an absolute path', async () => {
    assert.equal(await fs.resolveInside(root, 'real/file.txt'), join(realpathSync(root), 'real', 'file.txt'))
    assert.equal(fs.resolveInsideSync(root, 'real/file.txt'), join(realpathSync(root), 'real', 'file.txt'))
  })

  it('the root itself is allowed', async () => {
    assert.equal(await fs.resolveInside(root, '.'), realpathSync(root))
    assert.equal(fs.resolveInsideSync(root, ''), realpathSync(root))
  })

  it('refuses a `..` escape', async () => {
    await assertOutside('../outside/secret.txt')
    await assertOutside('real/../../outside/secret.txt')
  })

  it('refuses an absolute path outside the root', async () => {
    await assertOutside(join(outside, 'secret.txt'))
  })

  it('refuses a NUL byte', async () => {
    await assertOutside('real/file\0.txt')
  })

  it('prefix trap: /data does not admit /data-evil', async () => {
    const evil = `${root}-evil`
    mkdirSync(evil)
    writeFileSync(join(evil, 'x.txt'), 'x')
    await assertOutside(join(evil, 'x.txt'))
    await assertOutside(`../data-evil/x.txt`)
    rmSync(evil, { recursive: true, force: true })
  })
})

describe('resolveInside: symlinks', { skip: !posix }, () => {
  it('a symlinked directory pointing outside is refused', async () => {
    await assertOutside('link-dir/secret.txt')
    await assertOutside('link-dir/new.txt')
  })

  it('a symlinked file pointing outside is refused', async () => {
    await assertOutside('link-file')
  })

  it('a symlink that stays inside the root is allowed, and the lexical path is returned', async () => {
    assert.equal(await fs.resolveInside(root, 'link-inside/file.txt'), join(root, 'link-inside', 'file.txt'))
    assert.equal(fs.resolveInsideSync(root, 'link-inside/file.txt'), join(root, 'link-inside', 'file.txt'))
  })

  it('the root itself may be a symlink, and files inside it are allowed', async () => {
    const linkRoot = join(sandbox, 'data-link')
    symlinkSync(root, linkRoot)
    assert.equal(await fs.resolveInside(linkRoot, 'real/file.txt'), join(linkRoot, 'real', 'file.txt'))
    assert.equal(fs.resolveInsideSync(linkRoot, 'real/file.txt'), join(linkRoot, 'real', 'file.txt'))
    await assertOutside('link-dir/secret.txt', linkRoot)
  })
})

describe('resolveInside: missing targets', () => {
  it('a not-yet-existing nested path under a real directory is allowed', async () => {
    assert.equal(await fs.resolveInside(root, 'inner-dir/a/b/new.txt'), join(realpathSync(root), 'inner-dir', 'a', 'b', 'new.txt'))
    assert.equal(fs.resolveInsideSync(root, 'inner-dir/a/b/new.txt'), join(realpathSync(root), 'inner-dir', 'a', 'b', 'new.txt'))
  })

  it('mustExist rejects a missing path with ENOENT', async () => {
    await assert.rejects(fs.resolveInside(root, 'nope.txt', { mustExist: true }), { code: 'ENOENT' })
    assert.throws(() => fs.resolveInsideSync(root, 'nope.txt', { mustExist: true }), { code: 'ENOENT' })
  })

  it('mustExist accepts an existing path', async () => {
    assert.equal(await fs.resolveInside(root, 'real/file.txt', { mustExist: true }), join(realpathSync(root), 'real', 'file.txt'))
  })

  it('when the root does not exist yet, only the lexical check runs', async () => {
    const missing = join(sandbox, 'not-yet')
    assert.equal(await fs.resolveInside(missing, 'a/b.txt'), resolve(missing, 'a/b.txt'))
    assert.equal(fs.resolveInsideSync(missing, 'a/b.txt'), resolve(missing, 'a/b.txt'))
    await assert.rejects(fs.resolveInside(missing, '../x'), { code: 'EOUTSIDE' })
  })
})
