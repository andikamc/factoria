import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { createMaintenanceGate, defaultMaintenanceFile, writeMaintenanceState, clearMaintenanceState } from '../src/maintenance.ts'
import { createRouter, mountedRoutes } from '../src/router.ts'
import { matchVersioned, readRequestVersion, resolveVersioning } from '../src/versioning.ts'
import { applyNonce, createNonce, isCspReportType, parseCspReport, wantsNonce } from '../src/csp.ts'
import { buildUrl } from '../src/url.ts'
import { createTestServer } from './helpers.ts'

const withDir = async (body: (dir: string) => Promise<void>) => {
  const dir = await mkdtemp(join(tmpdir(), 'fct-batch5-'))
  try {
    await body(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe('router.url()', () => {
  it('builds the path of a named route, encoding params and appending query in order', () => {
    const router = createRouter()
    router.get('/users/:id', { name: 'users.show' }, () => 'x')
    assert.equal(router.url('users.show', { id: 'a b/c' }), '/users/a%20b%2Fc')
    assert.equal(router.url('users.show', { id: 7 }, { query: { tab: 'posts', page: 2 } }), '/users/7?tab=posts&page=2')
  })

  it('raises E167 for an unknown name and for a missing param', () => {
    const router = createRouter()
    router.get('/users/:id', { name: 'users.show' }, () => 'x')
    assert.throws(() => router.url('nope'), (error) => error instanceof FactoriaError && error.code === 'FCT_E167')
    assert.throws(() => router.url('users.show'), (error) => error instanceof FactoriaError && error.code === 'FCT_E167')
  })

  it('prefixes baseUrl for absolute URLs and needs one when no request is in scope', () => {
    const router = createRouter()
    router.get('/users/:id', { name: 'users.show' }, () => 'x')
    const entries = router.list()
    assert.equal(buildUrl(entries, 'users.show', { id: 7 }, { absolute: true, baseUrl: 'https://example.com/' }), 'https://example.com/users/7')
    assert.throws(() => buildUrl(entries, 'users.show', { id: 7 }, { absolute: true }), (error) => error instanceof FactoriaError && error.code === 'FCT_E167')
  })
})

const settings = (options: Parameters<typeof resolveVersioning>[0]) => resolveVersioning(options)!

describe('apiVersioning', () => {
  it('reads the version from query, then header, then media type, then path, then default', () => {
    const v = settings({ query: 'v', header: 'X-Api-Version', mediaTypeParam: 'version', path: true, default: '1' })
    assert.equal(readRequestVersion(v, new URL('http://x/a?v=3'), new Headers({ 'x-api-version': '2' })).version, '3')
    assert.equal(readRequestVersion(v, new URL('http://x/a'), new Headers({ 'x-api-version': '2' })).version, '2')
    assert.equal(readRequestVersion(v, new URL('http://x/a'), new Headers({ accept: 'application/json; version=4' })).version, '4')
    assert.deepEqual(
      (({ version, pathname }) => ({ version, pathname }))(readRequestVersion(v, new URL('http://x/v5/users'), new Headers())),
      { version: '5', pathname: '/users' },
    )
    assert.equal(readRequestVersion(v, new URL('http://x/users/42'), new Headers()).version, '1')
  })

  it('never reads a numeric resource id as a version from the path', () => {
    const v = settings({ path: true })
    assert.equal(readRequestVersion(v, new URL('http://x/42'), new Headers()).version, undefined)
  })

  it('matches the version first, then falls back to an unversioned route', () => {
    const router = createRouter()
    router.get('/items', { name: 'items.v1', version: '1' }, () => 'v1')
    router.get('/items', { name: 'items.v2', version: '2' }, () => 'v2')
    router.get('/ping', { name: 'ping' }, () => 'pong')
    const table = mountedRoutes(router)
    const v2 = matchVersioned(table, 'GET', ['items'], '2')
    assert.equal(v2.type === 'match' && v2.route.options.name, 'items.v2')
    const fallback = matchVersioned(table, 'GET', ['ping'], '2')
    assert.equal(fallback.type === 'match' && fallback.route.options.name, 'ping')
  })

  it('answers 400 FCT_E147 for a version no route serves', async () => {
    const server = await createTestServer({
      config: { apiVersioning: { query: 'v' } },
      register: (router) => router.get('/items', { version: '1' }, () => 'v1'),
    })
    const response = await server.request('/items?v=9')
    assert.equal(response.status, 400)
    assert.equal(((await response.json()) as { code: string }).code, 'FCT_E147')
  })

  it('rejects mixing versioned and unversioned routes on one shape (FCT_E046)', () => {
    const router = createRouter()
    router.get('/items', () => 'a')
    router.get('/items', { version: '2' }, () => 'b')
    assert.throws(() => router.list(), (error) => error instanceof FactoriaError && error.code === 'FCT_E046')
  })

  it('keeps unversioned duplicate detection unchanged', () => {
    const router = createRouter()
    router.get('/items', () => 'a')
    router.get('/items', () => 'b')
    assert.throws(() => router.list(), (error) => error instanceof FactoriaError && error.code === 'FCT_E046')
  })

  it('emits Sunset and Link, and Deprecation only when deprecatedAt is given', () => {
    const dated = resolveVersioning({ deprecated: { '1': { deprecatedAt: '2026-01-01T00:00:00Z', sunset: '2027-01-01T00:00:00Z' } } })!
    assert.deepEqual(dated.deprecation.get('1')?.map(([name]) => name), ['deprecation', 'sunset'])
    assert.equal(dated.deprecation.get('1')?.[0]?.[1], '@1767225600')

    const undated = resolveVersioning({ deprecated: { '1': { sunset: '2027-01-01T00:00:00Z' } } })!
    assert.deepEqual(undated.deprecation.get('1')?.map(([name]) => name), ['sunset'])
  })

  it('rejects an invalid deprecation date (FCT_E048)', () => {
    assert.throws(() => resolveVersioning({ deprecated: { '1': { deprecatedAt: 'not a date' } } }), (error) => error instanceof FactoriaError && error.code === 'FCT_E048')
  })
})

describe('CSP nonce and reporting', () => {
  it('creates a nonce only when the policy uses the placeholder, and substitutes it', () => {
    assert.equal(wantsNonce("default-src 'self'"), false)
    assert.equal(wantsNonce("script-src {nonce}"), true)
    const nonce = createNonce()
    assert.match(nonce, /^[A-Za-z0-9+/]+=*$/)
    assert.equal(applyNonce("script-src {nonce}", 'abc'), "script-src 'nonce-abc'")
    assert.notEqual(createNonce(), createNonce())
  })

  it('exposes the nonce to handlers and sets it in the response CSP', async () => {
    const server = await createTestServer({
      config: { securityHeaders: { contentSecurityPolicy: "script-src {nonce}" } },
      register: (router) => router.get('/', ({ state }) => String(state.cspNonce)),
    })
    const response = await server.request('/')
    const nonce = await response.text()
    assert.match(nonce, /^[A-Za-z0-9+/]+=*$/)
    assert.equal(response.headers.get('content-security-policy'), `script-src 'nonce-${nonce}'`)
  })

  it('adds report-to and Reporting-Endpoints when cspReport is set', async () => {
    const server = await createTestServer({
      config: { cspReport: {} },
      register: (router) => router.get('/', () => 'ok'),
    })
    const response = await server.request('/')
    assert.equal(response.headers.get('reporting-endpoints'), 'csp="/_csp-report"')
    assert.match(response.headers.get('content-security-policy') ?? '', /report-to csp/)
  })

  it('accepts a report, calls onReport, and answers 204 to the browser', async () => {
    const reports: Record<string, unknown>[] = []
    const server = await createTestServer({
      config: { cspReport: { onReport: (report) => void reports.push(report) } },
    })
    const response = await server.request('/_csp-report', {
      method: 'POST',
      headers: { 'content-type': 'application/csp-report' },
      body: JSON.stringify({ 'csp-report': { 'blocked-uri': 'https://evil.example', 'violated-directive': 'script-src' } }),
    })
    assert.equal(response.status, 204)
    assert.deepEqual(reports, [{ 'blocked-uri': 'https://evil.example', 'violated-directive': 'script-src' }])
  })

  it('answers 204 and reports nothing for a malformed body, and never errors to the browser', async () => {
    const reports: unknown[] = []
    const server = await createTestServer({ config: { cspReport: { onReport: (report) => void reports.push(report) } } })
    const response = await server.request('/_csp-report', {
      method: 'POST',
      headers: { 'content-type': 'application/csp-report' },
      body: '{not json',
    })
    assert.equal(response.status, 204)
    assert.equal(reports.length, 0)
  })

  it('recognises the report content types and parses the reports+json array', () => {
    assert.equal(isCspReportType('application/csp-report; charset=utf-8'), true)
    assert.equal(isCspReportType('application/json'), false)
    assert.deepEqual(parseCspReport('application/reports+json', [{ type: 'csp-violation', body: { 'blocked-uri': 'x' } }]), { 'blocked-uri': 'x' })
  })
})

describe('maintenance mode', () => {
  it('answers 503 FCT_E146 while the state file exists, and serves again after it is removed', async () => {
    await withDir(async (dir) => {
      const file = join(dir, 'maintenance.json')
      await writeMaintenanceState(file, { retry: 30 })
      const server = await createTestServer({
        config: { maintenance: { file } },
        register: (router) => router.get('/app', () => 'hello'),
      })
      const down = await server.request('/app')
      assert.equal(down.status, 503)
      assert.equal(((await down.json()) as { code: string }).code, 'FCT_E146')
      assert.equal(down.headers.get('retry-after'), '30')
      await clearMaintenanceState(file)
      const gate = createMaintenanceGate(file)
      assert.equal(await gate.current(Date.now() + 5000), undefined)
    })
  })

  it('lets health paths and maintenance-allowed routes through while down', async () => {
    await withDir(async (dir) => {
      const file = join(dir, 'maintenance.json')
      await writeMaintenanceState(file, {})
      const server = await createTestServer({
        config: { maintenance: { file } },
        register: (router) => {
          router.get('/health/live', () => 'live')
          router.get('/status', { meta: { maintenance: 'allow' } }, () => 'status')
          router.get('/app', () => 'hello')
        },
      })
      assert.equal((await server.request('/health/live')).status, 200)
      assert.equal((await server.request('/status')).status, 200)
      assert.equal((await server.request('/app')).status, 503)
    })
  })

  it('sets the bypass cookie on /<secret> and lets the cookie through', async () => {
    await withDir(async (dir) => {
      const file = join(dir, 'maintenance.json')
      await writeMaintenanceState(file, { secret: 'open-sesame' })
      const server = await createTestServer({
        config: { maintenance: { file } },
        register: (router) => router.get('/app', () => 'hello'),
      })
      const visit = await server.request('/open-sesame')
      assert.equal(visit.status, 302)
      const cookie = visit.headers.get('set-cookie') ?? ''
      assert.match(cookie, /fct_maintenance=/)
      assert.match(cookie, /HttpOnly/)
      assert.doesNotMatch(cookie, /open-sesame/)
      const token = /fct_maintenance=([^;]+)/.exec(cookie)?.[1] ?? ''
      assert.equal((await server.request('/app', { headers: { cookie: `fct_maintenance=${token}` } })).status, 200)
      assert.equal((await server.request('/app', { headers: { cookie: 'fct_maintenance=wrong' } })).status, 503)
    })
  })

  it('writes the state file under storage/framework by default, creating the folder', async () => {
    await withDir(async (dir) => {
      const file = defaultMaintenanceFile(dir)
      await writeMaintenanceState(file, { retry: 5 })
      assert.equal(JSON.parse(await readFile(file, 'utf8')).retry, 5)
    })
  })
})
