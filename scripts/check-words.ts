/**
 * Forbidden-word gate: no tracked file, path or commit message may contain a word from the list below. The words are
 * stored as character codes, so this file does not contain them and does not flag itself.
 *
 *   node scripts/check-words.ts            # files and paths in the working tree
 *   node scripts/check-words.ts --history  # also every commit message and every blob in git history
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')

/** Each entry is one forbidden word, case-insensitive, matched anywhere (also inside longer words). */
const WORDS: readonly (readonly number[])[] = [
  [115, 97, 100, 97],
  [115, 97, 109, 118, 101, 121, 115],
  [103, 105, 116, 101, 97],
]
/** Matched as a whole word only, because the letters occur inside ordinary words. */
const WHOLE_WORDS: readonly (readonly number[])[] = [[115, 118, 115]]

export function forbiddenPattern(): RegExp {
  const words = WORDS.map((codes) => String.fromCharCode(...codes))
  const whole = WHOLE_WORDS.map((codes) => `\\b${String.fromCharCode(...codes)}\\b`)
  return new RegExp([...words, ...whole].join('|'), 'i')
}

function git(args: readonly string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 })
}

if (import.meta.main) {
  const pattern = forbiddenPattern()
  const problems: string[] = []
  const files = git(['ls-files', '-co', '--exclude-standard']).split('\n').filter(Boolean)
  for (const file of files) {
    if (pattern.test(file)) problems.push(`path: ${file}`)
    let text: string
    try {
      text = readFileSync(resolve(root, file), 'utf8')
    } catch {
      continue
    }
    if (text.includes('\0')) continue
    const lines = text.split('\n')
    for (let index = 0; index < lines.length; index++) if (pattern.test(lines[index]!)) problems.push(`${file}:${index + 1}`)
  }
  if (process.argv.includes('--history')) {
    for (const line of git(['log', '--all', '--format=%H %B%x00']).split('\0')) if (pattern.test(line)) problems.push(`commit message: ${line.trim().slice(0, 50)}`)
    const blobs = git(['rev-list', '--all', '--objects']).split('\n').filter(Boolean)
    for (const entry of blobs) {
      const [sha, ...name] = entry.split(' ')
      if (name.length > 0 && pattern.test(name.join(' '))) problems.push(`history path: ${name.join(' ')}`)
      if (git(['cat-file', '-t', sha!]).trim() !== 'blob') continue
      const content = git(['cat-file', '-p', sha!])
      if (!content.includes('\0') && pattern.test(content)) problems.push(`history blob: ${sha} ${name.join(' ')}`)
    }
  }
  if (problems.length > 0) {
    console.error(`[check:words] ${problems.length} forbidden occurrence(s):\n${problems.slice(0, 50).map((line) => `  - ${line}`).join('\n')}`)
    process.exitCode = 1
  } else {
    console.log(`[check:words] PASS: ${files.length} files${process.argv.includes('--history') ? ' and the whole git history' : ''}, 0 forbidden words`)
  }
}
