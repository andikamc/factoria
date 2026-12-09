import assert from 'node:assert/strict'
import { mkdtemp, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { filesystem, local, restrictVisibility } from '../src/index.ts'
import type { Filesystem } from '../src/index.ts'

async function withGuarded(run: (disk: Filesystem) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-restrict-'))
  try {
    const guarded = restrictVisibility(local({ root: join(dir, 'root') }), { publicPrefixes: ['uploads'] })
    await run(filesystem(guarded))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function rejectsWithReason(promise: Promise<unknown>, reason: string): Promise<void> {
  let caught: unknown
  try {
    await promise
  } catch (error) {
    caught = error
  }
  assert.ok(isFactoriaError(caught) && caught.code === 'FCT_E104' && caught.meta?.reason === reason, `expected FCT_E104 ${reason}, got ${String(caught)}`)
}

test('a public put inside a public prefix is allowed', async () => {
  await withGuarded(async (disk) => {
    await disk.put('uploads/a.txt', 'x', { visibility: 'public' })
    assert.equal(await disk.getVisibility('uploads/a.txt'), 'public')
  })
})

test('a public put outside the public prefixes is refused', async () => {
  await withGuarded(async (disk) => {
    await rejectsWithReason(disk.put('reports/a.txt', 'x', { visibility: 'public' }), 'visibility')
    assert.equal(await disk.exists('reports/a.txt'), false)
  })
})

test('a prefix does not match a sibling that only starts with the same characters', async () => {
  await withGuarded(async (disk) => {
    await rejectsWithReason(disk.put('uploads-private/x.txt', 'x', { visibility: 'public' }), 'visibility')
    await disk.put('uploads-private/x.txt', 'x')
    assert.equal(await disk.exists('uploads-private/x.txt'), true)
  })
})

test('setVisibility to public outside the prefixes is refused, inside is allowed', async () => {
  await withGuarded(async (disk) => {
    await disk.put('reports/a.txt', 'x')
    await rejectsWithReason(disk.setVisibility('reports/a.txt', 'public'), 'visibility')
    await disk.put('uploads/b.txt', 'x')
    await disk.setVisibility('uploads/b.txt', 'public')
    assert.equal(await disk.getVisibility('uploads/b.txt'), 'public')
  })
})

test('copy and move to a public destination outside the prefixes are refused', async () => {
  await withGuarded(async (disk) => {
    await disk.put('uploads/a.txt', 'x')
    await rejectsWithReason(disk.copy('uploads/a.txt', 'reports/a.txt', { visibility: 'public' }), 'visibility')
    await rejectsWithReason(disk.move('uploads/a.txt', 'reports/b.txt', { visibility: 'public' }), 'visibility')
    await disk.copy('uploads/a.txt', 'uploads/c.txt', { visibility: 'public' })
    assert.equal(await disk.getVisibility('uploads/c.txt'), 'public')
  })
})

test('private writes anywhere are allowed and reads are unaffected', async () => {
  await withGuarded(async (disk) => {
    await disk.put('reports/a.txt', 'hello', { visibility: 'private' })
    await disk.put('reports/b.txt', 'world')
    assert.equal(await disk.text('reports/a.txt'), 'hello')
    assert.equal(await disk.exists('reports/b.txt'), true)
  })
})

test('an empty publicPrefixes list makes nothing public', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fct-restrict-'))
  try {
    const disk = filesystem(restrictVisibility(local({ root: join(dir, 'root') }), { publicPrefixes: [] }))
    await rejectsWithReason(disk.put('uploads/a.txt', 'x', { visibility: 'public' }), 'visibility')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('forwards every other operation of the wrapped disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fct-restrict-'))
  try {
    const inner = local({ root: join(dir, 'root') })
    const wrapped = restrictVisibility(inner, { publicPrefixes: ['uploads'] })
    const disk = filesystem(wrapped)

    await disk.makeDirectory('made')
    assert.equal(await filesystem(inner).directoryExists('made'), true)

    await disk.put('drop/a.txt', 'x', { visibility: 'private' })
    await disk.deleteDirectory('drop')
    assert.equal(await disk.exists('drop/a.txt'), false)

    const missing = Object.keys(inner).filter((key) => typeof (inner as unknown as Record<string, unknown>)[key] === 'function' && typeof (wrapped as unknown as Record<string, unknown>)[key] !== 'function')
    assert.deepEqual(missing, [])

    const link = new URL(await wrapped.temporaryUrl('uploads/a.txt', 60), 'https://example.test')
    assert.equal(wrapped.verifyTemporaryUrl?.('uploads/a.txt', Number(link.searchParams.get('expires')), link.searchParams.get('signature') ?? ''), true)
    assert.equal(wrapped.verifyTemporaryUrl?.('uploads/other.txt', Number(link.searchParams.get('expires')), link.searchParams.get('signature') ?? ''), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
