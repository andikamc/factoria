import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  camelCase,
  constantCase,
  dedent,
  formatRelativeTime,
  interpolate,
  kebabCase,
  lowerFirst,
  mask,
  pascalCase,
  sanitizeFilename,
  titleCase,
  truncate,
  upperFirst,
  words,
} from '../src/string.ts'

const bytes = (text: string): number => new TextEncoder().encode(text).byteLength
const FAMILY = '👨\u200d👩\u200d👧'

describe('string: words', () => {
  const cases: [string, string, string[]][] = [
    ['splits on dash, underscore, slash, dot and whitespace', 'a-b_c/d.e f', ['a', 'b', 'c', 'd', 'e', 'f']],
    ['splits a lower-to-upper case change', 'fooBar', ['foo', 'Bar']],
    ['keeps an acronym together until its last capital starts a word', 'XMLHttpRequest', ['XML', 'Http', 'Request']],
    ['keeps an all-caps run as one word', 'HTTPServer', ['HTTP', 'Server']],
    ['digits do not start a word on a case change', 'version2Beta', ['version2Beta']],
    ['empty input has no words', '', []],
    ['only separators have no words', '__--//', []],
    ['splits Unicode letters by case', 'ÉcoleNormale', ['École', 'Normale']],
    ['uncased scripts stay one word', '日本語テキスト', ['日本語テキスト']],
  ]
  for (const [name, input, expected] of cases) {
    it(name, () => assert.deepEqual(words(input), expected))
  }
})

describe('string: case conversion', () => {
  it('camelCase keeps the first word lower-case', () => {
    assert.equal(camelCase('XMLHttpRequest'), 'xmlHttpRequest')
    assert.equal(camelCase('user_id'), 'userId')
    assert.equal(camelCase('Émile test'), 'émileTest')
  })
  it('camelCase of an empty string is empty', () => assert.equal(camelCase(''), ''))
  it('pascalCase capitalises every word', () => {
    assert.equal(pascalCase('blog-post'), 'BlogPost')
    assert.equal(pascalCase('XMLHttpRequest'), 'XmlHttpRequest')
  })
  it('kebabCase lower-cases words joined by dashes', () => {
    assert.equal(kebabCase('HTTPServer'), 'http-server')
    assert.equal(kebabCase('userId2'), 'user-id2')
    assert.equal(kebabCase(''), '')
  })
  it('constantCase upper-cases words joined by underscores', () => {
    assert.equal(constantCase('userId'), 'USER_ID')
    assert.equal(constantCase('blog-post'), 'BLOG_POST')
  })
  it('titleCase keeps minor words lower-case after the first word', () => {
    assert.equal(titleCase('the lord of the rings'), 'The Lord of the Rings')
    assert.equal(titleCase('a tale_of-two cities'), 'A Tale of Two Cities')
  })
  it('titleCase does not lower-case the first word when it is minor', () => {
    assert.equal(titleCase('of mice'), 'Of Mice')
  })
  it('a Turkish dotted capital I is lower-cased without locale rules', () => {
    assert.equal(kebabCase('İZMİR'), 'i\u0307zmi\u0307r')
    assert.equal(camelCase('İstanbulBüyük'), 'i\u0307stanbulBüyük')
  })
})

describe('string: upperFirst and lowerFirst', () => {
  it('change only the first character', () => {
    assert.equal(upperFirst('émile'), 'Émile')
    assert.equal(lowerFirst('ÉCOLE'), 'éCOLE')
  })
  it('handle an astral letter as one character', () => {
    assert.equal(upperFirst('\u{10428}bc'), '\u{10400}bc')
  })
  it('return an empty string unchanged', () => {
    assert.equal(upperFirst(''), '')
    assert.equal(lowerFirst(''), '')
  })
})

