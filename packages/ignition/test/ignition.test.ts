import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import type { Router } from '@factoria-js/http'
import { ignition, scriptJson } from '../src/index.ts'

function failingHandler(): never {
  throw new Error('<script>alert(1)</script>', { cause: new Error('connection refused') })
}

const routes = (router: Router) => {
  router.get('/boom', () => failingHandler())
  router.get('/view', () => {
    throw new FactoriaError('FCT_E109', '/app/views/list.tpl.html:18: "engineTile" is not a function', { meta: { file: '/app/views/list.tpl.html', line: 18 } })
  })
  router.get('/ok', () => new Response('fine'))
}
const browser = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }

/** The `window.data` JSON embedded in the page. */
function igniteData(html: string): { report: Record<string, any>; solutions: Array<Record<string, any>>; config: Record<string, any> } {
  const start = html.indexOf('window.data = ') + 'window.data = '.length
  return JSON.parse(html.slice(start, html.indexOf(';</script>', start)))
}

describe('ignition error page', () => {
  it('replaces the debug page for a browser with the Ignition UI and a nonce CSP', async () => {
    await using test = await createTestApp({ debug: true, plugins: [http(), ignition()], routes } as never)
    const response = await test.http.get('/boom', { headers: { ...browser, cookie: 'session=abc123', authorization: 'Bearer xyz' } })
    response.assertStatus(500).assertHeader('content-type', /^text\/html/).assertHeader('cache-control', 'no-store')
    const csp = response.headers.get('content-security-policy') ?? ''
    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1]
    assert.ok(nonce !== undefined && csp.includes("connect-src 'none'"), csp)
    assert.equal(response.text.split(`<script nonce="${nonce}">`).length - 1, 4, 'every inline script carries the nonce')
    assert.ok(response.text.includes('window.ignite(window.data)'))
    assert.ok(!response.text.includes('<script>alert'), 'message cannot break out of the data script')

    const data = igniteData(response.text)
    assert.equal(data.report.message, '<script>alert(1)</script>')
    assert.ok(data.report.exception_class.startsWith('Error'))
    const first = data.report.stacktrace[0]
    assert.equal(first.method, 'failingHandler')
    assert.ok(first.file.endsWith('ignition.test.ts') && first.application_frame)
    assert.ok(Object.values(first.code_snippet).some((line) => String(line).includes("throw new Error('<script>")), 'frame carries its source')
    assert.equal(data.report.context.headers.cookie, '[redacted]')
    assert.equal(data.report.context.headers.authorization, '[redacted]')
    assert.deepEqual(data.report.context.cookies, { session: '[redacted]' })
    assert.equal(data.report.context.caused_by['#1'], 'Error: connection refused')
    assert.equal(data.config.enableShareButton, false)
  })

  it('puts the template first and turns the FCT code into a solution', async () => {
    await using test = await createTestApp({ debug: true, plugins: [http(), ignition({ editor: 'cursor', theme: 'dark' })], routes } as never)
    const response = await test.http.get('/view', { headers: browser })
    const data = igniteData(response.text)
    assert.equal(data.report.stacktrace[0].file, '/app/views/list.tpl.html')
    assert.equal(data.report.stacktrace[0].line_number, 18)
    assert.equal(data.solutions[0]?.title, 'FCT_E109 · Template error')
    assert.ok(String(data.solutions[0]?.description).includes('fct explain FCT_E109'))
    assert.equal(data.config.editor, 'cursor')
    assert.ok(response.text.includes('<html lang="en" class="dark">'))
  })

  it('leaves API clients, successful responses and production alone', async () => {
    await using dev = await createTestApp({ debug: true, plugins: [http(), ignition()], routes } as never)
    ;(await dev.http.get('/boom', { headers: { accept: 'application/json' } })).assertProblem(500, 'FCT_E049')
    assert.equal((await dev.http.get('/ok', { headers: browser })).text, 'fine')

    await using prod = await createTestApp({ debug: false, plugins: [http(), ignition()], routes } as never)
    const response = await prod.http.get('/boom', { headers: browser })
    response.assertProblem(500, 'FCT_E049')
    assert.ok(!response.text.includes('alert(1)'))
  })

  it('serves the rich page only for loopback or allowed Host names (DNS rebinding)', async () => {
    await using test = await createTestApp({ debug: true, plugins: [http(), ignition({ hosts: ['.dev.test'] })], routes } as never)
    for (const host of ['localhost', '127.0.0.1:3000', '[::1]:3000', 'app.localhost', 'app.dev.test']) {
      const response = await test.http.get('/boom', { headers: { ...browser, host } })
      assert.match(response.headers.get('content-type') ?? '', /^text\/html/, `${host} gets the rich page`)
      assert.ok(response.text.includes('window.ignite(window.data)'), host)
    }
    for (const host of ['attacker.test', '192.168.1.10', 'dev.test.attacker.test']) {
      const response = await test.http.get('/boom', { headers: { ...browser, host } })
      assert.doesNotMatch(response.text, /window\.ignite|<script/, `${host} gets no rich page`)
      response.assertProblem(500, 'FCT_E049')
    }
  })

  it('a configured host name lists an extra LAN address or domain', async () => {
    await using test = await createTestApp({ debug: true, plugins: [http(), ignition({ hosts: ['192.168.1.10'] })], routes } as never)
    assert.ok((await test.http.get('/boom', { headers: { ...browser, host: '192.168.1.10:3000' } })).text.includes('window.ignite(window.data)'))
    ;(await test.http.get('/boom', { headers: { ...browser, host: 'attacker.test' } })).assertProblem(500, 'FCT_E049')
  })

  it('scriptJson cannot close or comment out the script it sits in', () => {
    const out = scriptJson({ a: '</script><!-- \u2028 & >' })
    assert.ok(!out.includes('<') && !out.includes('>') && !out.includes('\u2028') && !out.includes('&'))
    assert.deepEqual(JSON.parse(out), { a: '</script><!-- \u2028 & >' })
  })
})
