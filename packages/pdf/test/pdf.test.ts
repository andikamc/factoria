import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { renderPdf, resolveExecutable } from '../src/index.ts'

const CHROME = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((candidate): candidate is string => candidate !== undefined && candidate !== '' && existsSync(candidate))

function codeOf(run: () => unknown): Promise<string> {
  return Promise.resolve()
    .then(run)
    .then(() => 'no throw')
    .catch((error: unknown) => (error instanceof FactoriaError ? error.code : `other: ${String(error)}`))
}

test('exactly one of html or url is required', async () => {
  assert.equal(await codeOf(() => renderPdf({} as never)), 'FCT_E144')
  assert.equal(await codeOf(() => renderPdf({ html: 'x', url: 'https://example.test' } as never)), 'FCT_E144')
})

test('a url source without allowedHosts is refused before any browser starts', async () => {
  assert.equal(await codeOf(() => renderPdf({ url: 'https://example.test/' })), 'FCT_E144')
})

test('a url whose host is not on the allow-list is refused', async () => {
  assert.equal(await codeOf(() => renderPdf({ url: 'https://evil.test/' }, { allowedHosts: ['good.test'] })), 'FCT_E144')
})

test('a non-http scheme is refused', async () => {
  assert.equal(await codeOf(() => renderPdf({ url: 'file:///etc/passwd' }, { allowedHosts: ['etc'] })), 'FCT_E144')
})

test('a missing binary is FCT_E144 with a cause', async () => {
  const failure = await renderPdf({ html: '<p>x</p>' }, { executablePath: '/nonexistent/chrome' }).catch((error: unknown) => error)
  assert.ok(failure instanceof FactoriaError)
  assert.equal(failure.code, 'FCT_E144')
  assert.ok(failure.cause !== undefined || String(failure.message).includes('no browser'))
})

test('resolveExecutable finds this machine browser or throws a clear error', () => {
  if (CHROME === undefined) {
    assert.throws(() => resolveExecutable(), (error: unknown) => (error as FactoriaError).code === 'FCT_E144')
    return
  }
  assert.equal(resolveExecutable({ executablePath: CHROME }), CHROME)
  assert.equal(resolveExecutable(), resolveExecutable())
})

test('a timeout is FCT_E144 and leaves no temporary profile behind', async () => {
  const before = new Set(readdirSync(tmpdir()).filter((name) => name.startsWith('fct-pdf-')))
  const result = await renderPdf({ html: '<p>slow</p>' }, { executablePath: CHROME, timeoutMs: 1 }).catch((error: unknown) => error)
  assert.ok(result instanceof FactoriaError)
  assert.equal(result.code, 'FCT_E144')
  const after = readdirSync(tmpdir()).filter((name) => name.startsWith('fct-pdf-') && !before.has(name))
  assert.deepEqual(after, [], 'the profile was removed')
})

test('a real render produces a PDF', { skip: CHROME === undefined ? 'no browser installed on this machine' : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fct-pdf-out-'))
  const outputPath = join(dir, 'invoice.pdf')
  try {
    // A landscape Letter render with a header template, so one real browser boot proves the options as well.
    const bytes = await renderPdf({ html: '<h1>Invoice 42</h1><p>Paid</p>' }, { executablePath: CHROME, timeoutMs: 60_000, outputPath, paper: 'Letter', landscape: true, headerTemplate: '<i>invoice</i>' })
    const head = Buffer.from(bytes.subarray(0, 5)).toString('latin1')
    assert.equal(head, '%PDF-')
    assert.ok(bytes.byteLength > 500)
    assert.equal(existsSync(outputPath), true)
    const written = readdirSync(dir)
    assert.deepEqual(written, ['invoice.pdf'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a fake executable that exits immediately is reported as a failure, not a hang', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fct-pdf-fake-'))
  const fake = join(dir, 'fake-chrome')
  try {
    writeFileSync(fake, '#!/bin/sh\nexit 3\n', { mode: 0o755 })
    const failure = await renderPdf({ html: '<p>x</p>' }, { executablePath: fake, timeoutMs: 5_000 }).catch((error: unknown) => error)
    assert.ok(failure instanceof FactoriaError)
    assert.equal(failure.code, 'FCT_E144')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
