import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync, readdirSync, symlinkSync } from 'node:fs'
import * as nodeFs from 'node:fs'
import * as nodeFsPromises from 'node:fs/promises'
import nodeFsDefault from 'node:fs'
import nodeFsPromisesDefault from 'node:fs/promises'
import { EOL, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
import * as fs from '../src/fs.ts'
import * as fsPromises from '../src/fs-promises.ts'

const root = resolve(import.meta.dirname, '..', '..', '..')
const sandbox = mkdtempSync(join(tmpdir(), 'support-fs-'))
const fresh = (name: string): string => join(sandbox, name)

/** Names this module adds on top of `node:fs`. Each must be absent from `node:fs`, so nothing is shadowed. */
const ADDED_SYNC_AND_ASYNC = [
  'pathExists', 'ensureDir', 'ensureFile', 'ensureSymlink', 'ensureLink', 'emptyDir', 'copy', 'move', 'remove', 'walk', 'expandGlob',
  'readTextFile', 'writeTextFile', 'readJsonFile', 'writeJsonFile', 'unwrapDir', 'writeFileAtomic',
  'resolveInside', 'writeStreamAtomic', 'withFileLock', 'makeTempDir', 'withTempDir',
]
const ADDED_ALL = [...ADDED_SYNC_AND_ASYNC, ...ADDED_SYNC_AND_ASYNC.map((name) => `${name}Sync`)]

before(() => mkdirSync(sandbox, { recursive: true }))
after(() => rmSync(sandbox, { recursive: true, force: true }))

describe('fs: re-exports node:fs unchanged', () => {
  it('re-exports the same function objects', () => {
    assert.equal(fs.readFileSync, nodeFs.readFileSync)
    assert.equal(fs.writeFileSync, nodeFs.writeFileSync)
    assert.equal(fs.createReadStream, nodeFs.createReadStream)
    assert.equal(fs.readFile, nodeFs.readFile)
  })

  it('re-exports the constants object', () => {
    assert.equal(fs.constants, nodeFs.constants)
  })

  it('re-exports the default export', () => {
    assert.equal(fs.default, nodeFsDefault)
  })

  it('exports every name of node:fs', () => {
    for (const name of Object.keys(nodeFs)) assert.ok(name in fs, `missing ${name}`)
  })

  it('the promises module re-exports node:fs/promises unchanged', () => {
    assert.equal(fsPromises.readFile, nodeFsPromises.readFile)
    assert.equal(fsPromises.constants, nodeFsPromises.constants)
    assert.equal(fsPromises.default, nodeFsPromisesDefault)
    for (const name of Object.keys(nodeFsPromises)) assert.ok(name in fsPromises, `missing ${name}`)
  })
})

describe('fs: no addition shadows node:fs', () => {
  it('no added name exists on node:fs', () => {
    for (const name of ADDED_ALL) assert.ok(!(name in nodeFs), `${name} shadows node:fs`)
  })

  it('no added async name exists on node:fs/promises', () => {
    for (const name of ADDED_SYNC_AND_ASYNC) assert.ok(!(name in nodeFsPromises), `${name} shadows node:fs/promises`)
  })

  it('exists stays the callback function from node:fs', () => {
    assert.equal(fs.exists, nodeFs.exists)
  })
})

describe('fs: pathExists', () => {
  const file = fresh('exists.txt')
  const dir = fresh('exists-dir')
  before(() => {
    writeFileSync(file, 'x')
    mkdirSync(dir, { recursive: true })
  })

  it('is false for a missing path', async () => {
    assert.equal(await fs.pathExists(fresh('nope')), false)
    assert.equal(fs.pathExistsSync(fresh('nope')), false)
  })

  it('is true for a file and a directory', async () => {
    assert.equal(await fs.pathExists(file), true)
    assert.equal(await fs.pathExists(dir), true)
    assert.equal(fs.pathExistsSync(file), true)
    assert.equal(fs.pathExistsSync(dir), true)
  })

  it('isFile and isDirectory narrow the result', async () => {
    assert.equal(await fs.pathExists(file, { isFile: true }), true)
    assert.equal(await fs.pathExists(file, { isDirectory: true }), false)
    assert.equal(await fs.pathExists(dir, { isDirectory: true }), true)
    assert.equal(await fs.pathExists(dir, { isFile: true }), false)
    assert.equal(fs.pathExistsSync(file, { isDirectory: true }), false)
    assert.equal(fs.pathExistsSync(dir, { isDirectory: true }), true)
  })

  it('isReadable checks read access', async () => {
    assert.equal(await fs.pathExists(file, { isReadable: true }), true)
    assert.equal(fs.pathExistsSync(file, { isReadable: true }), true)
  })

  it('a dangling symlink is false', async () => {
    const link = fresh('dangling')
    symlinkSync(fresh('target-missing'), link)
    assert.equal(await fs.pathExists(link), false)
    assert.equal(fs.pathExistsSync(link), false)
  })
})

describe('fs: ensureDir and ensureFile', () => {
  it('ensureDir creates nested directories and is idempotent', async () => {
    const dir = fresh('a/b/c')
    await fs.ensureDir(dir)
    await fs.ensureDir(dir)
    assert.equal(fs.statSync(dir).isDirectory(), true)
    fs.ensureDirSync(dir)
    fs.ensureDirSync(dir)
    assert.equal(fs.statSync(dir).isDirectory(), true)
  })

  it('ensureFile creates a missing file and keeps an existing one', async () => {
    const file = fresh('ef/one.txt')
    await fs.ensureFile(file)
    assert.equal(readFileSync(file, 'utf8'), '')
    writeFileSync(file, 'kept')
    await fs.ensureFile(file)
    assert.equal(readFileSync(file, 'utf8'), 'kept')
    fs.ensureFileSync(file)
    assert.equal(readFileSync(file, 'utf8'), 'kept')
    const other = fresh('ef/two.txt')
    fs.ensureFileSync(other)
    assert.equal(readFileSync(other, 'utf8'), '')
  })
})

describe('fs: ensureSymlink and ensureLink', () => {
  it('ensureSymlink creates a link once and keeps an existing entry', async () => {
    const target = fresh('sl-target')
    writeFileSync(target, 'data')
    const link = fresh('sl/link')
    await fs.ensureSymlink(target, link)
    assert.equal(readFileSync(link, 'utf8'), 'data')
    await fs.ensureSymlink(fresh('other'), link)
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true)
    const linkSyncPath = fresh('sl/link-sync')
    fs.ensureSymlinkSync(target, linkSyncPath)
    fs.ensureSymlinkSync(fresh('other2'), linkSyncPath)
    assert.equal(readFileSync(linkSyncPath, 'utf8'), 'data')
  })

  it('ensureLink creates a hard link once', async () => {
    const existing = fresh('hl-target')
    writeFileSync(existing, 'hard')
    const link = fresh('hl/copy')
    await fs.ensureLink(existing, link)
    assert.equal(readFileSync(link, 'utf8'), 'hard')
    const other = fresh('hl/copy-sync')
    fs.ensureLinkSync(existing, other)
    fs.ensureLinkSync(fresh('missing'), other)
    assert.equal(readFileSync(other, 'utf8'), 'hard')
  })
})