describe('string: truncate', () => {
  it('keeps text that already fits', () => assert.equal(truncate('abc', 5), 'abc'))
  it('appends the omission and stays within maxLength', () => {
    assert.equal(truncate('hello world', 8), 'hello w…')
    assert.equal(truncate('hello world', 8, { omission: '...' }), 'hello...')
  })
  it('returns the empty string unchanged', () => assert.equal(truncate('', 3), ''))
  it('never splits a ZWJ emoji sequence', () => {
    assert.equal(truncate(`${FAMILY}${FAMILY}x`, 2, { omission: '' }), FAMILY + FAMILY)
    assert.equal(truncate(`${FAMILY}${FAMILY}x`, 2), `${FAMILY}…`)
  })
  it('never splits a combining mark from its base', () => {
    assert.equal(truncate('e\u0301e\u0301e\u0301', 2, { omission: '' }), 'e\u0301e\u0301')
  })
  it('counts CJK characters as one each', () => assert.equal(truncate('日本語テキスト', 4), '日本語…'))
  it('cuts at a word boundary when asked', () => {
    assert.equal(truncate('the quick brown fox', 12, { wordBoundary: true }), 'the quick…')
    assert.equal(truncate('the quick brown fox', 12), 'the quick b…')
  })
  it('falls back to the omission alone when nothing else fits', () => {
    assert.equal(truncate('abc', 1), '…')
  })
  it('throws RangeError for a non-positive or fractional maxLength', () => {
    assert.throws(() => truncate('x', 0), RangeError)
    assert.throws(() => truncate('x', -1), RangeError)
    assert.throws(() => truncate('x', 1.5), RangeError)
    assert.throws(() => truncate('x', Number.NaN), RangeError)
  })
  it('throws RangeError when the omission is longer than maxLength', () => {
    assert.throws(() => truncate('abc', 2, { omission: '...' }), RangeError)
  })
})

describe('string: mask', () => {
  it('keeps the requested start and end visible', () => {
    assert.equal(mask('john@example.com', { start: 2, end: 4 }), 'jo' + '*'.repeat(10) + '.com')
  })
  it('masks everything by default', () => assert.equal(mask('secret'), '******'))
  it('uses the given mask character', () => {
    assert.equal(mask('4111111111111111', { end: 4, char: '#' }), '#'.repeat(12) + '1111')
  })
  it('masks a value fully when start and end cover it', () => {
    assert.equal(mask('ab', { start: 1, end: 1 }), '**')
    assert.equal(mask('abc', { start: 2, end: 2 }), '***')
  })
  it('keeps the first and last of a longer value', () => assert.equal(mask('abcd', { start: 1, end: 1 }), 'a**d'))
  it('counts a ZWJ emoji sequence as one grapheme', () => assert.equal(mask(`${FAMILY}x`, { end: 1 }), '*x'))
  it('keeps a combining mark with its base', () => assert.equal(mask('e\u0301abc', { start: 1 }), 'e\u0301***'))
  it('counts CJK characters as one each', () => assert.equal(mask('日本語', { start: 1 }), '日**'))
  it('returns the empty string unchanged', () => assert.equal(mask(''), ''))
  it('throws RangeError for a negative or fractional count', () => {
    assert.throws(() => mask('abc', { start: -1 }), RangeError)
    assert.throws(() => mask('abc', { end: 1.5 }), RangeError)
  })
  it('throws RangeError when char is not exactly one grapheme', () => {
    assert.throws(() => mask('abc', { char: '' }), RangeError)
    assert.throws(() => mask('abc', { char: 'ab' }), RangeError)
  })
})

describe('string: interpolate', () => {
  it('fills a placeholder', () => assert.equal(interpolate('Hello {name}', { name: 'Ada' }), 'Hello Ada'))
  it('fills a dotted path', () => {
    assert.equal(interpolate('{user.address.city}', { user: { address: { city: 'Jakarta' } } }), 'Jakarta')
  })
  it('writes doubled braces as literal braces', () => {
    assert.equal(interpolate('{{literal}} {x}', { x: 1 }), '{literal} 1')
  })
  it('converts values with String()', () => {
    assert.equal(interpolate('{n} {d} {u}', { n: 42, d: null, u: undefined }), '42 null undefined')
  })
  it('throws on a missing value by default, naming it', () => {
    assert.throws(() => interpolate('{missing}', {}), /missing/)
  })
  it('never reads prototype properties', () => {
    for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      assert.throws(() => interpolate(`{${key}}`, {}), /no value/)
      assert.equal(interpolate(`{${key}}`, {}, { onMissing: 'keep' }), `{${key}}`)
      assert.equal(interpolate(`{${key}}`, {}, { onMissing: 'empty' }), '')
    }
  })
  it('does not read an inherited property of a value object', () => {
    const values = Object.create({ inherited: 'no' }) as Record<string, unknown>
    assert.equal(interpolate('{inherited}', values, { onMissing: 'keep' }), '{inherited}')
  })
  it('reads an own __proto__ key from parsed JSON', () => {
    const values = JSON.parse('{"__proto__": "own"}') as Record<string, unknown>
    assert.equal(interpolate('{__proto__}', values), 'own')
  })
  it('does not walk into a primitive for a dotted path', () => {
    assert.throws(() => interpolate('{a.length}', { a: 'xy' }), /a\.length/)
    assert.equal(interpolate('{a.length}', { a: 'xy' }, { onMissing: 'keep' }), '{a.length}')
  })
  it('removes a missing placeholder with onMissing empty', () => {
    assert.equal(interpolate('a{b}c', {}, { onMissing: 'empty' }), 'ac')
  })
})

