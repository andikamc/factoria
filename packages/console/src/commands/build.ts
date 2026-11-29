import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { FactoriaError } from '@factoria-js/core'
import { defineCommand } from '../command.ts'
import { dockerfile, dockerfileProblems, dockerignore } from '../docker.ts'

/** Whether the app depends on @factoria-js/health, so its image can check /health/live. */
function usesHealth(root: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
    return manifest.dependencies?.['@factoria-js/health'] !== undefined
  } catch {
    return false
  }
}
/**
 * Whether the app installs any `@factoria-js/*` package. Every one of them lives on GitHub Packages, which asks for
 * a token even for a public package, so only such an app needs the build secret (ADR 0026).
 */
function usesFrameworkPackages(root: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
    return [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})].some((name) => name.startsWith('@factoria-js/'))
  } catch {
    return false
  }
}
import { findConfigFile } from '../project.ts'
import { buildSea } from '../sea.ts'

/** Folders never compiled: dependencies, tests, runtime data. Dot-folders are skipped as well. */
const SKIP_DIRS = new Set(['node_modules', 'tests', 'test', 'coverage', 'storage'])

/** Relative `.ts` specifiers in `from '…'`, side-effect `import '…'` and `import('…')`. */
const RELATIVE_TS_SPECIFIER = /(\b(?:from|import)\s*\(?\s*)(['"])(\.{1,2}\/[^'"\n]*)\.ts\2/g

/** Rewrites relative `.ts` import specifiers to `.js`, the way the compiled output is laid out. */
export function rewriteSpecifiers(code: string): string {
  return code.replace(RELATIVE_TS_SPECIFIER, '$1$2$3.js$2')
}

/** Compiles one source file: erasable TypeScript is stripped, relative imports point to `.js`. */
export function compileSource(source: string): string {
  return rewriteSpecifiers(stripTypeScriptTypes(source))
}

function collectSources(root: string, out: string): string[] {
  const found: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name) || path === out) continue
        walk(path)
      } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') && !entry.name.endsWith('.test.ts')) {
        found.push(path)
      }
    }
  }
  walk(root)
  return found.toSorted()
}

export const buildCommand = defineCommand('build', {
  description: 'Compile the app to plain JavaScript in dist/ (never bakes in config or .env); --docker also writes a Dockerfile',
  flags: {
    out: { type: 'string', description: 'Output directory, inside the project', default: 'dist' },
    docker: { type: 'boolean', description: 'Also write a multi-stage Dockerfile and .dockerignore', default: false },
    check: { type: 'boolean', description: 'With --docker: fail when the Dockerfile copies a missing folder or leaves out one the project has', default: false },
    'node-image': { type: 'string', description: 'With --docker: the base image for both stages', default: 'node:26-alpine' },
    sea: { type: 'boolean', description: 'Also build a single executable (Node SEA) that runs without Node installed', default: false },
    entry: { type: 'string', description: 'With --sea: the server entry (default: factoria.config.ts "entry", then bin/server.ts)' },
  },
  run({ flags, cwd, output }) {
    const configFile = findConfigFile(cwd)
    if (configFile === undefined) {
      throw new FactoriaError('FCT_E062', 'factoria.config.ts was not found in the current directory or its parents.')
    }
    const root = dirname(configFile)
    const outName = String(flags.out)
    const out = resolve(root, outName)
    const rel = relative(root, out)
    if (rel === '' || rel.startsWith('..') || resolve(root, rel) !== out || rel.split(sep)[0] === 'node_modules') {
      throw new FactoriaError('FCT_E098', `Build failed: --out "${outName}" must be a folder inside the project (${root}).`)
    }
    if (!existsSync(resolve(root, 'package.json'))) {
      throw new FactoriaError('FCT_E098', `Build failed: package.json was not found in ${root}.`)
    }

    const failures: string[] = []
    const compiled = new Map<string, string>()
    for (const file of collectSources(root, out)) {
      try {
        compiled.set(join(out, relative(root, file)).replace(/\.ts$/, '.js'), compileSource(readFileSync(file, 'utf8')))
      } catch (error) {
        failures.push(`${relative(root, file)}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (failures.length > 0) {
      throw new FactoriaError('FCT_E098', `Build failed for ${failures.length} file(s):\n${failures.join('\n')}`, { meta: { files: failures } })
    }

    // Only a successful compile replaces the previous build.
    rmSync(out, { recursive: true, force: true })
    for (const [path, code] of compiled) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, code, 'utf8')
    }
    // `type: module` in package.json is what makes Node read dist/*.js as ESM.
    copyFileSync(resolve(root, 'package.json'), join(out, 'package.json'))

    if (flags.check && !flags.docker) {
      throw new FactoriaError('FCT_E098', 'Build failed: --check needs --docker.')
    }
    const written: string[] = []
    if (flags.docker) {
      // Only the folders the app has: a missing one would fail the COPY line.
      const copy = ['resources', 'public', 'lang'].filter((dir) => existsSync(resolve(root, dir)))
      const options = {
        healthcheck: usesHealth(root),
        needsRegistryToken: usesFrameworkPackages(root),
        copy,
        writable: ['storage'],
        patches: existsSync(resolve(root, 'patches')),
        nodeImage: String(flags['node-image']),
      }
      for (const [name, content] of [['Dockerfile', dockerfile(rel.split(sep).join('/'), options)], ['.dockerignore', dockerignore()]] as const) {
        const path = resolve(root, name)
        if (existsSync(path)) {
          output.warn(`${name} already exists; left unchanged. Delete it to regenerate it.`)
        } else {
          writeFileSync(path, content, { encoding: 'utf8', flag: 'wx' })
          written.push(path)
        }
      }
    }

    if (flags.check) {
      const problems = dockerfileProblems(readFileSync(resolve(root, 'Dockerfile'), 'utf8'), (path) => existsSync(resolve(root, path)))
      if (problems.length > 0) {
        throw new FactoriaError('FCT_E098', `Build check failed for ${problems.length} problem(s):\n${problems.join('\n')}`, { meta: { problems } })
      }
      output.success('Docker build check passed: every copied path exists and the runtime stage copies every folder the project has.')
    }

    let sea: ReturnType<typeof buildSea> | undefined
    if (flags.sea) {
      const configured = typeof flags.entry === 'string' && flags.entry !== '' ? flags.entry : 'bin/server.ts'
      const name = String((JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { name?: string }).name ?? 'app').replace(/^@[^/]+\//, '').replace(/[^A-Za-z0-9._-]/g, '-')
      sea = buildSea({ root, dist: out, entry: configured.replace(/\.ts$/, '.js'), name })
      output.success(`Single executable: ${relative(root, sea.executable)} (${Math.round(sea.bytes / 1024 / 1024)} MB, ${sea.assets} files)`)
    }

    output.result({ out, files: compiled.size, docker: written, ...(sea === undefined ? {} : { sea: sea.executable }) })
    output.success(`Built ${compiled.size} file(s) into ${rel}`)
    return 0
  },
})
