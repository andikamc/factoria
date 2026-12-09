import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { detectRouteConflicts, extractRoutes } from '../src/index.ts'
import type { RouteManifestEntry } from '../src/index.ts'
import { canonicalPath } from '../src/route-aot.ts'

/** Shorthand for a manifest entry at a fixed column, with its normalized path computed as the extractor does. */
function entryOf(method: string, path: string, file: string, line: number, version?: string | number): RouteManifestEntry {
  return {
    method,
    path,
    normalizedPath: canonicalPath(path),
    file,
    line,
    column: 1,
    ...(version === undefined ? {} : { version }),
  }
}

describe('extractRoutes: HTTP methods', () => {
  it('reads every router method with its literal path', () => {
    const source = [
      "router.get('/users', list)",
      "router.post('/users', create)",
      "router.put('/users/:id', replace)",
      "router.patch('/users/:id', update)",
      "router.delete('/users/:id', remove)",
      "router.head('/health', head)",
      "router.options('/users', opts)",
      "router.any('/hook', any)",
    ].join('\n')
    const routes = extractRoutes(source, 'app/routes.ts')
    assert.deepEqual(
      routes.map((r) => [r.method, r.path, r.line]),
      [
        ['GET', '/users', 1],
        ['POST', '/users', 2],
        ['PUT', '/users/:id', 3],
        ['PATCH', '/users/:id', 4],
        ['DELETE', '/users/:id', 5],
        ['HEAD', '/health', 6],
        ['OPTIONS', '/users', 7],
        ['ANY', '/hook', 8],
      ],
    )
    assert.equal(routes[0]!.file, 'app/routes.ts')
    assert.equal(routes[0]!.column, 8)
  })

  it('skips calls whose first argument is not a literal path', () => {
    const routes = extractRoutes("router.get(path, h)\nrouter.get(`/x/${id}`, h)\nrouter.get('relative', h)", 'a.ts')
    assert.deepEqual(routes, [])
  })
})

describe('extractRoutes: route options', () => {
  it('reads a static name and version from the options object', () => {
    const [numeric, textual, plain] = extractRoutes(
      "router.get('/a', { name: 'a.show', version: 1 }, h)\nrouter.get('/b', { version: 'v2' }, h)\nrouter.get('/c', { name: 'c' }, h)",
      'a.ts',
    )
    assert.equal(numeric!.name, 'a.show')
    assert.equal(numeric!.version, 1)
    assert.equal(textual!.version, 'v2')
    assert.equal(textual!.name, undefined)
    assert.equal(plain!.name, 'c')
    assert.equal(plain!.version, undefined)
  })

  it('skips a route whose version is not a literal, since it cannot be known statically', () => {
    assert.deepEqual(extractRoutes("router.get('/a', { version: v }, h)", 'a.ts'), [])
  })
})

describe('extractRoutes: groups', () => {
  it('joins a string group prefix onto each route inside the callback', () => {
    const source = "router.group('/api', (r) => {\n  r.get('/users', h)\n})\nrouter.get('/outside', h)"
    const routes = extractRoutes(source, 'a.ts')
    assert.deepEqual(
      routes.map((r) => [r.path, r.line]),
      [
        ['/api/users', 2],
        ['/outside', 4],
      ],
    )
  })

  it('applies an options-object prefix and version to the routes inside', () => {
    const source = "router.group({ prefix: '/v1', version: 1 }, (r) => {\n  r.get('/items/:id', h)\n})"
    const [route] = extractRoutes(source, 'a.ts')
    assert.equal(route!.path, '/v1/items/:id')
    assert.equal(route!.version, 1)
  })

  it('combines nested groups and lets the innermost version win', () => {
    const source = [
      "router.group({ prefix: '/api', version: 1 }, (r) => {",
      "  r.group({ prefix: '/v2', version: 2 }, (r2) => {",
      "    r2.get('/users', h)",
      '  })',
      "  r.get('/status', h)",
      '})',
    ].join('\n')
    const [inner, outer] = extractRoutes(source, 'a.ts')
    assert.equal(inner!.path, '/api/v2/users')
    assert.equal(inner!.version, 2)
    assert.equal(outer!.path, '/api/status')
    assert.equal(outer!.version, 1)
  })

  it('lets a route option override the group version', () => {
    const source = "router.group({ version: 1 }, (r) => {\n  r.get('/x', { version: 3 }, h)\n})"
    const [route] = extractRoutes(source, 'a.ts')
    assert.equal(route!.version, 3)
  })

  it('skips the routes of a group whose prefix is not a literal', () => {
    assert.deepEqual(extractRoutes("router.group(prefix, (r) => { r.get('/x', h) })", 'a.ts'), [])
  })
})

