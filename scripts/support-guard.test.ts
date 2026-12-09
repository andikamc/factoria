import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { findDuplicates, supportNames } from './support-guard.ts'

const SUPPORT = `export function escapeHtml(value: unknown): string {\n  return String(value)\n}\nexport const snakeCase = (name: string): string => name\n`

let root: string

function write(path: string, text: string): void {
  const full = join(root, path)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, text)
}

describe('support guard', () => {
  before(() => {
    root = mkdtempSync(join(tmpdir(), 'support-guard-'))
    write('packages/support/src/index.ts', SUPPORT)
  })

  after(() => rmSync(root, { recursive: true, force: true }))

  it('reads the helper names from support.ts', () => {
    assert.deepEqual(supportNames(root), ['escapeHtml', 'snakeCase'])
  })

  it('passes when no other package defines a helper', () => {
    write('packages/http/src/body.ts', `export function toSafeValue(value: unknown): unknown {\n  return value\n}\n`)
    assert.deepEqual(findDuplicates(root), [])
  })

  it('fails on a top-level function copy, with its file and line', () => {
    write('packages/orm/src/columns.ts', `import x from 'y'\n\nexport function snakeCase(name: string): string {\n  return name\n}\n`)
    assert.deepEqual(findDuplicates(root), [{ file: 'orm/src/columns.ts', line: 3, name: 'snakeCase' }])
  })

  it('fails on a top-level const arrow copy', () => {
    write('packages/http/src/x.ts', `const escapeHtml = (value: unknown): string => String(value)\n`)
    const names = findDuplicates(root).map((f) => `${f.file}:${f.line} ${f.name}`)
    assert.ok(names.includes('http/src/x.ts:1 escapeHtml'))
  })

  it('ignores a nested helper that is not top-level', () => {
    write('packages/http/src/nested.ts', `export function run() {\n  function escapeHtml(v: unknown) {\n    return String(v)\n  }\n  return escapeHtml\n}\n`)
    assert.ok(!findDuplicates(root).some((f) => f.file === 'http/src/nested.ts'))
  })

  it('ignores the support package itself', () => {
    write('packages/support/src/other.ts', `export function snakeCase(name: string): string {\n  return name\n}\n`)
    assert.ok(!findDuplicates(root).some((f) => f.file.startsWith('support/')))
  })

  it('fails on a copy in core, which no longer skips the scan', () => {
    write('packages/core/src/helpers.ts', `export function escapeHtml(value: unknown): string {\n  return String(value)\n}\n`)
    assert.ok(findDuplicates(root).some((f) => f.file === 'core/src/helpers.ts' && f.name === 'escapeHtml'))
  })

  it('honours an allow-listed same-name function', () => {
    write('packages/template/src/runtime.ts', `export function escapeHtml(value: unknown): string {\n  return String(value)\n}\n`)
    assert.ok(!findDuplicates(root).some((f) => f.file === 'template/src/runtime.ts'))
  })
})
