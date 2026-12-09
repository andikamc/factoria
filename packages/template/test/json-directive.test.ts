import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createTemplateEngine } from '../src/index.ts'
import type { TemplateEngine } from '../src/index.ts'

const root = mkdtempSync(join(tmpdir(), 'fct-json-'))
const views = join(root, 'resources', 'views')
const cache = join(root, 'storage', 'views')

const engine = (): TemplateEngine => createTemplateEngine({ viewsDir: views, cacheDir: cache, watch: false })

before(() => {
  mkdirSync(views, { recursive: true })
  writeFileSync(join(views, 'json.tpl.html'), '<script>var d = @json(data);</script>')
  writeFileSync(join(views, 'escaped.tpl.html'), '{{ data }}')
})
after(() => rmSync(root, { recursive: true, force: true }))

/** The text between `var d = ` and `;</script>`. */
function payload(html: string): string {
  const match = /^<script>var d = ([\s\S]*);<\/script>$/.exec(html)
  assert.ok(match, `unexpected output: ${html}`)
  return match[1]!
}

describe('@json', () => {
  it('renders JSON that parses back to the input', async () => {
    const data = { name: 'Ana "A" \\ Lee', list: [1, 'two', true, null], nested: { k: 'v' } }
    const html = await engine().render('json', { data })
    assert.deepEqual(JSON.parse(payload(html)), data)
  })

  it('cannot close a script element: no < or > in the output', async () => {
    const html = await engine().render('json', { data: { s: '</script><script>alert(1)</script>' } })
    assert.doesNotMatch(payload(html), /[<>]/)
    assert.deepEqual(JSON.parse(payload(html)), { s: '</script><script>alert(1)</script>' })
  })

  it('escapes &, U+2028 and U+2029 and is not HTML-escaped', async () => {
    const value = 'a&b\u2028c\u2029d'
    const html = await engine().render('json', { data: value })
    assert.equal(payload(html), '"a\\u0026b\\u2028c\\u2029d"')
    assert.equal(JSON.parse(payload(html)), value)
  })

  it('prints undefined as null', async () => {
    const html = await engine().render('json', { data: undefined })
    assert.equal(payload(html), 'null')
  })

  it('fails with FCT_E109 for a cyclic object', async () => {
    const cyclic: Record<string, unknown> = {}
    cyclic['self'] = cyclic
    await assert.rejects(engine().render('json', { data: cyclic }), (error: unknown) => (error as { code?: string }).code === 'FCT_E109')
  })

  it('fails with FCT_E109 for a BigInt', async () => {
    await assert.rejects(engine().render('json', { data: { n: 1n } }), (error: unknown) => (error as { code?: string }).code === 'FCT_E109')
  })

  it('leaves {{ }} escaping unchanged', async () => {
    const html = await engine().render('escaped', { data: '"<b>"' })
    assert.equal(html, '&quot;&lt;b&gt;&quot;')
  })
})
