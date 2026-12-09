import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { local, quarantine, restoreQuarantine, setVisibilityMany } from '../src/index.ts'
import type { Disk } from '../src/index.ts'

async function withRoot(run: (root: string, dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-maintenance-'))
  try {
    await run(join(dir, 'root'), dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const text = async (disk: Disk, path: string): Promise<string> => new TextDecoder().decode(await disk.get(path))

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<void> {
  let caught: unknown
  try {
    await promise
  } catch (error) {
    caught = error
  }
  assert.ok(isFactoriaError(caught) && caught.code === code, `expected ${code}, got ${String(caught)}`)
}

test('setVisibilityMany: a dry run counts the changes and changes nothing', async () => {
  await withRoot(async (root) => {
    const disk = local({ root, visibility: 'private' })
    await disk.put('a.txt', 'a')
    await disk.put('b.txt', 'b', { visibility: 'public' })
    const report = await setVisibilityMany(disk, ['a.txt', 'b.txt'], { visibility: 'public' })
    assert.deepEqual({ checked: report.checked, changed: report.changed, wouldChange: report.wouldChange, failed: report.failed.length }, { checked: 2, changed: 0, wouldChange: 1, failed: 0 })
    assert.equal(await disk.getVisibility('a.txt'), 'private')
  })
})

test('setVisibilityMany: a real run changes the paths that differ and reports them', async () => {
  await withRoot(async (root) => {
    const disk = local({ root, visibility: 'private' })
    await disk.put('a.txt', 'a')
    await disk.put('b.txt', 'b')
    const report = await setVisibilityMany(disk, ['a.txt', 'b.txt'], { visibility: 'public', dryRun: false })
    assert.equal(report.changed, 2)
    assert.equal(await disk.getVisibility('a.txt'), 'public')
    assert.equal(await disk.getVisibility('b.txt'), 'public')
  })
})

test('setVisibilityMany: a failing path is recorded and the others still change', async () => {
  await withRoot(async (root) => {
    const disk = local({ root, visibility: 'private' })
    await disk.put('a.txt', 'a')
    await disk.put('c.txt', 'c')
    const report = await setVisibilityMany(disk, ['a.txt', 'missing.txt', 'c.txt'], { visibility: 'public', dryRun: false })
    assert.equal(report.changed, 2)
    assert.deepEqual(report.failed.map((failure) => failure.path), ['missing.txt'])
    assert.equal(await disk.getVisibility('c.txt'), 'public')
  })
})

test('setVisibilityMany: never calls setVisibility on a dry run (fake disk)', async () => {
  const calls: string[] = []
  const fake: Disk = {
    visibility: 'private',
    put: async () => {},
    get: async () => new Uint8Array(),
    stream: async () => new ReadableStream<Uint8Array>(),
    exists: async () => true,
    delete: async () => {},
    url: (path) => path,
    temporaryUrl: async (path) => path,
    getVisibility: async (path) => (path === 'x' ? 'public' : 'private'),
    setVisibility: async (path) => {
      calls.push(path)
    },
  }
  const dry = await setVisibilityMany(fake, ['x', 'y'], { visibility: 'public' })
  assert.equal(dry.wouldChange, 1)
  assert.deepEqual(calls, [])
  await setVisibilityMany(fake, ['x', 'y'], { visibility: 'public', dryRun: false })
  assert.deepEqual(calls, ['y'])
})

test('setVisibilityMany: a disk without setVisibility is refused with FCT_E140', async () => {
  const fake = { visibility: 'private', getVisibility: async () => 'private' } as unknown as Disk
  await rejectsWith(setVisibilityMany(fake, ['x'], { visibility: 'public', dryRun: false }), 'FCT_E140')
})

test('quarantine and restoreQuarantine: a round trip gives back the same bytes', async () => {
  await withRoot(async (root) => {
    const disk = local({ root })
    await disk.put('reports/a.txt', 'first')
    await disk.put('reports/b.bin', new Uint8Array([1, 2, 3, 4]))
    const run = await quarantine(disk, ['reports/a.txt', 'reports/b.bin', 'reports/none.txt'], { runId: 'run-1', apply: true, data: (path) => ({ seen: path }) })
    assert.deepEqual(run.skipped, [{ path: 'reports/none.txt', reason: 'missing' }])
    assert.equal(run.moved.length, 2)
    assert.equal(await disk.exists('reports/a.txt'), false)
    assert.equal(await disk.exists('reports/b.bin'), false)

    const manifest = JSON.parse(await readFile(join(root, 'quarantine', 'run-1', 'manifest.json'), 'utf8')) as { version: number; entries: Array<{ path: string; data: unknown }> }
    assert.equal(manifest.version, 1)
    assert.deepEqual(manifest.entries.map((entry) => entry.path).toSorted(), ['reports/a.txt', 'reports/b.bin'])
    assert.deepEqual(manifest.entries.find((entry) => entry.path === 'reports/a.txt')?.data, { seen: 'reports/a.txt' })

    const restore = await restoreQuarantine(disk, run.manifestPath ?? '', { apply: true })
    assert.deepEqual(restore.restored.toSorted(), ['reports/a.txt', 'reports/b.bin'])
    assert.equal(await text(disk, 'reports/a.txt'), 'first')
    assert.deepEqual(await disk.get('reports/b.bin'), new Uint8Array([1, 2, 3, 4]))
    assert.equal(await disk.exists('quarantine/run-1/reports/a.txt'), false, 'the quarantined copy is removed after restore')
  })
})

test('quarantine without apply writes nothing and returns the plan', async () => {
  await withRoot(async (root) => {
    const disk = local({ root })
    await disk.put('a.txt', 'a')
    const plan = await quarantine(disk, ['a.txt', 'gone.txt'], { runId: 'dry' })
    assert.deepEqual(plan.moved, [{ path: 'a.txt', quarantined: 'quarantine/dry/a.txt' }])
    assert.equal(plan.manifestPath, 'quarantine/dry/manifest.json')
    assert.equal(await disk.exists('a.txt'), true)
    assert.deepEqual(await readdir(root), ['a.txt'], 'no quarantine folder was created')
  })
})

test('quarantine: a copy that does not verify is failed and its original is kept', async () => {
  await withRoot(async (root) => {
    const real = local({ root })
    await real.put('keep.txt', 'original bytes')
    // A disk whose copy writes the wrong bytes: verification must catch it.
    const corrupt: Disk = {
      ...real,
      visibility: 'private',
      copy: async (from, to) => real.put(to, 'corrupted'),
      put: (path, contents, options) => real.put(path, contents, options),
      get: (path) => real.get(path),
      stream: (path) => real.stream(path),
      exists: (path) => real.exists(path),
      delete: (path) => real.delete(path),
      stat: (path) => real.stat!(path),
      url: (path) => real.url(path),
      temporaryUrl: (path, seconds) => real.temporaryUrl(path, seconds),
    }
    const report = await quarantine(corrupt, ['keep.txt'], { runId: 'bad', apply: true })
    assert.equal(report.failed.length, 1)
    assert.equal(report.moved.length, 0)
    assert.equal(await text(real, 'keep.txt'), 'original bytes', 'the original was not deleted')
    assert.equal(await real.exists('quarantine/bad/keep.txt'), false, 'the bad copy was removed')
  })
})

test('restoreQuarantine refuses a tampered manifest with ../ before touching any file', async () => {
  await withRoot(async (root) => {
    const disk = local({ root })
    await disk.put('secret.txt', 'secret')
    const run = await quarantine(disk, ['secret.txt'], { runId: 'tamper', apply: true })
    const manifestFile = join(root, 'quarantine', 'tamper', 'manifest.json')
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8')) as { entries: Array<{ path: string; quarantined: string }> }
    manifest.entries[0]!.path = '../../outside.txt'
    await writeFile(manifestFile, JSON.stringify(manifest))
    await rejectsWith(restoreQuarantine(disk, run.manifestPath ?? '', { apply: true }), 'FCT_E104')
    await assert.rejects(stat(join(root, '..', 'outside.txt')), { code: 'ENOENT' })
  })
})

test('restoreQuarantine skips a path whose original exists again', async () => {
  await withRoot(async (root) => {
    const disk = local({ root })
    await disk.put('a.txt', 'old')
    const run = await quarantine(disk, ['a.txt'], { runId: 'clash', apply: true })
    await disk.put('a.txt', 'new')
    const restore = await restoreQuarantine(disk, run.manifestPath ?? '', { apply: true })
    assert.deepEqual(restore.skipped, [{ path: 'a.txt', reason: 'exists' }])
    assert.equal(await text(disk, 'a.txt'), 'new')
  })
})

test('restoreQuarantine without apply writes nothing', async () => {
  await withRoot(async (root) => {
    const disk = local({ root })
    await disk.put('a.txt', 'a')
    const run = await quarantine(disk, ['a.txt'], { runId: 'plan', apply: true })
    const plan = await restoreQuarantine(disk, run.manifestPath ?? '')
    assert.deepEqual(plan.restored, ['a.txt'])
    assert.equal(await disk.exists('a.txt'), false)
    assert.equal(await disk.exists('quarantine/plan/a.txt'), true)
  })
})

test('quarantine: the default run id is a UTC timestamp and six hex digits', async () => {
  await withRoot(async (root) => {
    const disk = local({ root })
    await disk.put('a.txt', 'a')
    const plan = await quarantine(disk, ['a.txt'])
    assert.match(plan.runId, /^\d{8}T\d{6}Z-[0-9a-f]{6}$/)
  })
})

test('quarantine and restoreQuarantine: records and restores visibility, and honours RestoreOptions.visibility override', async () => {
  await withRoot(async (root) => {
    const disk = local({ root })
    await disk.put('pub.txt', 'public-data', { visibility: 'public' })
    await disk.put('priv.txt', 'private-data', { visibility: 'private' })

    const run = await quarantine(disk, ['pub.txt', 'priv.txt'], { runId: 'vis-run', apply: true })
    const manifestPath = run.manifestPath ?? ''
    const manifest = JSON.parse(await readFile(join(root, 'quarantine', 'vis-run', 'manifest.json'), 'utf8')) as {
      entries: Array<{ path: string; visibility?: string }>
    }
    assert.equal(manifest.entries.find((e) => e.path === 'pub.txt')?.visibility, 'public')
    assert.equal(manifest.entries.find((e) => e.path === 'priv.txt')?.visibility, 'private')

    const restored = await restoreQuarantine(disk, manifestPath, { apply: true })
    assert.deepEqual(restored.restored.toSorted(), ['priv.txt', 'pub.txt'])
    assert.equal(await disk.getVisibility('pub.txt'), 'public')
    assert.equal(await disk.getVisibility('priv.txt'), 'private')

    // Re-quarantine and override visibility on restore
    const run2 = await quarantine(disk, ['pub.txt', 'priv.txt'], { runId: 'vis-override', apply: true })
    await restoreQuarantine(disk, run2.manifestPath ?? '', { apply: true, visibility: 'private' })
    assert.equal(await disk.getVisibility('pub.txt'), 'private')
    assert.equal(await disk.getVisibility('priv.txt'), 'private')
  })
})

test('restoreQuarantine works with old manifests that lack visibility', async () => {
  await withRoot(async (root) => {
    const disk = local({ root })
    await disk.put('old.txt', 'legacy', { visibility: 'public' })
    const run = await quarantine(disk, ['old.txt'], { runId: 'legacy-run', apply: true })
    const manifestFile = join(root, 'quarantine', 'legacy-run', 'manifest.json')
    const raw = JSON.parse(await readFile(manifestFile, 'utf8')) as { entries: Array<Record<string, unknown>> }
    delete raw.entries[0]!.visibility
    await writeFile(manifestFile, JSON.stringify(raw))

    const report = await restoreQuarantine(disk, run.manifestPath ?? '', { apply: true })
    assert.deepEqual(report.restored, ['old.txt'])
    assert.equal(await text(disk, 'old.txt'), 'legacy')
  })
})
