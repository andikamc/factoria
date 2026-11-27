import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { compilePattern, compareSpecificity, matchRoute, splitPath } from '../src/pattern.ts'
import type { CompiledPattern } from '../src/pattern.ts'

const route = (method: string, pattern: string) => ({ method, compiled: compilePattern(pattern) })
const sorted = (patterns: readonly string[]) => patterns.map((pattern) => route('GET', pattern)).toSorted((a, b) => compareSpecificity(a.compiled, b.compiled))

function params(compiled: CompiledPattern, path: string) {
  const found = matchRoute([{ method: 'GET', compiled }], 'GET', splitPath(path))
  return found.type === 'match' ? { ...found.params } : undefined
}

describe('pattern compiler', () => {
  it('lists params in order, marking optional ones and the wildcard', () => {
    assert.deepEqual(compilePattern('/orgs/:org/users/:id?').params, ['org', 'id?'])
    assert.deepEqual(compilePattern('/files/*').params, ['wildcard'])
    assert.deepEqual(compilePattern('/files/*path').params, ['path'])
  })

  it('normalizes the trailing slash', () => {
    assert.equal(compilePattern('/users/').pattern, '/users')
    assert.equal(compilePattern('/').pattern, '/')
  })

  for (const bad of ['/users/(\\d+)', '/a/[id]', '/a/{id}', '/a+', '/a|b', '/^a', '/a$', '/a\\b', '/users/:id(\\d+)', '/a*b']) {
    it(`rejects regex-like pattern ${bad} with FCT_E045`, () => {
      assert.throws(() => compilePattern(bad), { code: 'FCT_E045' })
    })
  }

  it('rejects invalid names, duplicates, empty middle segments and misplaced wildcards or optionals', () => {
    for (const bad of ['/:1id', '/:', '/:a-b', '/:__proto__', '/:id/:id', '/a//b', 'users', '/*/x', '/:a?/:b', '/:a?/*rest', '/:a?x']) {
      assert.throws(() => compilePattern(bad), { code: 'FCT_E045' }, bad)
    }
  })
})

describe('matching without regex', () => {
  it('extracts and decodes params, and ignores a trailing slash', () => {
    const pattern = compilePattern('/users/:id')
    assert.deepEqual(params(pattern, '/users/42'), { id: '42' })
    assert.deepEqual(params(pattern, '/users/a%20b'), { id: 'a b' })
    assert.deepEqual(params(pattern, '/users/42/'), { id: '42' })
    assert.equal(params(pattern, '/users'), undefined)
    assert.equal(params(pattern, '/users/42/extra'), undefined)
  })

  // Was: `/users/a%2Fb` gave { id: 'a/b' }. A param must stay one plain segment (F3), so it is now FCT_E047.
  it('a param that decodes to "/", "\\" or NUL is FCT_E047', () => {
    const pattern = compilePattern('/users/:id')
    for (const path of ['/users/a%2Fb', '/users/a%5Cb', '/users/a%00b', '/users/%2E%2e%2Fadmin']) {
      assert.throws(() => params(pattern, path), { code: 'FCT_E047' }, path)
    }
    assert.deepEqual(params(pattern, '/users/a%20b'), { id: 'a b' })
  })

  it('a wildcard keeps "/" but rejects NUL and "." / ".." segments', () => {
    const wildcard = compilePattern('/files/*path')
    assert.deepEqual(params(wildcard, '/files/a%2Fb'), { path: 'a/b' })
    for (const path of ['/files/a%00b', '/files/a/%2e%2e/b', '/files/a/./b', '/files/a%2F..%2Fb', '/files/%2e']) {
      assert.throws(() => params(wildcard, path), { code: 'FCT_E047' }, path)
    }
  })

  it('matches optional params and wildcards', () => {
    const optional = compilePattern('/posts/:id?')
    assert.deepEqual(params(optional, '/posts'), {})
    assert.deepEqual(params(optional, '/posts/9'), { id: '9' })
    const wildcard = compilePattern('/files/*path')
    assert.deepEqual(params(wildcard, '/files/a/b/c.txt'), { path: 'a/b/c.txt' })
    assert.equal(params(wildcard, '/files'), undefined)
  })

  it('params are prototype-less', () => {
    const found = matchRoute([route('GET', '/:id')], 'GET', ['x'])
    assert.ok(found.type === 'match')
    assert.equal(Object.getPrototypeOf(found.params), null)
  })

  it('malformed percent-encoding is FCT_E047', () => {
    assert.throws(() => splitPath('/users/%E0%A4%A'), { code: 'FCT_E047' })
  })

  it('prefers static over param over wildcard, comparing segment by segment from the left', () => {
    assert.deepEqual(
      sorted(['/files/*', '/files/:name', '/files/new', '/:any/new']).map((entry) => entry.compiled.pattern),
      ['/files/new', '/files/:name', '/files/*', '/:any/new'],
    )
    const table = sorted(['/users/:id', '/users/me'])
    const found = matchRoute(table, 'GET', ['users', 'me'])
    assert.ok(found.type === 'match')
    assert.equal(found.route.compiled.pattern, '/users/me')
  })

  it('reports Allow for a known path with another method, and not-found otherwise', () => {
    const table = [route('GET', '/a'), route('POST', '/a'), route('GET', '/b')]
    const wrong = matchRoute(table, 'DELETE', ['a'])
    assert.deepEqual(wrong, { type: 'method-not-allowed', allow: ['GET', 'HEAD', 'POST'] })
    assert.deepEqual(matchRoute(table, 'GET', ['zzz']), { type: 'not-found' })
  })

  it('HEAD is served by GET routes', () => {
    assert.equal(matchRoute([route('GET', '/a')], 'HEAD', ['a']).type, 'match')
  })
})
