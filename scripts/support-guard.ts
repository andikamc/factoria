/**
 * support guard: every helper in `packages/support/src/index.ts` lives once, in `@factoria-js/support`, and packages import
 * it from there. This script lists the packages (core included) that still define a top-level function or const arrow
 * with one of those names, and fails when there are any that the allow-list does not explain.
 *
 * Only top-level declarations count (the definition starts at column 0), so a helper nested inside another
 * function is not a copy. The allow-list keeps intentional same-name functions, each with its reason.
 *
 *   node scripts/support-guard.ts
 */
import { readdirSync, readFileSync, statSync } from '@factoria-js/support/fs'
import { join, relative, resolve } from 'node:path'

export interface Finding {
  /** `<package>/<path under src>`, the key the allow-list uses. */
  readonly file: string
  readonly line: number
  readonly name: string
}

/** Same-name functions that stay, keyed by `<package>/<file>`, each with the reason it stays. */
export const ALLOWED_SAME_NAME: Readonly<Record<string, { readonly names: readonly string[]; readonly reason: string }>> = {
  'template/src/runtime.ts': {
    names: ['escapeHtml'],
    reason: 'SafeString wrapper: the template runtime keeps its exported name and may delegate to the support helper',
  },
  'geoip/src/decoder.ts': {
    names: ['isRecord'],
    reason: 'a different type guard over MMDB values, not the object-shape check of the support helper',
  },
  'core/src/config.ts': {
    names: ['isPlainObject'],
    reason: 'narrows to the config Tree type for the merge, which the support helper (Record<string, unknown>) does not',
  },
  'dto/src/data.ts': {
    names: ['snakeCase'],
    reason: 'a different output for acronyms: it puts an underscore before every capital (HTTPServer → _h_t_t_p_server), so existing DTO keys do not change',
  },
  'admin/src/html.ts': {
    names: ['escapeLike'],
    reason: 'a different contract: it takes the dialect backslash flag and strips % and _ where backslash is not the escape character',
  },
  'qrcode/src/svg.ts': {
    names: ['escapeXml'],
    reason: 'an exported part of the qrcode API in a package with no dependencies; @factoria-js/support is not one of its peers',
  },
  'sitemap/src/xml.ts': {
    names: ['escapeXml'],
    reason: 'an exported part of the sitemap API; @factoria-js/support is not one of its peers',
  },
}

/** The helper names exported by `packages/support/src/index.ts`. */
export function supportNames(root: string): string[] {
  const source = readFileSync(resolve(root, 'packages/support/src/index.ts'), 'utf8')
  return [...source.matchAll(/^export (?:function|const) (\w+)/gm)].map((match) => match[1]!).toSorted()
}

/** Every `.ts` file under a directory, recursively, in sorted order. */
function sourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir).toSorted()) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) files.push(...sourceFiles(path))
    else if (entry.endsWith('.ts')) files.push(path)
  }
  return files
}

/** Top-level declarations in one file that use one of the given names: `function NAME` or `const NAME = (…) =>`. */
function declarationsIn(text: string, names: ReadonlySet<string>): { line: number; name: string }[] {
  const found: { line: number; name: string }[] = []
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    const match = /^(?:export\s+)?(?:async\s+)?function\s+(\w+)/.exec(line) ?? /^(?:export\s+)?const\s+(\w+)\s*(?::[^=]*)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)|\w+\s*=>)/.exec(line)
    if (match && names.has(match[1]!)) found.push({ line: index + 1, name: match[1]! })
  }
  return found
}

/** Definitions of support helpers in every package other than support itself. */
export function findDuplicates(root: string): Finding[] {
  const names = new Set(supportNames(root))
  const findings: Finding[] = []
  for (const pkg of readdirSync(resolve(root, 'packages')).toSorted()) {
    if (pkg === 'support') continue
    const src = resolve(root, 'packages', pkg, 'src')
    try {
      statSync(src)
    } catch {
      continue
    }
    for (const path of sourceFiles(src)) {
      const file = relative(src, path).split('\\').join('/')
      const key = `${pkg}/src/${file}`
      for (const declaration of declarationsIn(readFileSync(path, 'utf8'), names)) {
        const allowed = ALLOWED_SAME_NAME[key]?.names.includes(declaration.name) === true
        if (!allowed) findings.push({ file: key, line: declaration.line, name: declaration.name })
      }
    }
  }
  return findings
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '..')
  const findings = findDuplicates(root)
  if (findings.length > 0) {
    console.error(`Support guard: ${findings.length} package definitions duplicate @factoria-js/support (import the helper from there):\n${findings.map((f) => `  - ${f.file}:${f.line} ${f.name}`).join('\n')}`)
    process.exitCode = 1
  } else {
    console.log(`Support guard passed: no package defines a support helper of its own.`)
  }
}
