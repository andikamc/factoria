import { FactoriaError } from '@factoria-js/core'
import { CODE128_PATTERNS } from './code128-patterns.ts'

const START_B = 104
const START_C = 105
const CODE_B = 100
const CODE_C = 99
const STOP = 106
const MIN_CODE_C_DIGITS = 4

function digitRunAt(text: string, index: number): number {
  let end = index
  while (end < text.length && text[end]! >= '0' && text[end]! <= '9') end++
  return end - index
}

/**
 * Symbol values for `text`: the start code, then data in set B, switching to set C for an even run of four or more
 * digits, with no checksum and no stop. Throws `FCT_E164` for characters outside printable ASCII (32 to 126).
 */
export function code128Data(text: string): number[] {
  for (const ch of text) {
    const code = ch.codePointAt(0)!
    if (code < 32 || code > 126) throw new FactoriaError('FCT_E164', `Character ${JSON.stringify(ch)} cannot be encoded in Code 128.`)
  }
  const values: number[] = []
  let inC = false
  let i = 0
  const startsInC = digitRunAt(text, 0) >= MIN_CODE_C_DIGITS
  values.push(startsInC ? START_C : START_B)
  inC = startsInC
  while (i < text.length) {
    const run = digitRunAt(text, i)
    if (inC) {
      if (run >= 2) {
        values.push(Number(text.slice(i, i + 2)))
        i += 2
        continue
      }
      values.push(CODE_B)
      inC = false
    } else if (run >= MIN_CODE_C_DIGITS) {
      values.push(CODE_C)
      inC = true
      continue
    }
    values.push(text.charCodeAt(i) - 32)
    i++
  }
  return values
}

/** Symbol values with the checksum and stop appended, ready to draw. The checksum is the start value plus each data value weighted by its position, modulo 103. */
export function code128Symbols(text: string): number[] {
  const data = code128Data(text)
  let sum = data[0]!
  for (let i = 1; i < data.length; i++) sum += data[i]! * i
  return [...data, sum % 103, STOP]
}

/** Bar and space widths for the given symbol values, alternating bar, space, starting with a bar. */
export function code128Widths(symbols: readonly number[]): number[] {
  return symbols.flatMap((s) => CODE128_PATTERNS[s]!)
}
