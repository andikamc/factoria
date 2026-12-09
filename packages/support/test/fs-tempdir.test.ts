import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, existsSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import * as fs from '../src/fs.ts'

const posix = process.platform !== 'win32'
const sandbox = mkdtempSync(join(tmpdir(), 'support-tempdir-'))

before(() => mkdirSync(sandbox, { recursive: true }))
after(() => rmSync(sandbox, { recursive: true, force: true }))

describe('withTempDir and withTempDirSync', () => {
  it('creates the directory under options.dir and removes it after work resolves', async () => {
    let seen = ''
    const result = await fs.withTempDir('wt-', async (path) => {
      seen = path
      writeFileSync(join(path, 'f.txt'), 'x')
      assert.ok(existsSync(path))
      return 'done'
    }, { dir: sandbox })
    assert.equal(result, 'done')
    assert.ok(seen.startsWith(join(sandbox, 'wt-')))
    assert.equal(existsSync(seen), false)
  })

  it('removes the directory when work throws, and rethrows', async () => {
    let seen = ''
    await assert.rejects(
      fs.withTempDir('wt-', (path) => { seen = path; throw new Error('boom') }, { dir: sandbox }),
      { message: 'boom' },
    )
    assert.equal(existsSync(seen), false)
  })

  it('the sync variant removes the directory after work and after a throw', () => {
    let seen = ''
    assert.equal(fs.withTempDirSync('wts-', (path) => { seen = path; return 7 }, { dir: sandbox }), 7)
    assert.equal(existsSync(seen), false)
    assert.throws(() => fs.withTempDirSync('wts-', (path) => { seen = path; throw new Error('sync boom') }, { dir: sandbox }), { message: 'sync boom' })
    assert.equal(existsSync(seen), false)
  })

  it('defaults to os.tmpdir() when no dir is given', async () => {
    const path = await fs.withTempDir('wt-default-', (p) => p)
    assert.ok(path.startsWith(tmpdir()) || path.startsWith(join(tmpdir(), 'wt-default-')))
    assert.equal(existsSync(path), false)
  })
})

describe('makeTempDir and makeTempDirSync', () => {
  it('await using removes the directory at scope end', async () => {
    let seen = ''
    async function scope(): Promise<void> {
      await using dir = await fs.makeTempDir('md-', { dir: sandbox })
      seen = dir.path
      writeFileSync(join(dir.path, 'a'), 'a')
      assert.ok(existsSync(seen))
    }
    await scope()
    assert.equal(existsSync(seen), false)
  })

  it('using removes the directory at scope end (sync)', () => {
    let seen = ''
    function scope(): void {
      using dir = fs.makeTempDirSync('mds-', { dir: sandbox })
      seen = dir.path
      assert.ok(existsSync(seen))
    }
    scope()
    assert.equal(existsSync(seen), false)
  })

  it('the directory is mode 0700 by default and honours options.mode', { skip: !posix }, async () => {
    await using dir = await fs.makeTempDir('mode-', { dir: sandbox })
    assert.equal(statSync(dir.path).mode & 0o777, 0o700)
    await using wide = await fs.makeTempDir('mode-wide-', { dir: sandbox, mode: 0o750 })
    assert.equal(statSync(wide.path).mode & 0o777, 0o750)
  })

  it('the sync variant is mode 0700 by default', { skip: !posix }, () => {
    using dir = fs.makeTempDirSync('modes-', { dir: sandbox })
    assert.equal(statSync(dir.path).mode & 0o777, 0o700)
  })
})
