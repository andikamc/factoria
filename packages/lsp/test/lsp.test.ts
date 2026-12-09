import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createTemplateLanguageService } from '../src/index.ts'

let root: string
let views: string

before(() => {
  root = mkdtempSync(join(tmpdir(), 'fct-lsp-'))
  views = join(root, 'resources', 'views')
  mkdirSync(join(views, 'components', 'forms'), { recursive: true })
  writeFileSync(join(views, 'components', 'card.tpl.html'), '<div class="card"><h2>{{ title }}</h2>@if(count)<span>{{ count }}</span>@endif{{ $slot }}</div>\n')
  writeFileSync(join(views, 'components', 'forms', 'input.tpl.html'), '<input name="{{ name }}">\n')
  writeFileSync(join(views, 'base.tpl.html'), '<html>@yield("content")</html>\n')
})
after(() => rmSync(root, { recursive: true, force: true }))

describe('template language service', () => {
  it('completes components, hovers with props, jumps to files, and diagnoses', () => {
    const service = createTemplateLanguageService({ viewsDir: views })
    const text = "@layout('base')\n<x-ca\n<x-card title=\"Hi\" :count=\"n\"></x-card>\n<x-missing></x-missing>\n"
    assert.deepEqual(service.complete(text, { line: 1, character: 5 }).map((item) => item.label), ['x-card', 'x-forms.input'])
    const hover = service.hover(text, { line: 2, character: 3 }) as { contents: { value: string } }
    assert.match(hover.contents.value, /components\/card\.tpl\.html/)
    assert.match(hover.contents.value, /props: `count`, `title`/)
    assert.equal((service.definition(text, { line: 0, character: 3 }) as { uri: string }).uri, pathToFileURL(join(views, 'base.tpl.html')).href)
    const diagnostics = service.diagnose(text, join(views, 'home.tpl.html'))
    // The compiler's own FCT_E109 error (as an error on its line), plus unknown-component warnings.
    assert.deepEqual(diagnostics.map((d) => `${d.range.start.line}:${d.severity}:${d.message}`), ['2:1:Unexpected "<" in a component tag', '1:2:Unknown component <x-ca>: no components/ca.tpl.html', '3:2:Unknown component <x-missing>: no components/missing.tpl.html'])
    assert.equal(diagnostics[0]?.code, 'FCT_E109')
    assert.deepEqual(service.diagnose('<x-card title="ok"></x-card>\n', join(views, 'ok.tpl.html')), [], 'a valid template has no diagnostics')
    assert.ok(service.complete('@in', { line: 0, character: 3 }).some((item) => item.label === '@include'))
  })

  it('acceptance: an editor client gets <x-*> completions over LSP stdio (as VS Code does)', async () => {
    const server = spawn(process.execPath, ['--no-warnings', join(import.meta.dirname, '..', 'src', 'bin.ts'), '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'] })
    try {
      let buffer = Buffer.alloc(0)
      const messages: Record<string, unknown>[] = []
      server.stdout.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk])
        for (;;) {
          const end = buffer.indexOf('\r\n\r\n')
          if (end < 0) return
          const length = Number(/Content-Length: (\d+)/.exec(buffer.subarray(0, end).toString())![1])
          if (buffer.length < end + 4 + length) return
          messages.push(JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString()) as Record<string, unknown>)
          buffer = buffer.subarray(end + 4 + length)
        }
      })
      const send = (message: object): void => {
        const body = JSON.stringify({ jsonrpc: '2.0', ...message })
        server.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
      }
      const reply = async (id: number): Promise<Record<string, unknown>> => {
        const deadline = Date.now() + 10_000
        for (;;) {
          const found = messages.find((message) => message.id === id)
          if (found !== undefined) return found
          if (Date.now() > deadline) throw new Error(`no reply to ${id}: ${JSON.stringify(messages)}`)
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
      }
      send({ id: 1, method: 'initialize', params: { processId: null, rootUri: pathToFileURL(root).href, capabilities: {} } })
      const init = (await reply(1)).result as { capabilities: { completionProvider: { triggerCharacters: string[] } } }
      assert.deepEqual(init.capabilities.completionProvider.triggerCharacters, ['-', '@'])
      send({ method: 'initialized', params: {} })
      const uri = pathToFileURL(join(views, 'home.tpl.html')).href
      send({ method: 'textDocument/didOpen', params: { textDocument: { uri, languageId: 'factoria-template', version: 1, text: '<main>\n  <x-\n</main>\n' } } })
      send({ id: 2, method: 'textDocument/completion', params: { textDocument: { uri }, position: { line: 1, character: 5 } } })
      const completion = (await reply(2)).result as { items: { label: string }[] }
      assert.deepEqual(completion.items.map((item) => item.label), ['x-card', 'x-forms.input'])
      assert.ok(messages.some((message) => message.method === 'textDocument/publishDiagnostics'), 'diagnostics were published on open')
      send({ id: 3, method: 'shutdown' })
      await reply(3)
      send({ method: 'exit' })
      const code = await new Promise<number | null>((resolve) => server.once('exit', resolve))
      assert.equal(code, 0)
    } finally {
      server.kill()
    }
  })

  it('reports view graph problems from @factoria-js/compiler on the open file', () => {
    const graphRoot = mkdtempSync(join(tmpdir(), 'fct-lsp-graph-'))
    try {
      const graphViews = join(graphRoot, 'resources', 'views')
      mkdirSync(join(graphViews, 'components'), { recursive: true })
      writeFileSync(join(graphViews, 'base.tpl.html'), '@layout(\'a\')\n<html>@yield("content")</html>\n')
      writeFileSync(join(graphViews, 'a.tpl.html'), '@layout(\'b\')\n@yield("content")\n')
      writeFileSync(join(graphViews, 'b.tpl.html'), '@layout(\'a\')\n@yield("content")\n')
      writeFileSync(join(graphViews, 'list.tpl.html'), '@fragment(\'row\')\n<li>{{ name }}</li>\n@endfragment\n')
      const service = createTemplateLanguageService({ viewsDir: graphViews })
      const file = join(graphViews, 'page.tpl.html')

      const missingLayout = "@layout('missing')\n<p>hi</p>\n"
      const layoutDiagnostics = service.diagnose(missingLayout, file).filter((d) => d.source === 'factoria-compiler')
      assert.deepEqual(layoutDiagnostics.map((d) => [d.range.start.line, d.code, d.message]), [[0, 'FCT_E109', "@layout('missing') names a view that does not exist"]])

      const cycle = "@layout('a')\n<p>hi</p>\n"
      const cycleDiagnostics = service.diagnose(cycle, join(graphViews, 'base.tpl.html')).filter((d) => d.source === 'factoria-compiler')
      assert.ok(cycleDiagnostics.some((d) => d.code === 'FCT_E109' && d.message.startsWith('Circular @layout chain: ') && /a -> b -> a|b -> a -> b/.test(d.message)), JSON.stringify(cycleDiagnostics))

      writeFileSync(join(graphViews, 'partials.tpl.html'), '<p>partial</p>\n')
      const missingInclude = "@include('partials.missing')\n<p>hi</p>\n"
      const includeDiagnostics = service.diagnose(missingInclude, file).filter((d) => d.source === 'factoria-compiler')
      assert.deepEqual(includeDiagnostics.map((d) => [d.range.start.line, d.code]), [[0, 'FCT_E109']])

      const unknownFragment = "@renderFragment('missing')\n"
      const fragmentDiagnostics = service.diagnose(unknownFragment, file).filter((d) => d.source === 'factoria-compiler')
      assert.deepEqual(fragmentDiagnostics.map((d) => [d.range.start.line, d.code]), [[0, 'FCT_E109']])

      const definedFragment = "@fragment('row')\n<li>x</li>\n@endfragment\n@renderFragment('row')\n"
      assert.deepEqual(service.diagnose(definedFragment, file).filter((d) => d.source === 'factoria-compiler'), [])
    } finally {
      rmSync(graphRoot, { recursive: true, force: true })
    }
  })

  it('still reports graph problems when the file is outside viewsDir or viewsDir is missing', () => {
    const service = createTemplateLanguageService({ viewsDir: join(tmpdir(), 'fct-lsp-no-such-views-dir') })
    const unknownFragment = "@renderFragment('missing')\n"
    const outside = service.diagnose(unknownFragment, join(tmpdir(), 'elsewhere', 'page.tpl.html')).filter((d) => d.source === 'factoria-compiler')
    assert.deepEqual(outside.map((d) => [d.range.start.line, d.code]), [[0, 'FCT_E109']])
  })

  it('completes the newer template directives', () => {
    const service = createTemplateLanguageService({ viewsDir: views })
    const labels = service.complete('@', { line: 0, character: 1 }).map((item) => item.label)
    for (const label of ['@fragment', '@cspNonce', '@json', '@formTrap']) assert.ok(labels.includes(label), `${label} is completed`)
  })

  it('ships a VS Code extension that starts the server for .tpl.html files', () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'vscode', 'package.json'), 'utf8')) as { contributes: { languages: { extensions: string[] }[] }; main: string; activationEvents: string[] }
    assert.deepEqual(manifest.contributes.languages[0]?.extensions, ['.tpl.html'])
    assert.ok(manifest.activationEvents.includes('onLanguage:factoria-template'))
    assert.match(readFileSync(join(import.meta.dirname, '..', 'vscode', manifest.main), 'utf8'), /factoria-lsp/)
  })
})
