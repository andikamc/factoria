import assert from 'node:assert/strict'
import { existsSync, readdirSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { resolveExecutable } from '../src/args.ts'
import { renderPdf } from '../src/index.ts'

function chromeSkipReason(): string | undefined {
  try {
    resolveExecutable()
    return undefined
  } catch {
    return 'no Chrome or Chromium executable is installed (set CHROME_PATH to run this test)'
  }
}

const skip = chromeSkipReason()

function tempFactoriaDirs(): string[] {
  return readdirSync(tmpdir()).filter(name => name.startsWith('factoria-pdf-'))
}

describe('renderPdf', () => {
  it('renders HTML to a PDF with a real browser', { skip }, async () => {
    const before = tempFactoriaDirs()
    const pdf = await renderPdf({ html: '<h1>Invoice 42</h1><p>Hello PDF</p>' }, { timeoutMs: 60_000 })
    assert.equal(pdf.subarray(0, 5).toString('latin1'), '%PDF-')
    assert.ok(pdf.length > 1000)
    assert.deepEqual(tempFactoriaDirs(), before, 'temporary files are removed')
  })

  it('writes the PDF to outputPath when given', { skip }, async () => {
    const { mkdtemp, readFile, rm } = await import('@factoria-js/support/fs/promises')
    const dir = await mkdtemp(join(tmpdir(), 'factoria-pdf-test-'))
    try {
      const outputPath = join(dir, 'out.pdf')
      await renderPdf({ html: '<p>file</p>' }, { outputPath, timeoutMs: 60_000 })
      assert.equal((await readFile(outputPath)).subarray(0, 5).toString('latin1'), '%PDF-')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('requires allowedHosts for url input', async () => {
    await assert.rejects(renderPdf({ url: 'https://example.com/' }), error => {
      return error instanceof FactoriaError && error.code === 'FCT_E159'
    })
  })

  it('rejects a url whose host is not allowed', async () => {
    await assert.rejects(
      renderPdf({ url: 'https://evil.example/' }, { allowedHosts: ['example.com'] }),
      error => error instanceof FactoriaError && error.code === 'FCT_E159',
    )
  })

  it('reports FCT_E159 when the browser path does not exist', async () => {
    await assert.rejects(
      renderPdf({ html: '<p>x</p>' }, { executablePath: join(tmpdir(), 'no-such-chrome') }),
      error => error instanceof FactoriaError && error.code === 'FCT_E159',
    )
    assert.ok(!existsSync(join(tmpdir(), 'no-such-chrome')))
  })
})
