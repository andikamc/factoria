import { ERROR_CODES, FactoriaError, explain } from '@factoria-js/core'
import { defineCommand } from '../command.ts'

function levenshtein(a: string, b: string): number {
  const an = a.length
  const bn = b.length
  if (an === 0) return bn
  if (bn === 0) return an
  const matrix: number[][] = []
  for (let i = 0; i <= bn; i++) matrix[i] = [i]
  for (let j = 0; j <= an; j++) matrix[0]![j] = j
  for (let i = 1; i <= bn; i++) {
    for (let j = 1; j <= an; j++) {
      if (b.charAt(i - 1) === a.charAt(j - 1)) {
        matrix[i]![j] = matrix[i - 1]![j - 1]!
      } else {
        matrix[i]![j] = Math.min(
          matrix[i - 1]![j - 1]! + 1,
          Math.min(matrix[i]![j - 1]! + 1, matrix[i - 1]![j]! + 1),
        )
      }
    }
  }
  return matrix[bn]![an]!
}

function findNearestCodes(target: string, available: readonly string[]): string[] {
  const upper = target.toUpperCase()
  return [...available]
    .map((code) => ({ code, dist: levenshtein(upper, code) }))
    .toSorted((a, b) => a.dist - b.dist)
    .slice(0, 3)
    .map((item) => item.code)
}

export const explainCommand = defineCommand('explain', {
  description: 'Explain a framework error code and how to fix it',
  args: [
    {
      name: 'code',
      description: 'The FCT error code to explain (e.g. FCT_E001)',
      required: true,
    },
  ],
  run({ output, flags, args }) {
    const code = String(args.code ?? '')
    const info = explain(code)

    if (!info) {
      const available = Object.keys(ERROR_CODES)
      const nearest = findNearestCodes(code, available)
      throw new FactoriaError(
        'FCT_E061',
        `Unknown error code "${code}". Did you mean: ${nearest.join(', ')}?`,
      )
    }

    if (flags.json) {
      output.result({ code, ...info })
      return 0
    }

    output.line(`${code}: ${info.title} (HTTP ${info.status})`)
    output.line()
    output.line(info.description)
    output.line()
    output.line(`Fix: ${info.fix}`)
    return 0
  },
})
