import { existsSync, readFileSync, writeFileSync } from '@factoria-js/support/fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { formatBytes, FactoriaError } from '@factoria-js/core'
import { compileProject, compileSource, rewriteRelativeSpecifiers, type CompilerMinifier } from '@factoria-js/compiler'
import { defineCommand } from '../command.ts'
import { dockerfile, dockerfileProblems, dockerignore } from '../docker.ts'
import { minifyFile, requireEsbuild, type Esbuild } from '../minify.ts'
import { findConfigFile } from '../project.ts'
import { buildSea } from '../sea.ts'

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

/** Rewrites relative `.ts` import specifiers to `.js`, the way the compiled output is laid out. */
export function rewriteSpecifiers(code: string): string {
  return rewriteRelativeSpecifiers(code)
}

export { compileSource }

export const buildCommand = defineCommand('build', {
  description: 'Compile the app to plain JavaScript in dist/ (never bakes in config or .env); --docker also writes a Dockerfile',
  flags: {
    out: { type: 'string', description: 'Output directory, inside the project', default: 'dist' },
    docker: { type: 'boolean', description: 'Also write a multi-stage Dockerfile and .dockerignore', default: false },
    check: { type: 'boolean', description: 'With --docker: fail when the Dockerfile copies a missing folder or leaves out one the project has', default: false },
    'node-image': { type: 'string', description: 'With --docker: the base image for both stages', default: 'node:26-alpine' },
    'no-minify': { type: 'boolean', description: 'Keep the compiled files unminified (minification is on by default; esbuild transforms each file, never bundles)', default: false },
    'no-sourcemap': { type: 'boolean', description: 'With minification: do not write .js.map files (stack traces then point at the minified line)', default: false },
    'sources-content': { type: 'boolean', description: 'With source maps: embed the original TypeScript in each .js.map (off by default, so dist/ does not carry the source)', default: false },
    'no-cache': { type: 'boolean', description: 'Ignore the incremental compiler cache (.factoria/cache) and recompile every file', default: false },
    'no-views': { type: 'boolean', description: 'Skip AOT compilation of .tpl.html views into dist/views/', default: false },
    sea: { type: 'boolean', description: 'Also build a single executable (Node SEA) that runs without Node installed', default: false },
    entry: { type: 'string', description: 'With --sea: the server entry (default: factoria.config.ts "entry", then bin/server.ts)' },
  },
  async run({ flags, cwd, output }) {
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

    // Minified by default; --no-minify keeps today's output. The map is written beside each file, so the
    // compiled code is not changed except for its last sourceMappingURL comment line. The map holds the
    // original TypeScript only with --sources-content.
    const minify = flags['no-minify'] !== true
    const sourcemap = minify && flags['no-sourcemap'] !== true
    let minifier: CompilerMinifier | undefined
    if (minify) {
      const esbuild: Esbuild = await requireEsbuild()
      minifier = { id: 'esbuild', minify: (code, sourcefile, withMap) => minifyFile(esbuild, code, sourcefile, withMap) }
    }

    const result = await compileProject({
      root,
      outDir: out,
      compileViews: flags['no-views'] !== true,
      cache: flags['no-cache'] !== true,
      checkImports: true,
      minify,
      sourcemap,
      sourcesContent: flags['sources-content'] === true,
      ...(minifier === undefined ? {} : { minifier }),
    })
    const errors = result.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')
    if (errors.length > 0) {
      const lines = errors.map((diagnostic) => `${diagnostic.file}:${diagnostic.line}:${diagnostic.column} ${diagnostic.code} ${diagnostic.message}`)
      throw new FactoriaError('FCT_E098', `Build failed for ${errors.length} file(s):\n${lines.join('\n')}`, { meta: { files: lines } })
    }
    const { manifest } = result
    const files = manifest.stats.totalModules
    const cached = manifest.stats.cachedModules + manifest.stats.cachedViews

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
        sourceMaps: sourcemap,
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

    output.result({
      out,
      files,
      docker: written,
      ...(sea === undefined ? {} : { sea: sea.executable }),
      manifest: result.manifestPath,
      views: manifest.stats.totalViews,
      cached,
      buildHash: manifest.buildHash,
    })
    if (minify) output.success(`Minified ${files} file(s): ${formatBytes(manifest.stats.bytesBefore)} → ${formatBytes(manifest.stats.bytesAfter)}`)
    output.success(`Built ${files} file(s) into ${rel}`)
    if (manifest.stats.totalViews > 0) output.success(`Compiled ${manifest.stats.totalViews} view(s) into ${join(rel, 'views')}`)
    if (cached > 0) output.success(`Reused ${cached} cached build artifact(s) from .factoria/cache`)
    return 0
  },
})