describe('string: dedent', () => {
  it('removes the shared indentation and the surrounding blank lines', () => {
    assert.equal(dedent('\n    a\n      b\n    '), 'a\n  b')
  })
  it('works as a tagged template', () => {
    assert.equal(dedent`
      x
      y
    `, 'x\ny')
  })
  it('interpolates values in the tagged form', () => {
    const count = 3
    assert.equal(dedent`
      count: ${count}
    `, 'count: 3')
  })
  it('counts a tab as one character', () => {
    assert.equal(dedent('\t\tfoo\n\t\tbar'), 'foo\nbar')
    assert.equal(dedent('\tfoo\n    bar'), 'foo\n   bar')
  })
  it('ignores blank lines when measuring indentation', () => {
    assert.equal(dedent('  a\n\n  b'), 'a\n\nb')
  })
  it('turns CRLF into LF', () => assert.equal(dedent('  a\r\n  b'), 'a\nb'))
  it('returns the empty string for empty or blank input', () => {
    assert.equal(dedent(''), '')
    assert.equal(dedent('   '), '')
  })
})

describe('string: sanitizeFilename', () => {
  it('replaces every forbidden character', () => {
    assert.equal(sanitizeFilename('a/b\\c:d*e?f"g<h>i|j'), 'a_b_c_d_e_f_g_h_i_j')
  })
  it('replaces control characters, including DEL', () => {
    assert.equal(sanitizeFilename('a\u0000b\u001fc\u007fd'), 'a_b_c_d')
  })
  it('trims leading and trailing dots and spaces', () => {
    assert.equal(sanitizeFilename('  .hidden. '), 'hidden')
  })
  it('turns . and .. and an empty name into the replacement', () => {
    assert.equal(sanitizeFilename('.'), '_')
    assert.equal(sanitizeFilename('..'), '_')
    assert.equal(sanitizeFilename('...'), '_')
    assert.equal(sanitizeFilename(''), '_')
  })
  it('keeps a valid Unicode name unchanged', () => {
    assert.equal(sanitizeFilename('résumé 2024.pdf'), 'résumé 2024.pdf')
  })
  it('prefixes every Windows reserved name, in any case, with or without extension', () => {
    const reserved = ['CON', 'PRN', 'AUX', 'NUL']
    for (let n = 1; n <= 9; n++) reserved.push(`COM${n}`, `LPT${n}`)
    for (const name of reserved) {
      assert.equal(sanitizeFilename(name), `_${name}`)
      assert.equal(sanitizeFilename(name.toLowerCase()), `_${name.toLowerCase()}`)
      assert.equal(sanitizeFilename(`${name}.txt`), `_${name}.txt`)
      assert.equal(sanitizeFilename(`${name}.tar.gz`), `_${name}.tar.gz`)
    }
    assert.equal(sanitizeFilename('CON.'), '_CON')
  })
  it('prefixes the superscript COM and LPT device names Windows also reserves', () => {
    for (const name of ['COM¹', 'COM²', 'COM³', 'LPT¹', 'LPT²', 'lpt³']) {
      assert.equal(sanitizeFilename(name), `_${name}`)
      assert.equal(sanitizeFilename(`${name}.txt`), `_${name}.txt`)
    }
  })
  it('never returns an empty, dot-only or space-only name, whatever the replacement', () => {
    assert.throws(() => sanitizeFilename('..', { replacement: '..' }), TypeError)
    assert.throws(() => sanitizeFilename('?', { replacement: '.' }), TypeError)
    assert.throws(() => sanitizeFilename('..', { replacement: '' }), TypeError)
    assert.throws(() => sanitizeFilename('?', { replacement: ' ' }), TypeError)
    assert.equal(sanitizeFilename('a?b', { replacement: '.' }), 'a.b')
  })
  it('does not prefix names that only start with a reserved word', () => {
    assert.equal(sanitizeFilename('CONSOLE'), 'CONSOLE')
    assert.equal(sanitizeFilename('COM10'), 'COM10')
    assert.equal(sanitizeFilename('LPT0'), 'LPT0')
  })
  it('uses a custom replacement for a reserved name', () => {
    assert.equal(sanitizeFilename('nul', { replacement: '-' }), '-nul')
  })
  it('throws when an empty replacement cannot make a reserved name safe', () => {
    assert.throws(() => sanitizeFilename('CON', { replacement: '' }), TypeError)
  })
  it('allows an empty replacement for ordinary unsafe characters', () => {
    assert.equal(sanitizeFilename('a/b', { replacement: '' }), 'ab')
  })
  it('throws TypeError when the replacement holds a forbidden character', () => {
    assert.throws(() => sanitizeFilename('a', { replacement: '/' }), TypeError)
    assert.throws(() => sanitizeFilename('a', { replacement: '\u0001' }), TypeError)
  })
  it('throws RangeError for a bad maxBytes', () => {
    assert.throws(() => sanitizeFilename('a', { maxBytes: 0 }), RangeError)
    assert.throws(() => sanitizeFilename('a', { maxBytes: 1.5 }), RangeError)
  })
  it('cuts a long name to maxBytes UTF-8 bytes', () => {
    const result = sanitizeFilename('é'.repeat(200))
    assert.equal(result, 'é'.repeat(127))
    assert.ok(bytes(result) <= 255)
  })
  it('keeps the extension when it cuts a long name', () => {
    const result = sanitizeFilename(`${'a'.repeat(300)}.pdf`)
    assert.equal(result, `${'a'.repeat(251)}.pdf`)
    assert.equal(bytes(result), 255)
  })
  it('keeps the extension with multibyte characters and never splits a code point', () => {
    assert.equal(sanitizeFilename(`${'日'.repeat(100)}.txt`, { maxBytes: 20 }), '日日日日日.txt')
  })
  it('never splits a ZWJ emoji sequence', () => {
    assert.equal(sanitizeFilename(FAMILY.repeat(3), { maxBytes: 30 }), FAMILY)
  })
  it('is idempotent', () => {
    for (const input of ['a/b:c', 'CON.txt', '..', 'x'.repeat(300), '  . ']) {
      const once = sanitizeFilename(input)
      assert.equal(sanitizeFilename(once), once)
    }
  })
})

