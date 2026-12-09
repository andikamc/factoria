import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FactoriaError, isFactoriaError } from '@factoria-js/core'
import { code128Svg, escapeXml, qrMatrix, qrSvg } from '../src/index.ts'
import { code128Symbols } from '../src/code128.ts'

// Reference matrices from Project Nayuki's QR Code generator (MIT License,
// https://www.nayuki.io/page/qr-code-generator-library), produced by encodeSegments with the mask forced and
// boostEcl disabled. Each row is one module row; '1' is dark.
const NAYUKI_VECTORS: readonly { readonly text: string; readonly ecc: 'L' | 'M' | 'Q' | 'H'; readonly mask: number; readonly version: number; readonly rows: readonly string[] }[] = [
  {
    text: 'HELLO WORLD',
    ecc: 'Q',
    mask: 0,
    version: 1,
    rows: [
      '111111101100001111111',
      '100000101001001000001',
      '101110101001101011101',
      '101110101000001011101',
      '101110101010001011101',
      '100000100010001000001',
      '111111101010101111111',
      '000000001000000000000',
      '011010110000101011111',
      '010000001111000010001',
      '001101110110001011000',
      '011011010011010101110',
      '100010101011101110101',
      '000000001101001000101',
      '111111101010000101100',
      '100000100101101101000',
      '101110101010001111111',
      '101110100101010100010',
      '101110101001011101001',
      '100000101011110001011',
      '111111100001011100001',
    ],
  },
  {
    text: 'https://factoria.dev/x?y=1',
    ecc: 'M',
    mask: 3,
    version: 2,
    rows: [
      '1111111011101000101111111',
      '1000001010010000001000001',
      '1011101000010101001011101',
      '1011101011100110001011101',
      '1011101000000011001011101',
      '1000001000100110001000001',
      '1111111010101010101111111',
      '0000000010101000000000000',
      '1011011101110010101001011',
      '1101000110011010100100010',
      '0001101011101100110000000',
      '1010100001110100110001100',
      '0000101110101100011010111',
      '0100110011010111111110001',
      '0100011110001010100010110',
      '1010110011001010010110001',
      '0010011101011100111111111',
      '0000000011010011100010101',
      '1111111011100000101010111',
      '1000001011011011100010011',
      '1011101000011000111111001',
      '1011101011011110111011111',
      '1011101010111101101010110',
      '1000001000000110010010100',
      '1111111010010110001111111',
    ],
  },
  {
    text: 'ab 12 ÄÖ',
    ecc: 'H',
    mask: 5,
    version: 2,
    rows: [
      '1111111011010110001111111',
      '1000001000000101101000001',
      '1011101010001111101011101',
      '1011101000011101001011101',
      '1011101010101001101011101',
      '1000001001111101101000001',
      '1111111010101010101111111',
      '0000000010011010100000000',
      '0000011001110101001010101',
      '0111100111111101111000100',
      '1001111101001100111111001',
      '0010100010110111000000000',
      '0110111000110110011110011',
      '1011010010001110001110000',
      '1011101101011111110000011',
      '1000010011100110100110111',
      '1001011011111001111110101',
      '0000000011111100100010000',
      '1111111000000011101011001',
      '1000001011010111100010000',
      '1011101000111010111111100',
      '1011101001111110010010101',
      '1011101001100110101011001',
      '1000001001100011001111101',
      '1111111000101001101111101',
    ],
  },
]

const toRows = (modules: readonly (readonly boolean[])[]): string[] => modules.map((row) => row.map((m) => (m ? '1' : '0')).join(''))

describe('qrMatrix against the Nayuki reference', () => {
  for (const v of NAYUKI_VECTORS) {
    it(`matches the reference for ${JSON.stringify(v.text)} at ${v.ecc} mask ${v.mask}`, () => {
      const matrix = qrMatrix(v.text, v.ecc, { mask: v.mask, boostEcc: false })
      assert.equal(matrix.version, v.version)
      assert.equal(matrix.mask, v.mask)
      assert.equal(matrix.size, v.rows.length)
      assert.deepEqual(toRows(matrix.modules), [...v.rows])
    })
  }

  it('chooses the same mask as the reference when the mask is automatic', () => {
    const matrix = qrMatrix('HELLO WORLD', 'Q', { boostEcc: false })
    assert.equal(matrix.mask, 0)
    assert.deepEqual(toRows(matrix.modules), [...NAYUKI_VECTORS[0]!.rows])
  })
})

