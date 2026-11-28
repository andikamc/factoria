import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import type { ProblemDetails } from '@factoria-js/core'
import { createTestApp } from '@factoria-js/testing'
import { parseStack, prefersHtml, renderDevErrorPage } from '../src/dev-error-page.ts'
import { escapeHtml } from '../src/index.ts'

const problem: ProblemDetails = { type: 'urn:factoria:error:FCT_E049', title: 'Internal Server Error', status: 500, code: 'FCT_E049', requestId: 'req-1' }

/** Throws from this file so the page can show a source excerpt of a real file. */
function failingHandler(): never {
  throw new Error('<script>alert(1)</script>', { cause: new Error('connection refused') })
}

function caught(fn: () => never): Error {
  try {
    fn()
  } catch (error) {
    return error as Error
  }
}

describe('development error page', () => {
  it('shows the error, a source excerpt of the failing line, the stack and the cause, all escaped', () => {
    const html = renderDevErrorPage(caught(failingHandler), problem, { method: 'GET', url: '/users/<b>' })
    assert.ok(html.startsWith('<!doctype html>'))
    assert.ok(!html.includes('<script>alert'), 'message is escaped')
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
    assert.ok(html.includes('/users/&lt;b&gt;'), 'url is escaped')
    assert.ok(html.includes('dev-error-page.test.ts:'), 'names the failing file')
    assert.ok(html.includes('class="ln cur"'), 'highlights the failing line')
    assert.ok(html.includes('<i class="t-k">throw</i> <i class="t-k">new</i> Error(<i class="t-s">&#39;&lt;script&gt;'), 'excerpt holds the throwing source line, escaped and highlighted')
    assert.ok(html.includes('failingHandler'), 'stack names the function')
    assert.ok(html.includes('connection refused'), 'cause chain is shown')
    assert.ok(html.includes('FCT_E049 · Internal Server Error'), 'explain entry for the code')
    assert.ok(html.includes('fct explain FCT_E049'))
    assert.ok(!html.includes('src="http') && !html.includes('href="http'), 'loads nothing external')
  })

  it('uses the FactoriaError code for the explanation', () => {
    const error = new FactoriaError('FCT_E050', 'Response did not match its schema.')
    const html = renderDevErrorPage(error, error.toProblem('req-2'), { method: 'POST', url: '/x' })
    assert.ok(html.includes('FCT_E050 · Invalid response'))
    assert.ok(html.includes('Return a value that matches the response schema'))
  })

  it('handles non-Error values and errors without a readable source', () => {
    const html = renderDevErrorPage('plain string', problem, { method: 'GET', url: '/' })
    assert.ok(html.includes('string: plain string'))
    assert.ok(!html.includes('class="ln cur"'))
    const noSource = Object.assign(new Error('eval'), { stack: 'Error: eval\n    at [eval1]:3:13' })
    assert.ok(!renderDevErrorPage(noSource, problem, { method: 'GET', url: '/' }).includes('class="ln cur"'))
  })

  it('caps the stack at 12 frames and dims node internals and node_modules', () => {
    const lines = ['Error: deep']
    for (let index = 0; index < 20; index++) lines.push(`    at f${index} (/app/node_modules/lib/x.js:${index + 1}:1)`)
    const error = Object.assign(new Error('deep'), { stack: lines.join('\n') })
    const html = renderDevErrorPage(error, problem, { method: 'GET', url: '/' })
    assert.ok(html.includes('… 8 more frames'))
    assert.ok(html.includes('class="frame ext"'))
    assert.ok(html.includes('id="vendor" checked'), 'vendor frames are shown when no app frame exists')
  })

  it('puts the template file first for a template error and redacts secret request headers', () => {
    const error = new FactoriaError('FCT_E109', '/app/views/list.tpl.html:18: "engineTile" is not a function', { meta: { file: '/app/views/list.tpl.html', line: 18 } })
    // A stack without readable source, so the excerpt cannot echo this test file's own literals.
    error.stack = 'FactoriaError: x\n    at render (/missing/views/abc.mjs:175:25)'
    const headers = new Headers({ cookie: 'session=abc123', authorization: 'Bearer xyz', 'user-agent': 'test-agent' })
    const html = renderDevErrorPage(error, error.toProblem('req-3'), { method: 'GET', url: '/clusters', headers })
    assert.ok(html.includes('<span class="tag">view</span>'), 'template frame is listed')
    assert.ok(html.includes('<input class="sr" type="radio" name="frame" id="f0" checked>'), 'template frame is selected')
    assert.ok(html.includes('vscode://file/app/views/list.tpl.html:18'))
    assert.ok(html.includes('FCT_E109 · Template error'))
    assert.ok(html.includes('test-agent'))
    assert.ok(!html.includes('abc123') && !html.includes('Bearer xyz'), 'secrets are redacted')
    assert.ok(!html.includes('<script'), 'page runs no script')
  })
})

