/**
 * check: every tracked file has a code owner, `.github/CODEOWNERS` owns itself, and the contract and
 * plugin-API paths are owned. Matching follows GitHub's rules
 * (https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners):
 * gitignore-style patterns, the LAST matching line wins, and a line with a pattern but no owner clears the owners.
 * GitHub silently skips a line it cannot parse (`!` negation, `[ ]` ranges, `\#`), so those are errors here.
 *
 *   node scripts/codeowners-check.ts
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from '@factoria-js/support/fs'
import { resolve } from 'node:path'

export interface Rule {
  readonly pattern: string
  readonly owners: readonly string[]
  readonly regexp: RegExp | undefined
  readonly error: string | undefined
}

const OWNER = /^(@[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\/[A-Za-z0-9._-]+)?|[^\s@]+@[^\s@]+\.[^\s@]+)$/

/** Turns one gitignore-style CODEOWNERS pattern into a regular expression over a repository-relative path. */
export function compilePattern(pattern: string): RegExp {
  if (pattern.startsWith('!')) throw new Error('negation (!) is not supported by GitHub')
  if (/[[\]]/.test(pattern)) throw new Error('character ranges ([ ]) are not supported by GitHub')
  if (pattern.startsWith('\\#')) throw new Error('an escaped # is not supported by GitHub')
  const anchored = pattern.startsWith('/') || pattern.slice(0, -1).includes('/')
  const directory = pattern.endsWith('/')
  const body = pattern.replace(/^\//, '').replace(/\/$/, '')
  let source = ''
  for (let index = 0; index < body.length; index++) {
    const char = body[index]!
    if (char === '*') {
      if (body[index + 1] === '*') {
        // `**/` matches zero or more directories; a trailing `**` matches everything below.
        if (body[index + 2] === '/') {
          source += '(?:.*/)?'
          index += 2
        } else {
          source += '.*'
          index += 1
        }
      } else {
        source += '[^/]*'
      }
    } else if (char === '?') {
      source += '[^/]'
    } else {
      source += char.replace(/[.+^${}()|\\]/g, '\\$&')
    }
  }
  const prefix = anchored ? '^' : '^(?:.*/)?'
  // A directory pattern owns everything below it. A plain name (`apps`, `**/logs`) may be a directory too, so it
  // also owns what is below; a name with a wildcard in its last segment (`docs/*`, `*.js`) matches that level only.
  const lastSegment = body.slice(body.lastIndexOf('/') + 1)
  const suffix = directory ? '/.*' : /[*?]/.test(lastSegment) ? '' : '(?:/.*)?'
  return new RegExp(`${prefix}${source}${suffix}$`)
}

export function parseCodeowners(text: string): Rule[] {
  const rules: Rule[] = []
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+#.*$/, '').trim()
    if (line === '' || line.startsWith('#')) continue
    const [pattern, ...owners] = line.split(/\s+/)
    let regexp: RegExp | undefined
    let error: string | undefined
    try {
      regexp = compilePattern(pattern!)
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause)
    }
    rules.push({ pattern: pattern!, owners, regexp, error })
  }
  return rules
}

export function matches(rule: Rule, path: string): boolean {
  return rule.regexp !== undefined && rule.regexp.test(path)
}

/** Owners of `path`: the last matching rule wins; a matching rule with no owner leaves the path unowned. */
export function ownersOf(rules: readonly Rule[], path: string): readonly string[] {
  let owners: readonly string[] = []
  for (const rule of rules) if (matches(rule, path)) owners = rule.owners
  return owners
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '..')
  const rules = parseCodeowners(readFileSync(resolve(root, '.github', 'CODEOWNERS'), 'utf8'))
  const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean)
  const problems: string[] = []
  for (const rule of rules) {
    if (rule.error !== undefined) problems.push(`${rule.pattern}: GitHub skips this line (${rule.error})`)
    for (const owner of rule.owners) if (!OWNER.test(owner)) problems.push(`${rule.pattern}: "${owner}" is not @user, @org/team or an e-mail address`)
  }
  for (const file of files) if (ownersOf(rules, file).length === 0) problems.push(`${file}: no code owner`)
  for (const required of ['.github/CODEOWNERS', 'packages/core/src/index.ts', 'packages/http/src/contracts.ts', 'packages/database/src/contracts.ts']) {
    if (ownersOf(rules, required).length === 0) problems.push(`${required}: must have a code owner`)
  }
  if (problems.length > 0) {
    console.error(`CODEOWNERS check failed:\n${problems.map((line) => `  - ${line}`).join('\n')}`)
    process.exitCode = 1
  } else {
    console.log(`CODEOWNERS check passed: ${files.length} tracked files, all owned; CODEOWNERS owns itself.`)
  }
}
