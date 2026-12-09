import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { compilePattern, compareSpecificity, createRouteMatcher, matchRoute, splitPath } from '../src/pattern.ts'
import { createVersionedMatcher, matchVersioned } from '../src/versioning.ts'
import type { VersionedRoute } from '../src/versioning.ts'

type Route = { readonly method: string; readonly compiled: ReturnType<typeof compilePattern>; readonly name: string }

const route = (method: string, pattern: string): Route => ({ method, compiled: compilePattern(pattern), name: `${method} ${pattern}` })

/** The table the kernel builds: sorted by specificity, as `mountedRoutes` returns it. */
const versioned = (method: string, pattern: string, version?: string): VersionedRoute & { readonly name: string } => ({
  method,
  compiled: compilePattern(pattern),
  name: `${method} ${pattern}@${version ?? '-'}`,
  options: version === undefined ? {} : { version },
})

const tableOf = (...routes: Route[]): Route[] => routes.toSorted((a, b) => compareSpecificity(a.compiled, b.compiled))

/** Each probe must give exactly what `matchRoute` gives on the same table: the contract the matcher is held to. */
function assertSameAsMatchRoute(table: readonly Route[], method: string, path: string): void {
  const expected = outcome(() => matchRoute(table, method, splitPath(path)))
  const actual = outcome(() => createRouteMatcher(table).match(method, splitPath(path)))
  assert.deepEqual(actual, expected, `${method} ${path}`)
}

/** A result or a thrown error as plain data, so both can be compared. */
function outcome(run: () => unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(run(), (_key, value) => (value && typeof value === 'object' && 'compiled' in value ? value.name : value)))
  } catch (error) {
    return { thrown: error instanceof FactoriaError ? error.code : String(error) }
  }
}

