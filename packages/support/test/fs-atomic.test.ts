import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from '@factoria-js/support/fs'
import * as nodeFsPromises from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it, mock } from 'node:test'
import * as fs from '../src/fs.ts'

const posix = process.platform !== 'win32'
const sandbox = mkdtempSync(join(tmpdir(), 'support-atomic-'))
let counter = 0
const caseDir = (): string => {
  const dir = join(sandbox, `case-${counter++}`)
  mkdirSync(dir)
  return dir
}
const modeOf = (path: string): number => statSync(path).mode & 0o777
const tempsIn = (dir: string): string[] => readdirSync(dir).filter((name) => name.endsWith('.tmp'))

/** Spies on `FileHandle.prototype.sync`, the call that `fsync` makes for the file and for the directory. */
async function syncSpy(): Promise<{ mock: { callCount: () => number; restore: () => void } }> {
  const probe = await nodeFsPromises.open(join(sandbox, 'probe'), 'w')
  const proto = Object.getPrototypeOf(probe) as { sync: () => Promise<void> }
  await probe.close()
  return mock.method(proto, 'sync') as unknown as { mock: { callCount: () => number; restore: () => void } }
}

before(() => mkdirSync(sandbox, { recursive: true }))
after(() => rmSync(sandbox, { recursive: true, force: true }))

describe('writeFileAtomic keeps the mode of the file it replaces', { skip: !posix }, () => {
  it('a 0600 target stays 0600 (async)', async () => {
    const file = join(caseDir(), '.env')
    writeFileSync(file, 'OLD=1')
    chmodSync(file, 0o600)
    await fs.writeFileAtomic(file, 'NEW=2')
    assert.equal(readFileSync(file, 'utf8'), 'NEW=2')
    assert.equal(modeOf(file), 0o600)
  })

  it('a 0600 target stays 0600 (sync)', () => {
    const file = join(caseDir(), '.env')
    writeFileSync(file, 'OLD=1')
    chmodSync(file, 0o600)
    fs.writeFileAtomicSync(file, 'NEW=2')
    assert.equal(readFileSync(file, 'utf8'), 'NEW=2')
    assert.equal(modeOf(file), 0o600)
  })

  it('a 0640 target keeps 0640 whatever the umask', async () => {
    const file = join(caseDir(), 'shared.txt')
    writeFileSync(file, 'x')
    chmodSync(file, 0o640)
    const previous = process.umask(0o077)
    try {
      await fs.writeFileAtomic(file, 'y')
    } finally {
      process.umask(previous)
    }
    assert.equal(modeOf(file), 0o640)
  })

  it('mode option applies to a new file, overriding the umask default', async () => {
    const file = join(caseDir(), 'new.txt')
    const previous = process.umask(0o077)
    try {
      await fs.writeFileAtomic(file, 'made', { mode: 0o640 })
    } finally {
      process.umask(previous)
    }
    assert.equal(readFileSync(file, 'utf8'), 'made')
    assert.equal(modeOf(file), 0o640)
  })

  it('mode option overrides the existing target mode', async () => {
    const file = join(caseDir(), 'override.txt')
    writeFileSync(file, 'x')
    chmodSync(file, 0o600)
    await fs.writeFileAtomic(file, 'y', { mode: 0o644 })
    assert.equal(modeOf(file), 0o644)
  })

  it('mode option applies to a new file in the sync variant', () => {
    const file = join(caseDir(), 'new-sync.txt')
    fs.writeFileAtomicSync(file, 'made', { mode: 0o640 })
    assert.equal(modeOf(file), 0o640)
  })
})

describe('writeFileAtomic fsync option', () => {
  it('without fsync nothing is synced', async () => {
    const file = join(caseDir(), 'plain.txt')
    const spy = await syncSpy()
    try {
      await fs.writeFileAtomic(file, 'fast')
      assert.equal(spy.mock.callCount(), 0)
    } finally {
      spy.mock.restore()
    }
    assert.equal(readFileSync(file, 'utf8'), 'fast')
  })

  it('fsync syncs the file and then the directory', { skip: !posix }, async () => {
    const dir = caseDir()
    const file = join(dir, 'durable.txt')
    const spy = await syncSpy()
    try {
      await fs.writeFileAtomic(file, 'durable', { fsync: true })
      assert.equal(spy.mock.callCount(), 2)
    } finally {
      spy.mock.restore()
    }
    assert.equal(readFileSync(file, 'utf8'), 'durable')
    assert.deepEqual(tempsIn(dir), [])
  })

  it('fsync writes correct content and leaves no temp file in the sync variant', () => {
    const dir = caseDir()
    const file = join(dir, 'durable-sync.txt')
    fs.writeFileAtomicSync(file, 'durable', { fsync: true })
    assert.equal(readFileSync(file, 'utf8'), 'durable')
    assert.deepEqual(tempsIn(dir), [])
  })
})