describe('dev error page in the kernel', () => {
  const boot = (debug: boolean) =>
    createTestApp({ debug, routes: (router) => router.get('/boom', () => failingHandler()) })

  it('a browser gets the HTML page in debug, with a strict CSP and no-store', async () => {
    await using testApp = await boot(true)
    const response = await testApp.http.get('/boom', { headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } })
    response.assertStatus(500).assertHeader('content-type', /^text\/html/).assertHeader('cache-control', 'no-store')
    response.assertHeader('content-security-policy', /default-src 'none'/)
    assert.ok(response.text.includes('dev-error-page.test.ts:'))
    assert.ok(response.text.includes('&lt;script&gt;'))
    response.assertHeader('x-request-id')
  })

  it('an API client gets Problem Details in debug', async () => {
    await using testApp = await boot(true)
    ;(await testApp.http.get('/boom', { headers: { accept: 'application/json' } })).assertProblem(500, 'FCT_E049')
  })

  it('a browser gets Problem Details without the message when debug is off', async () => {
    await using testApp = await boot(false)
    const response = await testApp.http.get('/boom', { headers: { accept: 'text/html' } })
    response.assertProblem(500, 'FCT_E049')
    assert.ok(!response.text.includes('alert(1)'))
  })

  it('4xx stays Problem Details for browsers in debug', async () => {
    await using testApp = await boot(true)
    ;(await testApp.http.get('/missing', { headers: { accept: 'text/html' } })).assertProblem(404, 'FCT_E040')
  })
})

describe('parseStack', () => {
  it('parses named, anonymous, file URL and node: frames, and skips junk without regex', () => {
    const frames = parseStack(
      [
        'Error: at (weird):1:2 message',
        '    at named (file:///app/src/a.ts:10:5)',
        '    at /app/src/b.ts:3:7',
        '    at Module.run (node:internal/modules/run:1:2)',
        '    at not a frame',
        '    at bad (file.ts:x:y)',
      ].join('\n'),
    )
    assert.deepEqual(frames, [
      { fn: 'named', file: 'file:///app/src/a.ts', line: 10, column: 5, external: false },
      { fn: undefined, file: '/app/src/b.ts', line: 3, column: 7, external: false },
      { fn: 'Module.run', file: 'node:internal/modules/run', line: 1, column: 2, external: true },
    ])
    assert.deepEqual(parseStack(undefined), [])
  })
})

describe('helpers', () => {
  it('escapeHtml escapes the five HTML-significant characters', () => {
    assert.equal(escapeHtml(`<a href="x" title='y'>&</a>`), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;')
  })

  it('prefersHtml is true only when text/html comes first', () => {
    assert.equal(prefersHtml('text/html,application/xhtml+xml,*/*;q=0.8'), true)
    assert.equal(prefersHtml('application/json, text/html'), false)
    assert.equal(prefersHtml('*/*'), false)
    assert.equal(prefersHtml(null), false)
  })
})
