import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  abortReason,
  escapeHtml,
  escapeLike,
  escapeXml,
  isPlainObject,
  isRecord,
  mediaType,
  normalizeRoutePrefix,
  parseMediaType,
  readCookie,
  snakeCase,
} from '../src/index.ts'
import { JsonDepthError, safeJsonParse, safeJsonParseOr } from '../src/json.ts'

test('escapeHtml escapes six characters and treats null as empty', () => {
  assert.equal(escapeHtml('<b>"a" & \'b\' `c`</b>'), '&lt;b&gt;&quot;a&quot; &amp; &#39;b&#39; &#96;c&#96;&lt;/b&gt;')
  assert.equal(escapeHtml(null), '')
  assert.equal(escapeHtml(undefined), '')
  assert.equal(escapeHtml(7), '7')
})

test('escapeXml uses &apos; where escapeHtml uses &#39;', () => {
  assert.equal(escapeXml("it's"), 'it&apos;s')
  assert.equal(escapeHtml("it's"), 'it&#39;s')
})

test('isRecord accepts class instances and Dates; isPlainObject does not', () => {
  class Thing {
    readonly kind = 'thing'
  }
  assert.equal(isRecord(new Thing()), true)
  assert.equal(isRecord(new Date()), true)
  assert.equal(isRecord([]), false)
  assert.equal(isRecord(null), false)
  assert.equal(isPlainObject({}), true)
  assert.equal(isPlainObject(Object.create(null)), true)
  assert.equal(isPlainObject(new Thing()), false)
  assert.equal(isPlainObject(new Date()), false)
})

test('readCookie returns the first match, trimmed and not percent-decoded', () => {
  assert.equal(readCookie('theme=dark; sid=abc', 'sid'), 'abc')
  assert.equal(readCookie('a=1; a=2', 'a'), '1')
  assert.equal(readCookie(null, 'a'), undefined)
  assert.equal(readCookie('a=%2F%2B', 'a'), '%2F%2B')
})

test('parseMediaType and mediaType drop parameters and lowercase', () => {
  assert.equal(parseMediaType('Application/JSON; charset=utf-8'), 'application/json')
  assert.equal(parseMediaType(null), '')
  assert.equal(mediaType(new Headers({ 'content-type': 'Text/HTML; charset=UTF-8' })), 'text/html')
  assert.equal(mediaType(new Headers()), '')
})

test('normalizeRoutePrefix adds a leading slash and trims trailing ones', () => {
  assert.equal(normalizeRoutePrefix(''), '/')
  assert.equal(normalizeRoutePrefix('admin/'), '/admin')
  assert.equal(normalizeRoutePrefix('/admin//'), '/admin')
  assert.equal(normalizeRoutePrefix('a//b'), '/a//b')
})

test('snakeCase splits every acronym letter, as the contract states', () => {
  assert.equal(snakeCase('userId'), 'user_id')
  assert.equal(snakeCase('already_snake'), 'already_snake')
  assert.equal(snakeCase('HTTPServer'), 'h_t_t_p_server')
  assert.equal(snakeCase('getURLID'), 'get_u_r_l_i_d')
})

test('escapeLike escapes the escape character, % and _', () => {
  assert.equal(escapeLike('100%'), '100!%')
  assert.equal(escapeLike('a_b'), 'a!_b')
  assert.equal(escapeLike('a!b'), 'a!!b')
  assert.equal(escapeLike('a%b', '\\'), 'a\\%b')
  assert.throws(() => escapeLike('a', '%%'), RangeError)
  assert.throws(() => escapeLike('a', '%'), RangeError)
})

test('abortReason keeps an Error reason and wraps anything else', () => {
  const controller = new AbortController()
  const own = new Error('timeout')
  controller.abort(own)
  assert.equal(abortReason(controller.signal), own)
  const plain = new AbortController()
  plain.abort('a string')
  assert.equal(abortReason(plain.signal).name, 'AbortError')
})

test('safeJsonParse drops prototype keys at every depth', () => {
  const value = safeJsonParse('{"a":1,"__proto__":{"polluted":true},"nested":{"constructor":{"x":1},"ok":2}}')
  assert.equal(Object.getPrototypeOf(value), null)
  const record = value as Record<string, unknown>
  assert.equal(Object.hasOwn(record, '__proto__'), false)
  const nested = record.nested as Record<string, unknown>
  assert.equal(Object.hasOwn(nested, 'constructor'), false)
  assert.equal(nested.ok, 2)
})

test('safeJsonParseOr falls back only for a syntax error', () => {
  assert.deepEqual(safeJsonParseOr('{not json', { fallback: true }), { fallback: true })
  assert.throws(() => safeJsonParse('[[[[[1]]]]]', { maxDepth: 3 }), JsonDepthError)
  assert.throws(() => safeJsonParse('{oops'), SyntaxError)
})
