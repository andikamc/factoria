import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { compileMessage, MessageSyntaxError } from '../src/message.ts'

const format = (source: string, locale: string, values: Record<string, unknown> = {}): string => compileMessage(source, { locale })(values)

describe('message compiler', () => {
  it('substitutes placeholders, formatted per locale', () => {
    assert.equal(format('Hello {$name}!', 'en', { name: 'Ani' }), 'Hello Ani!')
    assert.equal(format('{$count :number} items', 'id', { count: 1250001 }), '1.250.001 items')
    assert.equal(format('{$count :integer}', 'en', { count: 2.7 }), '3')
    // An unknown value becomes an empty string rather than "undefined".
    assert.equal(format('Hi {$name}', 'en'), 'Hi ')
  })

  it('selects the plural branch with Intl.PluralRules for the catalog locale', () => {
    const plural = '.input {$count :number}\n.match $count\none {{{$count} item}}\n* {{{$count} items}}'
    assert.deepEqual([0, 1, 2, 5].map((count) => format(plural, 'en', { count })), ['0 items', '1 item', '2 items', '5 items'])
    // Indonesian has only "other", so "1" takes the fallback branch.
    assert.deepEqual([0, 1, 5].map((count) => format(plural, 'id', { count })), ['0 items', '1 items', '5 items'])
    const russian = '.input {$count :number}\n.match $count\none {{{$count} штука}}\nfew {{{$count} штуки}}\nmany {{{$count} штук}}\n* {{{$count} штук}}'
    assert.deepEqual([1, 2, 5, 21].map((count) => format(russian, 'ru', { count })), ['1 штука', '2 штуки', '5 штук', '21 штука'])
  })

  it('formats the selector as a number inside its branches, as MessageFormat 2 does', () => {
    const plural = '.input {$count :number}\n.match $count\n* {{{$count} barang}}'
    assert.equal(format(plural, 'id', { count: 1250001 }), '1.250.001 barang')
  })

  it('wraps substituted values in bidi isolates only when asked', () => {
    assert.equal(format('{$name}', 'ar', { name: 'Ani' }), 'Ani')
    const isolated = compileMessage('{$name}', { locale: 'ar', bidiIsolation: 'default' })({ name: 'Ani' })
    assert.equal(isolated, '\u2066Ani\u2069')
  })

  it('rejects syntax it does not implement, so a broken catalog fails loudly', () => {
    for (const broken of ['.match $count\n* {{x}}', '.input {$a}\n.match $b\n* {{x}}', '.input {$a}\n.match $a\n1 {{x}}', '.input {$a}\n.match $a\none {{x}}', 'a {b} c', '{{unclosed']) {
      assert.throws(() => compileMessage(broken, { locale: 'en' }), MessageSyntaxError, broken)
    }
  })
})