describe('string: formatRelativeTime', () => {
  const now = 1_000_000_000_000
  const ago = (ms: number): Date => new Date(now - ms)
  const second = 1000
  const minute = 60 * second
  const hour = 60 * minute
  const day = 24 * hour

  it('picks the largest unit that fits', () => {
    assert.equal(formatRelativeTime(ago(59 * second), { now, numeric: 'always' }), '59 seconds ago')
    assert.equal(formatRelativeTime(ago(minute), { now, numeric: 'always' }), '1 minute ago')
    assert.equal(formatRelativeTime(ago(3 * day), { now, numeric: 'always' }), '3 days ago')
    assert.equal(formatRelativeTime(ago(14 * day), { now, numeric: 'always' }), '2 weeks ago')
    assert.equal(formatRelativeTime(ago(60 * day), { now, numeric: 'always' }), '2 months ago')
    assert.equal(formatRelativeTime(ago(400 * day), { now, numeric: 'always' }), '1 year ago')
  })
  it('describes a future moment with in', () => {
    assert.equal(formatRelativeTime(new Date(now + 2 * hour), { now, numeric: 'always' }), 'in 2 hours')
  })
  it('uses auto wording by default', () => {
    assert.equal(formatRelativeTime(ago(day), { now }), 'yesterday')
    assert.equal(formatRelativeTime(new Date(now), { now }), 'now')
  })
  it('accepts epoch milliseconds', () => {
    assert.equal(formatRelativeTime(now - 2 * day, { now, numeric: 'always' }), '2 days ago')
  })
  it('localises the wording', () => {
    assert.equal(formatRelativeTime(ago(2 * day), { now, locale: 'de', numeric: 'always' }), 'vor 2 Tagen')
  })
  it('throws RangeError for an invalid date or locale', () => {
    assert.throws(() => formatRelativeTime(Number.NaN, { now }), RangeError)
    assert.throws(() => formatRelativeTime(new Date('not a date'), { now }), RangeError)
    assert.throws(() => formatRelativeTime(now, { now, locale: 'not a locale!' }), RangeError)
  })
})