describe('createRouteMatcher', () => {
  it('answers static routes through the map with the same result as matchRoute', () => {
    const table = tableOf(route('GET', '/ping'), route('POST', '/ping'), route('GET', '/'))
    const matcher = createRouteMatcher(table)
    assert.equal(matcher.match('GET', splitPath('/ping')).type, 'match')
    assert.equal(matcher.match('GET', splitPath('/')).type, 'match')
    assertSameAsMatchRoute(table, 'GET', '/ping')
    assertSameAsMatchRoute(table, 'DELETE', '/ping')
    assertSameAsMatchRoute(table, 'GET', '/nope')
  })

  it('matches params, optional params and wildcards like matchRoute', () => {
    const table = tableOf(route('GET', '/users/:id'), route('GET', '/opt/:id?'), route('GET', '/files/*path'))
    for (const path of ['/users/42', '/opt/7', '/opt', '/files/a/b/c.txt', '/files', '/users', '/users/']) {
      assertSameAsMatchRoute(table, 'GET', path)
    }
    const found = createRouteMatcher(table).match('GET', splitPath('/files/a/b/c.txt'))
    assert.equal(found.type === 'match' ? found.params.path : undefined, 'a/b/c.txt')
  })

  it('prefers static over param over optional param over wildcard', () => {
    const table = tableOf(route('GET', '/a/*rest'), route('GET', '/a/:x?'), route('GET', '/a/:x'), route('GET', '/a/b'))
    assertSameAsMatchRoute(table, 'GET', '/a/b')
    assertSameAsMatchRoute(table, 'GET', '/a/zzz')
    assertSameAsMatchRoute(table, 'GET', '/a')
    assertSameAsMatchRoute(table, 'GET', '/a/b/c/d')
  })

  it('lets a shorter static route beat a trailing optional param', () => {
    const table = tableOf(route('GET', '/a'), route('GET', '/a/:x?'))
    const found = createRouteMatcher(table).match('GET', splitPath('/a'))
    assert.equal(found.type === 'match' ? found.route.name : undefined, 'GET /a')
    assertSameAsMatchRoute(table, 'GET', '/a')
  })

  it('serves HEAD from GET, and prefers an explicit HEAD route', () => {
    const table = tableOf(route('GET', '/ping'), route('GET', '/:slug'))
    assertSameAsMatchRoute(table, 'HEAD', '/ping')
    assertSameAsMatchRoute(table, 'HEAD', '/other')
    // Same specificity: table order decides, and an explicit HEAD listed first wins (as with matchRoute).
    const explicit = [route('HEAD', '/ping'), route('GET', '/ping')]
    assertSameAsMatchRoute(explicit, 'HEAD', '/ping')
    const found = createRouteMatcher(explicit).match('HEAD', splitPath('/ping'))
    assert.equal(found.type === 'match' ? found.route.name : undefined, 'HEAD /ping')
  })

  it('finds a dynamic GET route when a static route of the same path only allows POST', () => {
    const table = tableOf(route('POST', '/items'), route('GET', '/:slug'))
    const found = createRouteMatcher(table).match('GET', splitPath('/items'))
    assert.equal(found.type === 'match' ? found.route.name : undefined, 'GET /:slug')
    assertSameAsMatchRoute(table, 'GET', '/items')
  })

  it('returns method-not-allowed with the Allow list across static and dynamic routes', () => {
    const table = tableOf(route('POST', '/items'), route('PUT', '/:slug'), route('GET', '/items/:id'))
    assertSameAsMatchRoute(table, 'DELETE', '/items')
    const found = createRouteMatcher(table).match('DELETE', splitPath('/items'))
    assert.deepEqual(found, { type: 'method-not-allowed', allow: ['POST', 'PUT'] })
    assertSameAsMatchRoute(table, 'DELETE', '/items/9')
  })

  it('includes HEAD in Allow whenever GET is allowed', () => {
    const table = tableOf(route('GET', '/items'), route('POST', '/:slug'))
    const found = createRouteMatcher(table).match('DELETE', splitPath('/items'))
    assert.deepEqual(found, { type: 'method-not-allowed', allow: ['GET', 'HEAD', 'POST'] })
  })

  it('reports not-found when no route matches the path under any method', () => {
    const table = tableOf(route('GET', '/users/:id'))
    assert.deepEqual(createRouteMatcher(table).match('GET', splitPath('/nothing/here')), { type: 'not-found' })
  })

  it('rejects an unsafe param on a structural match just as matchRoute does', () => {
    const table = tableOf(route('POST', '/u/:id'), route('GET', '/u/:id'))
    for (const path of ['/u/a%2Fb', '/u/a%00b', '/u/a%5Cb']) {
      assertSameAsMatchRoute(table, 'GET', path)
      assertSameAsMatchRoute(table, 'DELETE', path)
    }
    assert.throws(() => createRouteMatcher(table).match('GET', splitPath('/u/a%2Fb')), { code: 'FCT_E047' })
  })

  it('rejects an unsafe wildcard value (dot segment) like matchRoute', () => {
    const table = tableOf(route('GET', '/f/*path'))
    assertSameAsMatchRoute(table, 'GET', '/f/a/../b')
    assert.throws(() => createRouteMatcher(table).match('GET', ['f', 'a', '..', 'b']), { code: 'FCT_E047' })
  })

  it('agrees with matchRoute on a mixed table across many probes', () => {
    const table = tableOf(
      route('GET', '/'),
      route('GET', '/users'),
      route('GET', '/users/:id'),
      route('POST', '/users'),
      route('GET', '/users/:id/posts/:post?'),
      route('DELETE', '/users/:id'),
      route('GET', '/static/*file'),
      route('GET', '/:slug'),
    )
    const paths = ['/', '/users', '/users/1', '/users/1/posts', '/users/1/posts/9', '/static/a/b', '/static', '/zzz', '/users/a%2Fb', '/users/1/2/3']
    for (const method of ['GET', 'HEAD', 'POST', 'DELETE', 'PUT']) {
      for (const path of paths) assertSameAsMatchRoute(table, method, path)
    }
  })
})

describe('createVersionedMatcher', () => {
  it('matches matchVersioned for exact, fallback and unknown versions', () => {
    const table = [versioned('GET', '/items', '1'), versioned('GET', '/items', '2'), versioned('GET', '/ping'), versioned('GET', '/only-v2', '2')]
    const matcher = createVersionedMatcher(table)
    const probes: [string, string[], string | undefined][] = [
      ['GET', ['items'], '1'],
      ['GET', ['items'], '2'],
      ['GET', ['items'], '3'],
      ['GET', ['items'], undefined],
      ['GET', ['ping'], '2'],
      ['GET', ['only-v2'], '1'],
      ['GET', ['ping'], undefined],
      ['DELETE', ['items'], '2'],
    ]
    for (const [method, path, version] of probes) {
      assert.deepEqual(outcome(() => matcher.match(method, path, version)), outcome(() => matchVersioned(table, method, path, version)), `${method} ${path} ${version}`)
    }
  })

  it('serves a versioned route before an unversioned one with the same path', () => {
    const table = [versioned('GET', '/items'), versioned('GET', '/items', '2')]
    const found = createVersionedMatcher(table).match('GET', ['items'], '2')
    assert.equal(found.type === 'match' ? found.route.name : undefined, 'GET /items@2')
  })
})