describe('fs: emptyDir', () => {
  it('creates a missing directory', async () => {
    const dir = fresh('empty-missing')
    await fs.emptyDir(dir)
    assert.deepEqual(readdirSync(dir), [])
    fs.emptyDirSync(fresh('empty-missing-sync'))
    assert.deepEqual(readdirSync(fresh('empty-missing-sync')), [])
  })

  it('deletes contents of a full directory and keeps the directory', async () => {
    const dir = fresh('empty-full')
    mkdirSync(join(dir, 'sub/deep'), { recursive: true })
    writeFileSync(join(dir, 'a.txt'), 'a')
    writeFileSync(join(dir, 'sub/deep/b.txt'), 'b')
    await fs.emptyDir(dir)
    assert.deepEqual(readdirSync(dir), [])
    mkdirSync(join(dir, 'again'))
    fs.emptyDirSync(dir)
    assert.deepEqual(readdirSync(dir), [])
  })
})

/** A small tree with one nested file, for the copy tests. */
function buildTree(name: string): string {
  const src = fresh(name)
  mkdirSync(join(src, 'nested'), { recursive: true })
  writeFileSync(join(src, 'top.txt'), 'top')
  writeFileSync(join(src, 'nested/inner.txt'), 'inner')
  return src
}

describe('fs: copy and copySync', () => {
  it('copies a tree recursively', async () => {
    const src = buildTree('copy-src')
    const dest = fresh('copy-dest')
    await fs.copy(src, dest)
    assert.equal(readFileSync(join(dest, 'nested/inner.txt'), 'utf8'), 'inner')
    fs.copySync(src, fresh('copy-dest-sync'))
    assert.equal(readFileSync(join(fresh('copy-dest-sync'), 'top.txt'), 'utf8'), 'top')
  })

  it('refuses an existing destination without overwrite', async () => {
    const src = buildTree('copy-exists-src')
    const dest = fresh('copy-exists-dest')
    mkdirSync(dest)
    await assert.rejects(fs.copy(src, dest), { code: 'EEXIST' })
    assert.throws(() => fs.copySync(src, dest), { code: 'EEXIST' })
  })

  it('overwrites an existing destination when asked', async () => {
    const src = buildTree('copy-ow-src')
    const dest = fresh('copy-ow-dest')
    mkdirSync(dest)
    writeFileSync(join(dest, 'top.txt'), 'old')
    await fs.copy(src, dest, { overwrite: true })
    assert.equal(readFileSync(join(dest, 'top.txt'), 'utf8'), 'top')
    fs.copySync(src, dest, { overwrite: true })
    assert.equal(readFileSync(join(dest, 'top.txt'), 'utf8'), 'top')
  })

  it('refuses to copy a path into itself', async () => {
    const src = buildTree('copy-self')
    await assert.rejects(fs.copy(src, join(src, 'inside')), /into itself/)
    assert.throws(() => fs.copySync(src, join(src, 'inside')), /into itself/)
  })
})

