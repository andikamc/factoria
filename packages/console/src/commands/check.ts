import { existsSync, readdirSync, readFileSync } from '@factoria-js/support/fs'
import { dirname, relative, resolve } from 'node:path'
import type { CheckResult, Lazy, SystemCheck } from '@factoria-js/core'
import { defineCommand } from '../command.ts'

async function resolveCheckLazy(
  lazy: Lazy<SystemCheck | readonly SystemCheck[]>,
): Promise<readonly SystemCheck[]> {
  let val = typeof lazy === 'function' ? await (lazy as () => Promise<unknown>)() : lazy
  if (val && typeof val === 'object' && 'default' in val) {
    val = (val as { default: unknown }).default
  }
  if (Array.isArray(val)) {
    return val as readonly SystemCheck[]
  }
  if (val && typeof val === 'object' && 'id' in val) {
    return [val as SystemCheck]
  }
  return []
}

function findPluginPackageJson(rootDir: string, pluginName: string): Record<string, unknown> | undefined {
  let dir = resolve(rootDir)
  while (true) {
    const candidate = resolve(dir, 'node_modules', pluginName, 'package.json')
    if (existsSync(candidate)) {
      try {
        return JSON.parse(readFileSync(candidate, 'utf8')) as Record<string, unknown>
      } catch {
        return undefined
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

function checkExportsForTypes(exportsObj: unknown): boolean {
  if (!exportsObj || typeof exportsObj !== 'object') return false
  if ('types' in exportsObj && Boolean(exportsObj.types)) return true
  for (const value of Object.values(exportsObj as Record<string, unknown>)) {
    if (value && typeof value === 'object') {
      if (checkExportsForTypes(value)) return true
    }
  }
  return false
}

function hasTypeDeclarations(pkg: Record<string, unknown>): boolean {
  if (pkg.types || pkg.typings) return true
  if (typeof pkg.exports === 'object' && pkg.exports !== null) {
    return checkExportsForTypes(pkg.exports)
  }
  return false
}

function findPluginDir(rootDir: string, pluginName: string): string | undefined {
  let dir = resolve(rootDir)
  while (true) {
    const candidate = resolve(dir, 'node_modules', pluginName)
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const slug = pluginName.includes('/') ? pluginName.split('/').pop()! : pluginName
  const localCandidates = [
    resolve(rootDir, 'plugins', pluginName),
    resolve(rootDir, 'plugins', slug),
    resolve(rootDir, pluginName),
  ]
  for (const cand of localCandidates) {
    if (existsSync(cand)) return cand
  }
  return undefined
}

function scanDirForInternalImports(
  dir: string,
  baseDir: string = dir,
): { file: string; specifier: string }[] {
  const violations: { file: string; specifier: string }[] = []
  try {
    const entries = readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = resolve(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== 'dist' && !entry.name.startsWith('.')) {
          violations.push(...scanDirForInternalImports(full, baseDir))
        }
      } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.js'))) {
        const content = readFileSync(full, 'utf8')
        const match = /(?:from|import)\s+['"]([^'"]*(?:\/internal|@internal)[^'"]*)['"]/.exec(content)
        if (match) {
          violations.push({
            file: relative(baseDir, full),
            specifier: match[1]!,
          })
        }
      }
    }
  } catch {
    // Ignore unreadable dirs
  }
  return violations
}

export const checkCommand = defineCommand('check', {
  description: 'Run system health and operational checks',
  flags: {
    deploy: {
      type: 'boolean',
      description: 'Run deployment checks',
    },
    skip: {
      type: 'string',
      multiple: true,
      description: 'Skip check by ID',
    },
  },
  async run({ app, output, flags }) {
    const instance = await app()

    const silenced = new Set<string>()
    if (flags.skip) {
      for (const id of flags.skip) silenced.add(id)
    }
    const envSilenced = process.env.FCT_SILENCED_CHECKS
    if (envSilenced) {
      for (const id of envSilenced.split(',')) {
        const trimmed = id.trim()
        if (trimmed) silenced.add(trimmed)
      }
    }

    const checksFromExtensions: SystemCheck[] = []
    for (const entry of instance.extensions.get('check')) {
      const resolved = await resolveCheckLazy(entry.args[0])
      checksFromExtensions.push(...resolved)
    }

    const pluginTypesCheck: SystemCheck = {
      id: 'console.plugin_types',
      title: 'Plugins ship type declarations',
      run({ app: a }) {
        for (const plugin of a.plugins) {
          const pkg = findPluginPackageJson(a.rootDir, plugin.name)
          if (!pkg) continue
          if (!hasTypeDeclarations(pkg)) {
            return {
              status: 'warn',
              message: `Plugin "${plugin.name}" has no type declarations in its package.json.`,
              hint: 'Add "types" or "exports[...].types" to package.json.',
            }
          }
        }
        return { status: 'pass' }
      },
    }

    const internalImportsCheck: SystemCheck = {
      id: 'console.internal_imports',
      title: 'Plugins do not import internal APIs',
      run({ app: a }) {
        for (const plugin of a.plugins) {
          const pluginDir = findPluginDir(a.rootDir, plugin.name)
          if (!pluginDir) continue
          const violations = scanDirForInternalImports(pluginDir)
          if (violations.length > 0) {
            const v = violations[0]!
            return {
              status: 'warn',
              message: `Plugin "${plugin.name}" imports internal APIs in ${v.file}: ${v.specifier}`,
              hint: 'Use public API exports from @factoria-js/core.',
            }
          }
        }
        return { status: 'pass' }
      },
    }

    const allChecks: readonly SystemCheck[] = [
      ...checksFromExtensions,
      pluginTypesCheck,
      internalImportsCheck,
    ]

    const isDeploy = Boolean(flags.deploy)
    const activeChecks = allChecks.filter((c) => {
      if (silenced.has(c.id)) return false
      if (c.deployOnly && !isDeploy) return false
      return true
    })

    const results: {
      id: string
      title: string
      status: 'pass' | 'warn' | 'fail'
      message?: string
      hint?: string
    }[] = []

    let anyFail = false

    for (const check of activeChecks) {
      let res: CheckResult
      try {
        res = await check.run({ app: instance, deploy: isDeploy })
      } catch (error) {
        res = {
          status: 'fail',
          message: error instanceof Error ? error.message : String(error),
        }
      }

      const item: (typeof results)[number] = {
        id: check.id,
        title: check.title,
        status: res.status,
      }
      if (res.message) item.message = res.message
      if ('hint' in res && res.hint) item.hint = res.hint
      results.push(item)

      if (res.status === 'fail') {
        anyFail = true
      }
    }

    if (flags.json) {
      output.result({ checks: results })
      return anyFail ? 1 : 0
    }

    for (const r of results) {
      if (r.status === 'pass') {
        output.success(`${r.id} - ${r.title}`)
      } else if (r.status === 'warn') {
        output.warn(`[WARN] ${r.id}: ${r.message ?? r.title}${r.hint ? ` (${r.hint})` : ''}`)
      } else {
        output.error(`[FAIL] ${r.id}: ${r.message ?? r.title}${r.hint ? ` (${r.hint})` : ''}`)
      }
    }

    return anyFail ? 1 : 0
  },
})
