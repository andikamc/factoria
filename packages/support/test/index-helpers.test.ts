import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { escapeLike, escapeXml, mediaType, parseMediaType } from '../src/index.ts'

describe('support: escapeXml', () => {
  const cases: [string, unknown, string][] = [
    ['null prints nothing', null, ''],
    ['undefined prints nothing', undefined, ''],
    ['a number is stringified', 42, '42'],
    ['plain text is unchanged', 'hello', 'hello'],
    ['the five XML specials are escaped', `& < > " '`, '&amp; &lt; &gt; &quot; &apos;'],
    ['a backtick is not escaped, unlike escapeHtml', '`', '`'],
  ]
  for (const [name, input, expected] of cases) {
    it(name, () => assert.equal(escapeXml(input), expected))
  }
})

describe('support: parseMediaType', () => {
  it('drops parameters and lowercases the type', () => {
    assert.equal(parseMediaType('Text/HTML; charset=utf-8'), 'text/html')
    assert.equal(parseMediaType('  application/json  '), 'application/json')
  })

  it('is empty when the value is absent or blank', () => {
    assert.equal(parseMediaType(null), '')
    assert.equal(parseMediaType(undefined), '')
    assert.equal(parseMediaType(''), '')
    assert.equal(parseMediaType('; charset=utf-8'), '')
  })
})

describe('support: mediaType (unchanged behaviour)', () => {
  it('reads the content-type header exactly as before', () => {
    assert.equal(mediaType(new Headers({ 'content-type': 'Application/JSON; charset=utf-8' })), 'application/json')
    assert.equal(mediaType(new Headers()), '')
  })

  it('agrees with parseMediaType on the same value', () => {
    const value = ' Image/PNG ;q=1'
    assert.equal(mediaType(new Headers({ 'content-type': value })), parseMediaType(value))
  })
})

describe('support: escapeLike', () => {
  it('escapes % and _ with the default ! escape character', () => {
    assert.equal(escapeLike('50%_off'), '50!%!_off')
  })

  it('refuses an escape character that would leave wildcards live', () => {
    for (const escapeChar of ['', '!!', '%', '_']) assert.throws(() => escapeLike('a%b', escapeChar), RangeError)
  })

  it('escapes the escape character itself', () => {
    assert.equal(escapeLike('a!b'), 'a!!b')
    assert.equal(escapeLike('!%'), '!!!%')
  })

  it('uses the escape character the caller names', () => {
    assert.equal(escapeLike('100\\%_', '\\'), '100\\\\\\%\\_')
  })

  it('leaves ordinary text unchanged', () => {
    assert.equal(escapeLike('plain text'), 'plain text')
    assert.equal(escapeLike(''), '')
  })
})