describe('fs: move and moveSync', () => {
  it('moves a file and removes the source', async () => {
    const src = fresh('mv-src.txt')
    writeFileSync(src, 'moved')
    await fs.move(src, fresh('mv-dest.txt'))
    assert.equal(existsSync(src), false)
    assert.equal(readFileSync(fresh('mv-dest.txt'), 'utf8'), 'moved')
    const src2 = fresh('mv-src2.txt')
    writeFileSync(src2, 'sync')
    fs.moveSync(src2, fresh('mv-dest2.txt'))
    assert.equal(readFileSync(fresh('mv-dest2.txt'), 'utf8'), 'sync')
  })

  it('refuses an existing destination without overwrite, and replaces it with overwrite', async () => {
    const src = fresh('mv-ow-src.txt')
    const dest = fresh('mv-ow-dest.txt')
    writeFileSync(src, 'new')
    writeFileSync(dest, 'old')
    await assert.rejects(fs.move(src, dest), { code: 'EEXIST' })
    assert.equal(readFileSync(dest, 'utf8'), 'old')
    await fs.move(src, dest, { overwrite: true })
    assert.equal(readFileSync(dest, 'utf8'), 'new')
    const src2 = fresh('mv-ow-src2.txt')
    writeFileSync(src2, 'sync-new')
    assert.throws(() => fs.moveSync(src2, dest), { code: 'EEXIST' })
    fs.moveSync(src2, dest, { overwrite: true })
    assert.equal(readFileSync(dest, 'utf8'), 'sync-new')
  })

  it('moves a directory tree', async () => {
    const src = fresh('mv-dir')
    mkdirSync(join(src, 'n'), { recursive: true })
    writeFileSync(join(src, 'n/f.txt'), 'deep')
    await fs.move(src, fresh('mv-dir-dest'))
    assert.equal(readFileSync(join(fresh('mv-dir-dest'), 'n/f.txt'), 'utf8'), 'deep')
    assert.equal(existsSync(src), false)
  })

  it('refuses to move a path into itself', async () => {
    const src = fresh('mv-self')
    mkdirSync(src)
    await assert.rejects(fs.move(src, join(src, 'x')), /into itself/)
    assert.throws(() => fs.moveSync(src, join(src, 'x')), /into itself/)
  })
})