describe('qrMatrix structure', () => {
  it('draws three finder patterns, timing patterns and the dark module', () => {
    const { modules, size } = qrMatrix('HELLO WORLD', 'Q', { mask: 0 })
    const finder = (x0: number, y0: number): void => {
      for (let y = 0; y < 7; y++) {
        for (let x = 0; x < 7; x++) {
          const edge = x === 0 || x === 6 || y === 0 || y === 6
          const centre = x >= 2 && x <= 4 && y >= 2 && y <= 4
          assert.equal(modules[y0 + y]![x0 + x], edge || centre, `finder at (${x0},${y0}) module (${x},${y})`)
        }
      }
    }
    finder(0, 0)
    finder(size - 7, 0)
    finder(0, size - 7)
    for (let i = 8; i < size - 8; i++) {
      assert.equal(modules[6]![i], i % 2 === 0, `horizontal timing at ${i}`)
      assert.equal(modules[i]![6], i % 2 === 0, `vertical timing at ${i}`)
    }
    assert.equal(modules[size - 8]![8], true, 'dark module')
  })

  it('sets the size to version * 4 + 17', () => {
    assert.equal(qrMatrix('A', 'L').size, 21)
    assert.equal(qrMatrix('x'.repeat(100), 'L').size, 37)
  })

  it('keeps the requested ECC level when boosting is disabled', () => {
    assert.equal(qrMatrix('HELLO WORLD', 'H', { boostEcc: false }).ecc, 'H')
  })

  it('throws FCT_E164 for data that does not fit version 40', () => {
    assert.throws(() => qrMatrix('x'.repeat(3000), 'H'), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E164')
  })
})

describe('code128Symbols', () => {
  it('computes the Wikipedia checksum for PJJ123C in set A (start 103, check 54)', () => {
    const data = [103, 48, 42, 42, 17, 18, 19, 35]
    let sum = data[0]!
    for (let i = 1; i < data.length; i++) sum += data[i]! * i
    assert.equal(sum % 103, 54)
  })

  it('starts with set B and ends with the stop symbol', () => {
    const symbols = code128Symbols('Hello')
    assert.equal(symbols[0], 104)
    assert.equal(symbols.at(-1), 106)
  })

  it('switches to set C for an even run of digits', () => {
    assert.deepEqual(code128Symbols('1234').slice(0, 3), [105, 12, 34])
  })

  it('rejects characters outside printable ASCII with FCT_E164', () => {
    assert.throws(() => code128Symbols('caf\u00e9'), (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E164')
  })
})

describe('qrSvg', () => {
  it('returns one SVG path, sized to the quiet zone', () => {
    const svg = qrSvg('HELLO WORLD', { ecc: 'Q', margin: 4 })
    assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="29" height="29" viewBox="0 0 29 29"'))
    assert.equal(svg.match(/<path /g)?.length, 1)
  })

  it('rejects a colour that could inject markup', () => {
    assert.throws(() => qrSvg('x', { color: '"><script>' }), RangeError)
    assert.throws(() => qrSvg('x', { background: 'red" onload="x' }), RangeError)
  })
})

describe('code128Svg', () => {
  it('escapes the text shown below the bars', () => {
    const svg = code128Svg('a<b&"c', { showText: true })
    assert.ok(svg.includes('a&lt;b&amp;&quot;c'))
    assert.ok(!svg.includes('<b'))
  })

  it('draws bars and no text by default', () => {
    const svg = code128Svg('ABC')
    assert.equal(svg.includes('<text'), false)
    assert.ok((svg.match(/<rect /g)?.length ?? 0) > 10)
  })
})

describe('escapeXml', () => {
  it('escapes the five XML special characters', () => {
    assert.equal(escapeXml(`&<>"'`), '&amp;&lt;&gt;&quot;&apos;')
  })
})