describe('extractRoutes: comments and strings', () => {
  it('ignores routes inside line and block comments', () => {
    const source = [
      "// router.get('/fake', h)",
      "/* router.post('/also-fake', h) */",
      "router.get('/real', h)",
    ].join('\n')
    assert.deepEqual(
      extractRoutes(source, 'a.ts').map((r) => r.path),
      ['/real'],
    )
  })

  it('ignores routes written inside string and template literals', () => {
    const source = [
      "const doc = \"router.get('/in-string', h)\"",
      "const tpl = `router.get('/in-template', h)`",
      "router.get('/real', h)",
    ].join('\n')
    assert.deepEqual(
      extractRoutes(source, 'a.ts').map((r) => r.path),
      ['/real'],
    )
  })
})

describe('detectRouteConflicts', () => {
  const entry = entryOf

  it('reports a duplicate static route with the file and line of the first one', () => {
    const routes = [entry('GET', '/users', 'a.ts', 3), entry('GET', '/users', 'b.ts', 9)]
    const diagnostics = detectRouteConflicts(routes)
    assert.equal(diagnostics.length, 1)
    const [diagnostic] = diagnostics
    assert.equal(diagnostic!.severity, 'warning')
    assert.equal(diagnostic!.code, 'FCT_E098')
    assert.equal(diagnostic!.file, 'b.ts')
    assert.equal(diagnostic!.line, 9)
    assert.match(diagnostic!.message, /a\.ts:3/)
    assert.ok(diagnostic!.hint !== undefined)
  })

  it('catches a parameter alias such as /users/:id versus /users/:userId', () => {
    const routes = [entry('GET', '/users/:id', 'a.ts', 1), entry('GET', '/users/:userId', 'b.ts', 2)]
    const [diagnostic] = detectRouteConflicts(routes)
    assert.ok(diagnostic !== undefined)
    assert.equal(diagnostic!.file, 'b.ts')
    assert.match(diagnostic!.message, /parameter names differ/)
  })

  it('treats optional and wildcard params by their placeholder shape', () => {
    const routes = [entry('GET', '/files/*rest', 'a.ts', 1), entry('GET', '/files/*path', 'b.ts', 2)]
    assert.equal(detectRouteConflicts(routes).length, 1)
  })

  it('reports a conflict between ANY and a specific method on the same path', () => {
    const routes = [entry('GET', '/hook', 'a.ts', 1), entry('ANY', '/hook', 'b.ts', 2)]
    assert.equal(detectRouteConflicts(routes).length, 1)
  })

  it('does not report the same path under different methods or different versions', () => {
    const different = [entry('GET', '/users', 'a.ts', 1), entry('POST', '/users', 'b.ts', 2)]
    const versioned = [entry('GET', '/users', 'a.ts', 1, 1), entry('GET', '/users', 'b.ts', 2, 2)]
    assert.deepEqual(detectRouteConflicts(different), [])
    assert.deepEqual(detectRouteConflicts(versioned), [])
  })

  it('reports nothing for a clean route set', () => {
    assert.deepEqual(detectRouteConflicts([entry('GET', '/a', 'a.ts', 1), entry('GET', '/b', 'a.ts', 2)]), [])
  })
})