describe('fs: remove and removeSync', () => {
  it('removes a tree, and a missing path is not an error', async () => {
    const dir = fresh('rm-tree')
    mkdirSync(join(dir, 'x'), { recursive: true })
    writeFileSync(join(dir, 'x/y.txt'), 'y')
    await fs.remove(dir)
    assert.equal(existsSync(dir), false)
    await fs.remove(fresh('rm-missing'))
    fs.removeSync(fresh('rm-missing-sync'))
    const file = fresh('rm-file')
    writeFileSync(file, 'f')
    fs.removeSync(file)
    assert.equal(existsSync(file), false)
  })
})

describe('fs: walk and walkSync', () => {
  const tree = fresh('walk-tree')
  before(() => {
    mkdirSync(join(tree, 'a/b/c'), { recursive: true })
    mkdirSync(join(tree, 'skipme'), { recursive: true })
    writeFileSync(join(tree, 'root.ts'), '')
    writeFileSync(join(tree, 'a/mid.mjs'), '')
    writeFileSync(join(tree, 'a/b/deep.ts'), '')
    writeFileSync(join(tree, 'a/b/c/deeper.ts'), '')
    writeFileSync(join(tree, 'skipme/hidden.ts'), '')
    writeFileSync(join(tree, 'notes.md'), '')
  })

  it('yields files and directories with the flags set', async () => {
    const entries: fs.FsWalkEntry[] = []
    for await (const entry of fs.walk(tree, { includeDirs: true, maxDepth: 1 })) entries.push(entry)
    const dir = entries.find((entry) => entry.name === 'a')
    assert.equal(dir?.isDirectory, true)
    assert.equal(dir?.isFile, false)
    assert.equal(dir?.isSymlink, false)
    const file = entries.find((entry) => entry.name === 'root.ts')
    assert.equal(file?.isFile, true)
    assert.equal(file?.path, join(tree, 'root.ts'))
    assert.equal(entries.some((entry) => entry.name === 'deep.ts'), false)
  })

  it('maxDepth limits how far it descends (1 = direct children only)', () => {
    const names = [...fs.walkSync(tree, { maxDepth: 2, includeDirs: false })].map((entry) => entry.name)
    assert.ok(names.includes('mid.mjs'))
    assert.equal(names.includes('deep.ts'), false)
    assert.equal(names.includes('deeper.ts'), false)
  })

  it('exts keeps only listed extensions, and includeFiles false drops files', async () => {
    const names: string[] = []
    for await (const entry of fs.walk(tree, { exts: ['.ts'] })) names.push(entry.name)
    assert.ok(names.includes('root.ts'))
    assert.equal(names.includes('mid.mjs'), false)
    assert.equal(names.includes('notes.md'), false)
    const dirsOnly = [...fs.walkSync(tree, { includeFiles: false })].every((entry) => entry.isDirectory)
    assert.equal(dirsOnly, true)
  })

  it('skip prunes matching paths, and match keeps only matching paths', () => {
    const names = [...fs.walkSync(tree, { skip: [/skipme/], includeDirs: false })].map((entry) => entry.name)
    assert.equal(names.includes('hidden.ts'), false)
    const matched = [...fs.walkSync(tree, { match: [/mid/], includeDirs: false })].map((entry) => entry.name)
    assert.deepEqual(matched, ['mid.mjs'])
  })

  it('a missing root throws', async () => {
    await assert.rejects(async () => {
      for await (const entry of fs.walk(fresh('walk-missing'))) void entry
    })
  })
})

