import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { pageHref, withQuery } from '../src/index.ts'

describe('withQuery', () => {
  it('appends a query string from the object, in key order', () => {
    assert.equal(withQuery('/users', { page: 2, sort: 'name' }), '/users?page=2&sort=name')
  })

  it('skips undefined and null values', () => {
    assert.equal(withQuery('/users', { a: undefined, b: null, c: 'x' }), '/users?c=x')
  })

  it('repeats a key once per array item', () => {
    assert.equal(withQuery('/users', { tag: ['a', 'b', 3] }), '/users?tag=a&tag=b&tag=3')
  })

  it('writes booleans as true and false', () => {
    assert.equal(withQuery('/users', { active: true, archived: false }), '/users?active=true&archived=false')
  })

  it('appends with & when the path already has a query', () => {
    assert.equal(withQuery('/users?page=1', { sort: 'name' }), '/users?page=1&sort=name')
  })

  it('keeps a #fragment at the end', () => {
    assert.equal(withQuery('/users#top', { page: 2 }), '/users?page=2#top')
    assert.equal(withQuery('/users?a=1#top', { b: 2 }), '/users?a=1&b=2#top')
  })

  it('returns the path unchanged when nothing is added', () => {
    assert.equal(withQuery('/users', {}), '/users')
    assert.equal(withQuery('/users?a=1', { b: undefined, c: null }), '/users?a=1')
    assert.equal(withQuery('/users#top', {}), '/users#top')
  })

  it('encodes spaces, ampersands, equals signs and non-ASCII', () => {
    const href = withQuery('/search', { q: 'a b&c=d', city: 'Jakarta é' })
    assert.equal(href, '/search?q=a+b%26c%3Dd&city=Jakarta+%C3%A9')
    assert.deepEqual(Object.fromEntries(new URL(href, 'http://x').searchParams), { q: 'a b&c=d', city: 'Jakarta é' })
  })
})

const ctx = (href: string) => ({ url: new URL(href) })

describe('pageHref', () => {
  it('keeps the current query and sets the patched key', () => {
    assert.equal(pageHref(ctx('http://app.test/users?sort=name&page=1'), { page: 2 }), '/users?sort=name&page=2')
  })

  it('replaces every existing value of a patched key', () => {
    assert.equal(pageHref(ctx('http://app.test/users?tag=a&tag=b&x=1'), { tag: 'c' }), '/users?tag=c&x=1')
  })

  it('deletes a key whose patch value is null or undefined', () => {
    assert.equal(pageHref(ctx('http://app.test/users?page=3&sort=name'), { page: undefined, sort: null }), '/users')
  })

  it('returns only the pathname when no parameters remain', () => {
    assert.equal(pageHref(ctx('http://app.test/users'), {}), '/users')
  })

  it('never includes the origin', () => {
    assert.equal(pageHref(ctx('https://example.com:8443/a/b?x=1'), { y: 2 }), '/a/b?x=1&y=2')
  })

  it('encodes patched values and keeps array items as repeated keys', () => {
    assert.equal(pageHref(ctx('http://app.test/s'), { q: 'a b&c', tag: ['x', 'y'] }), '/s?q=a+b%26c&tag=x&tag=y')
  })
})
