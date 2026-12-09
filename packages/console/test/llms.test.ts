import { strict as assert } from 'node:assert'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, mkdirSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { ERROR_CODES } from '@factoria-js/core'
import { buildDocsIndex } from '../src/docs/index.ts'
import { buildLlmsTxt } from '../src/docs/llms.ts'
import { createKernel } from '../src/kernel.ts'

const packages = resolve(import.meta.dirname, '..', '..')
let project: string

/** A project whose node_modules/@factoria-js links to the workspace packages, like an installed app. */
before(() => {
  project = mkdtempSync(join(tmpdir(), 'fct-llms-'))
  writeFileSync(join(project, 'package.json'), '{"name":"llms-test","private":true,"type":"module"}\n')
  mkdirSync(join(project, 'node_modules', '@factoria-js'), { recursive: true })
  for (const name of ['console', 'core', 'database', 'orm', 'http', 'storage']) symlinkSync(join(packages, name), join(project, 'node_modules', '@factoria-js', name), 'dir')
})
after(() => rmSync(project, { recursive: true, force: true }))

const build = (full: boolean) => {
  const index = buildDocsIndex({ root: project, errors: ERROR_CODES })
  return buildLlmsTxt({ root: project, outputDir: project, index, errors: ERROR_CODES, full })
}

describe('fct docs --llms', () => {
  it('writes llms.txt per llmstxt.org: H1, blockquote, then H2 sections of links', () => {
    const text = build(false)
    const lines = text.split('\n')
    assert.equal(lines[0], '# llms-test')
    assert.match(lines[2]!, /^> \S/)
    const h2 = lines.filter((line) => line.startsWith('## '))
    assert.deepEqual(h2, ['## Guides', '## Installed packages'])
    assert.ok(lines.some((line) => /^- \[Getting started with Factoria\]\(.+\)/.test(line)), 'a guide link')
    assert.ok(lines.some((line) => /^- \[@factoria-js\/orm\]\(.+README\.md\)/.test(line)), 'an installed package link to its README')
    assert.ok(!text.includes('FCT_E'), 'the short file lists links, not the error table')
  })

  it('--full carries the guides, each package README and the error code table', () => {
    const text = build(true)
    assert.match(text, /^# llms-test\n/)
    assert.ok(text.includes('Getting started with Factoria'), 'a guide')
    assert.ok(text.includes('### @factoria-js/orm'), 'a package section')
    assert.ok(text.includes('| Code | Title | Fix |'), 'the error table header')
    assert.match(text, /\| FCT_E104 \| .+ \| .+ \|/)
    assert.ok(text.indexOf('## Error codes') > text.indexOf('## Installed packages'))
  })

  it('is deterministic: two runs give the same text, with no timestamps', () => {
    assert.equal(build(false), build(false))
    assert.equal(build(true), build(true))
    assert.doesNotMatch(build(true), /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/)
  })

  it('--output writes the file to the given path and creates its folder', async () => {
    const lines: string[] = []
    const kernel = createKernel({ cwd: project, stdout: { write: (text: string) => lines.push(text) } as never, stderr: { write: () => true } as never })
    assert.equal(await kernel.run(['docs', '--llms', '--full', '--output', 'out/site/llms-full.txt']), 0)
    const target = join(project, 'out', 'site', 'llms-full.txt')
    assert.ok(existsSync(target))
    assert.equal(readFileSync(target, 'utf8'), build(true))
    assert.match(lines.join(''), /Wrote out\/site\/llms-full\.txt/)
  })
})