describe('fs: expandGlob and expandGlobSync', () => {
  const tree = fresh('glob-tree')
  before(() => {
    mkdirSync(join(tree, 'src/nested'), { recursive: true })
    writeFileSync(join(tree, 'src/a.ts'), '')
    writeFileSync(join(tree, 'src/nested/b.ts'), '')
    writeFileSync(join(tree, 'src/skip.ts'), '')
    writeFileSync(join(tree, 'readme.md'), '')
  })

  it('yields files matching a pattern, relative to cwd', async () => {
    const found: string[] = []
    for await (const entry of fs.expandGlob('src/**/*.ts', { cwd: tree, exclude: ['src/skip.ts'] })) {
      assert.equal(entry.isFile, true)
      found.push(entry.path)
    }
    assert.deepEqual(found.toSorted(), ['src/a.ts', 'src/nested/b.ts'])
  })

  it('the sync variant returns the same matches', () => {
    const found = [...fs.expandGlobSync('src/**/*.ts', { cwd: tree, exclude: ['src/skip.ts'] })].map((entry) => entry.path)
    assert.deepEqual(found.toSorted(), ['src/a.ts', 'src/nested/b.ts'])
  })
})

describe('fs: text files', () => {
  it('readTextFile normalizes CRLF and CR to LF', async () => {
    const file = fresh('text-crlf.txt')
    writeFileSync(file, 'one\r\ntwo\rthree\n')
    assert.equal(await fs.readTextFile(file), 'one\ntwo\nthree\n')
    assert.equal(fs.readTextFileSync(file), 'one\ntwo\nthree\n')
  })

  it('writeTextFile uses the eol option, and defaults to the OS EOL', async () => {
    const lf = fresh('text-lf.txt')
    await fs.writeTextFile(lf, 'a\r\nb\n', { eol: '\n' })
    assert.equal(readFileSync(lf, 'utf8'), 'a\nb\n')
    const crlf = fresh('text-crlf-out.txt')
    fs.writeTextFileSync(crlf, 'a\nb', { eol: '\r\n' })
    assert.equal(readFileSync(crlf, 'utf8'), 'a\r\nb')
    const dflt = fresh('text-default.txt')
    await fs.writeTextFile(dflt, 'x\ny')
    assert.equal(readFileSync(dflt, 'utf8'), `x${EOL}y`)
  })
})

describe('fs: JSON files', () => {
  it('round-trips data with two-space indent and a trailing newline', async () => {
    const file = fresh('data.json')
    await fs.writeJsonFile(file, { a: 1, b: [true] })
    assert.equal(readFileSync(file, 'utf8'), '{\n  "a": 1,\n  "b": [\n    true\n  ]\n}\n')
    assert.deepEqual(await fs.readJsonFile(file), { a: 1, b: [true] })
    const sync = fresh('data-sync.json')
    fs.writeJsonFileSync(sync, { n: 2 }, { spaces: 4 })
    assert.equal(readFileSync(sync, 'utf8'), '{\n    "n": 2\n}\n')
    assert.deepEqual(fs.readJsonFileSync(sync), { n: 2 })
  })

  it('ensureDir option creates the parent directory', async () => {
    const file = fresh('json-nested/deep/x.json')
    await fs.writeJsonFile(file, { ok: true }, { ensureDir: true })
    assert.deepEqual(fs.readJsonFileSync(file), { ok: true })
    const other = fresh('json-nested2/y.json')
    fs.writeJsonFileSync(other, [1], { ensureDir: true })
    assert.deepEqual(fs.readJsonFileSync(other), [1])
  })

  it('a bad JSON file throws an error whose message names the file', async () => {
    const file = fresh('bad.json')
    writeFileSync(file, '{ nope')
    await assert.rejects(fs.readJsonFile(file), (error: Error) => error.message.includes(file))
    assert.throws(() => fs.readJsonFileSync(file), (error: Error) => error.message.includes(file))
  })
})

