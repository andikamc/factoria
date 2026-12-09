import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { abortReason, escapeHtml, isPlainObject, isRecord, mediaType, normalizeRoutePrefix, readCookie, snakeCase } from '../src/index.ts'

describe('support: escapeHtml', () => {
  const cases: [string, unknown, string][] = [
    ['null prints nothing', null, ''],
    ['undefined prints nothing', undefined, ''],
    ['a number is stringified', 42, '42'],
    ['a plain string without special characters is unchanged', 'hello', 'hello'],
    ['all six special characters are escaped', `& < > " ' \``, '&amp; &lt; &gt; &quot; &#39; &#96;'],
    ['a SafeString-like object is stringified, not unwrapped', { toString: () => '<b>' }, '&lt;b&gt;'],
  ]
  for (const [name, input, expected] of cases) {
    it(name, () => assert.equal(escapeHtml(input), expected))
  }
})

describe('support: isRecord', () => {
  const cases: [string, unknown, boolean][] = [
    ['a plain object is a record', { a: 1 }, true],
    ['an empty object is a record', {}, true],
    ['an array is not a record', [1, 2], false],
    ['null is not a record', null, false],
    ['undefined is not a record', undefined, false],
    ['a string is not a record', 'x', false],
    ['a Date counts as a record', new Date(0), true],
  ]
  for (const [name, input, expected] of cases) {
    it(name, () => assert.equal(isRecord(input), expected))
  }
})

describe('support: isPlainObject', () => {
  class Point {
    x = 1
  }
  const cases: [string, unknown, boolean][] = [
    ['an object literal is plain', { a: 1 }, true],
    ['an Object.create(null) object is plain', Object.create(null), true],
    ['a class instance is not plain', new Point(), false],
    ['an array is not plain', [], false],
    ['a Date is not plain', new Date(0), false],
    ['null is not plain', null, false],
    ['a string is not plain', 'x', false],
  ]
  for (const [name, input, expected] of cases) {
    it(name, () => assert.equal(isPlainObject(input), expected))
  }
})

describe('support: readCookie', () => {
  const cases: [string, string | null, string, string | undefined][] = [
    ['reads a cookie from a header', 'a=1; b=2', 'b', '2'],
    ['trims spaces around names and values', '  a  =  one  ; b=2', 'a', 'one'],
    ['returns undefined for a missing cookie', 'a=1', 'b', undefined],
    ['returns undefined for a null header', null, 'a', undefined],
    ['the first of duplicate names wins', 'a=first; a=second', 'a', 'first'],
    ['a part without "=" is skipped', 'flag; a=1', 'a', '1'],
    ['a name that only prefixes another does not match', 'ab=1', 'a', undefined],
    ['a part that starts with "=" has no name and is skipped', '=x; a=1', 'a', '1'],
    ['the value is returned as sent, without percent-decoding', 'a=%E0%A4%A', 'a', '%E0%A4%A'],
    ['a value that contains "=" keeps everything after the first "="', 'a=b=c', 'a', 'b=c'],
  ]
  for (const [name, header, cookieName, expected] of cases) {
    it(name, () => assert.equal(readCookie(header, cookieName), expected))
  }
})

describe('support: mediaType', () => {
  const cases: [string, [string, string][], string][] = [
    ['strips parameters', [['content-type', 'application/json; charset=utf-8']], 'application/json'],
    ['lowercases', [['content-type', 'Text/HTML']], 'text/html'],
    ['trims surrounding whitespace', [['content-type', '  text/plain  ']], 'text/plain'],
    ['is empty when the header is missing', [], ''],
    ['is empty for an empty header', [['content-type', '']], ''],
  ]
  for (const [name, entries, expected] of cases) {
    it(name, () => assert.equal(mediaType(new Headers(entries)), expected))
  }
})

describe('support: snakeCase', () => {
  const cases: [string, string][] = [
    ['userId', 'user_id'],
    ['HTTPServer', 'h_t_t_p_server'],
    ['already_snake', 'already_snake'],
    ['', ''],
  ]
  for (const [input, expected] of cases) {
    it(`${input} → ${expected}`, () => assert.equal(snakeCase(input), expected))
  }
})

describe('support: normalizeRoutePrefix', () => {
  const cases: [string, string][] = [
    ['', '/'],
    ['/', '/'],
    ['admin/', '/admin'],
    ['/admin//', '/admin'],
    ['/admin', '/admin'],
    ['admin', '/admin'],
  ]
  for (const [input, expected] of cases) {
    it(`'${input}' → '${expected}'`, () => assert.equal(normalizeRoutePrefix(input), expected))
  }
})

describe('support: abortReason', () => {
  it('returns the signal reason when it is an Error', () => {
    const reason = new Error('stop')
    const controller = new AbortController()
    controller.abort(reason)
    assert.equal(abortReason(controller.signal), reason)
  })

  it('wraps a string reason in an AbortError DOMException', () => {
    const controller = new AbortController()
    controller.abort('stop')
    const error = abortReason(controller.signal)
    assert.ok(error instanceof DOMException)
    assert.equal(error.name, 'AbortError')
    assert.equal(error.message, 'The query was aborted')
  })

  it('wraps a missing reason in an AbortError DOMException', () => {
    const controller = new AbortController()
    controller.abort()
    const error = abortReason(controller.signal)
    assert.ok(error instanceof DOMException)
    assert.equal(error.name, 'AbortError')
  })
})