describe('fs: unwrapDir and unwrapDirSync', () => {
  it('unwraps two levels of single directories', async () => {
    const dir = fresh('unwrap-async')
    mkdirSync(join(dir, 'one/two'), { recursive: true })
    writeFileSync(join(dir, 'one/two/file.txt'), 'f')
    const seed = await fs.unwrapDir(dir)
    assert.equal(seed, join(dir, 'one'))
    assert.deepEqual(readdirSync(dir), ['file.txt'])
    assert.equal(readFileSync(join(dir, 'file.txt'), 'utf8'), 'f')
  })

  it('returns undefined when there is nothing to unwrap', () => {
    const dir = fresh('unwrap-none')
    mkdirSync(dir)
    writeFileSync(join(dir, 'a.txt'), 'a')
    writeFileSync(join(dir, 'b.txt'), 'b')
    assert.equal(fs.unwrapDirSync(dir), undefined)
  })

  it('the sync variant unwraps two levels', () => {
    const dir = fresh('unwrap-sync')
    mkdirSync(join(dir, 'x/y'), { recursive: true })
    writeFileSync(join(dir, 'x/y/z.txt'), 'z')
    assert.equal(fs.unwrapDirSync(dir), join(dir, 'x'))
    assert.deepEqual(readdirSync(dir), ['z.txt'])
    assert.equal(readFileSync(join(dir, 'z.txt'), 'utf8'), 'z')
  })
})

/** The `.tmp` files left in a directory. */
function tempsIn(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.endsWith('.tmp'))
}

describe('fs: writeFileAtomic and writeFileAtomicSync', () => {
  it('writes the file and leaves no temp file on success', async () => {
    const dir = fresh('atomic')
    mkdirSync(dir)
    const file = join(dir, 'out.txt')
    await fs.writeFileAtomic(file, 'atomic')
    assert.equal(readFileSync(file, 'utf8'), 'atomic')
    assert.deepEqual(tempsIn(dir), [])
    fs.writeFileAtomicSync(file, 'sync')
    assert.equal(readFileSync(file, 'utf8'), 'sync')
    assert.deepEqual(tempsIn(dir), [])
  })

  it('leaves no temp file when the write fails', async () => {
    const dir = fresh('atomic-missing-parent')
    const file = join(dir, 'out.txt')
    await assert.rejects(fs.writeFileAtomic(file, 'x'), { code: 'ENOENT' })
    assert.equal(existsSync(dir), false)
    assert.throws(() => fs.writeFileAtomicSync(file, 'x'), { code: 'ENOENT' })
    assert.equal(existsSync(dir), false)
  })

  it('ensureDir option creates the parent first', async () => {
    const file = fresh('atomic-ensure/sub/out.txt')
    await fs.writeFileAtomic(file, 'made', { ensureDir: true })
    assert.equal(readFileSync(file, 'utf8'), 'made')
    fs.writeFileAtomicSync(fresh('atomic-ensure/sub/out2.txt'), 'made2', { ensureDir: true })
    assert.equal(readFileSync(fresh('atomic-ensure/sub/out2.txt'), 'utf8'), 'made2')
  })
})

describe('fs: package name resolution', () => {
  it('@factoria-js/support/fs and /fs/promises resolve from the repo root', () => {
    const script = `
      const fs = await import('@factoria-js/support/fs')
      const promises = await import('@factoria-js/support/fs/promises')
      console.log(JSON.stringify([typeof fs.readFileSync, typeof fs.pathExists, typeof promises.readFile, typeof promises.ensureDir]))
    `
    const out = execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', script], { cwd: root, encoding: 'utf8' })
    assert.deepEqual(JSON.parse(out.trim()), ['function', 'function', 'function', 'function'])
  })
})
