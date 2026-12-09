/**
 * The AOT pipeline: compiles a project's `.ts` modules and `.tpl.html` views into `outDir`. Builds are incremental
 * through the content-hash cache, and `outDir` is replaced only when the whole build has no error.
 */
import { availableParallelism } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { ensureDirSync, existsSync, readdirSync, removeSync, writeFileAtomicSync, writeTextFileSync } from '@factoria-js/support/fs'
import { readTextFile } from '@factoria-js/support/fs/promises'
import { FactoriaError } from '@factoria-js/core'
import { FACTORIA_COMPILER_VERSION } from './contracts.ts'
import type { BuildManifest, CompilerDiagnostic, CompileProjectOptions, CompileProjectResult, CompileStats, ModuleManifestEntry, RouteManifestEntry, ViewManifestEntry, ViewsManifest } from './contracts.ts'
import { createDiagnostic, formatDiagnostics } from './diagnostics.ts'
import { detectRouteConflicts, extractRoutes } from './route-aot.ts'
import { checkRelativeImports, rewriteRelativeSpecifiers, scanModuleSpecifiers } from './lexer.ts'
import { optimizeTemplate, verifyViewGraph } from './ir-optimizer.ts'
import type { ParsedViewFile } from './ir-optimizer.ts'
import { BuildCache, hashParts } from './cache.ts'

const DEFAULT_SKIP_DIRS: ReadonlySet<string> = new Set(['node_modules', 'tests', 'test', 'coverage', 'storage'])
const IGNORED_FOR_IMPORTS: ReadonlySet<string> = new Set(['node_modules', 'coverage', 'storage'])
const VIEW_SUFFIX = '.tpl.html'
const COMPONENTS_DIR = 'components'

/** `source` for the TypeScript-to-JavaScript step: strips the types, then rewrites relative `.ts` specifiers to `.js`. */
export function compileSource(source: string): string {
  return rewriteRelativeSpecifiers(stripTypeScriptTypes(source))
}

function toPosix(path: string): string {
  return path.split(sep).join('/')
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Runs `task` over `items` with at most `limit` in flight. Results keep the order of `items`. */
async function mapBounded<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++
      results[index] = await task(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/** Project-relative POSIX paths of the files under `dir`. Dot-folders and directories named in `skip` are not entered. */
function listFiles(root: string, dir: string, skip: ReadonlySet<string>, out: string[] = []): string[] {
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, dirent.name)
    if (dirent.isDirectory()) {
      if (!dirent.name.startsWith('.') && !skip.has(dirent.name)) listFiles(root, path, skip, out)
    } else if (dirent.isFile() && !dirent.name.startsWith('.')) {
      out.push(toPosix(relative(root, path)))
    }
  }
  return out
}

/** Absolute paths of the `.tpl.html` files under `dir`, recursively. */
function listViews(dir: string, out: string[] = []): string[] {
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, dirent.name)
    if (dirent.isDirectory()) listViews(path, out)
    else if (dirent.isFile() && dirent.name.endsWith(VIEW_SUFFIX)) out.push(path)
  }
  return out
}

interface ModuleResult {
  readonly code: string
  readonly map: string | undefined
  readonly bytesBefore: number
  readonly bytesAfter: number
  readonly imports: readonly string[]
  readonly routes: readonly RouteManifestEntry[]
}

interface ViewResult {
  readonly code: string
  readonly file: string
  readonly staticOnly: boolean
  readonly foldedExpressions: number
  readonly eliminatedBranches: number
  readonly coalescedTexts: number
}

/**
 * Compiles the project's `.ts` modules and views into `outDir`, writes the manifests and returns them. Any error
 * diagnostic throws `FCT_E098` and leaves `outDir` unchanged; warnings, such as duplicate routes, are returned.
 */
export async function compileProject(options: CompileProjectOptions): Promise<CompileProjectResult> {
  const started = performance.now()
  const root = resolve(options.root)
  const outDir = resolve(options.outDir)
  if (outDir === root || root.startsWith(outDir + sep)) {
    throw new FactoriaError('FCT_E098', `outDir "${outDir}" must not contain the project root "${root}".`)
  }
  const outRel = toPosix(relative(root, outDir))
  const inOut = (rel: string): boolean => outRel !== '' && !outRel.startsWith('..') && (rel === outRel || rel.startsWith(outRel + '/'))
  const skipDirs = options.skipDirs ?? DEFAULT_SKIP_DIRS
  const concurrency = options.concurrency ?? Math.max(2, Math.min(8, availableParallelism()))
  const checkImports = options.checkImports !== false
  const minifyOn = options.minify === true && options.minifier !== undefined
  const minifier = options.minifier
  const sourcemap = options.sourcemap === true
  const sourcesContent = options.sourcesContent === true
  // Part of every cache key, so a map cached with its source is never reused for a build without it, or the reverse.
  const optionsFingerprint = hashParts(String(options.minify === true), String(sourcemap), String(sourcesContent), minifier?.id ?? '', FACTORIA_COMPILER_VERSION)
  const cache = options.cache === false ? undefined : new BuildCache(options.cacheDir ?? join(root, '.factoria', 'cache'))
  const activeKeys = new Set<string>()

  const existingFiles = new Set(listFiles(root, root, IGNORED_FOR_IMPORTS).filter((rel) => !inOut(rel)))
  const tsFiles = listFiles(root, root, skipDirs)
    .filter((rel) => !inOut(rel) && rel.endsWith('.ts') && !rel.endsWith('.d.ts') && !rel.endsWith('.test.ts'))
    .toSorted()

  const diagnostics: CompilerDiagnostic[] = []
  const outputs = new Map<string, string>()
  const modules: Record<string, ModuleManifestEntry> = {}
  const moduleRoutes: RouteManifestEntry[] = []
  let compiledModules = 0
  let cachedModules = 0
  let bytesBefore = 0
  let bytesAfter = 0

  // Phase 1: TypeScript modules, compiled in parallel. An import check runs on every module, cached or not, so a
  // deleted target is caught even when the importing file itself is unchanged.
  await mapBounded(tsFiles, concurrency, async (rel) => {
    const source = await readTextFile(join(root, rel))
    const inputHash = hashParts(FACTORIA_COMPILER_VERSION, optionsFingerprint, 'ts', rel, hashParts(source))
    const key = `ts:${rel}`
    activeKeys.add(key)
    if (checkImports) diagnostics.push(...checkRelativeImports(source, rel, root, existingFiles))

    const cached = cache?.get<ModuleResult>(key, inputHash)
    let result: ModuleResult
    if (cached !== undefined) {
      result = cached.meta
      cachedModules++
    } else {
      let code: string
      try {
        code = compileSource(source)
      } catch (error) {
        diagnostics.push(createDiagnostic({ code: 'FCT_E098', file: rel, line: 1, column: 1, message: `TypeScript compile failed: ${messageOf(error)}`, source }))
        return
      }
      const imports = scanModuleSpecifiers(source).map((m) => m.specifier)
      const routes = extractRoutes(source, rel)
      const before = Buffer.byteLength(code)
      let map: string | undefined
      const outJs = join(outDir, rel.slice(0, -'.ts'.length) + '.js')
      if (minifyOn && minifier !== undefined) {
        const minified = await minifier.minify(code, rel, sourcemap)
        code = minified.code
        if (sourcemap) {
          // Points the map at the original `.ts` file, the same format `fct build` writes. The source text is dropped
          // unless asked for: `mappings` and `sources` are all a stack trace needs, and the output must not carry the app's code.
          const parsed = JSON.parse(minified.map) as Record<string, unknown>
          parsed.sources = [toPosix(relative(dirname(outJs), join(root, rel)))]
          if (!sourcesContent) delete parsed.sourcesContent
          map = JSON.stringify(parsed)
          code += `\n//# sourceMappingURL=${basename(outJs)}.map\n`
        }
      }
      result = { code, map, bytesBefore: before, bytesAfter: Buffer.byteLength(code), imports, routes }
      cache?.set(key, inputHash, map === undefined ? { code } : { code, map }, result)
      compiledModules++
    }
    bytesBefore += result.bytesBefore
    bytesAfter += result.bytesAfter
    moduleRoutes.push(...result.routes)
    const output = rel.slice(0, -'.ts'.length) + '.js'
    outputs.set(output, result.code)
    if (result.map !== undefined) outputs.set(output + '.map', result.map)
    modules[rel] = {
      source: rel,
      output,
      ...(result.map === undefined ? {} : { map: output + '.map' }),
      hash: hashParts(result.code),
      bytes: result.bytesAfter,
      imports: result.imports,
    }
  })

  // Phase 2: views. Parsed first; a syntax or graph error stops the build before any view is compiled.
  const viewsDir = resolve(root, options.viewsDir ?? join('resources', 'views'))
  const componentsDir = options.componentsDir ?? COMPONENTS_DIR
  const views: Record<string, ViewManifestEntry> = {}
  const components: Record<string, ViewManifestEntry> = {}
  let totalViews = 0
  let compiledViews = 0
  let cachedViews = 0
  let staticViews = 0
  let foldedExpressions = 0
  let eliminatedBranches = 0
  let coalescedTexts = 0
  let templateCompilerVersion = ''

  if (options.compileViews !== false && existsSync(viewsDir)) {
    const viewFiles = listViews(viewsDir)
    if (viewFiles.length > 0) {
      const template = await import('@factoria-js/template')
      templateCompilerVersion = template.COMPILER_VERSION
      const componentsRoot = join(viewsDir, componentsDir)
      const parsed: ParsedViewFile[] = []
      for (const path of viewFiles.toSorted()) {
        const isComponent = path.startsWith(componentsRoot + sep)
        const kind = isComponent ? 'component' : 'view'
        const name = relative(isComponent ? componentsRoot : viewsDir, path).slice(0, -VIEW_SUFFIX.length).split(sep).join('.')
        const file = toPosix(relative(root, path))
        const source = await readTextFile(path)
        try {
          parsed.push({ name, kind, file, source, ast: template.parseTemplate(source) })
        } catch (error) {
          const line = error instanceof template.TemplateSyntaxError ? error.line : 1
          diagnostics.push(createDiagnostic({ code: 'FCT_E109', file, line, column: 1, message: messageOf(error), source }))
        }
      }
      const viewDiagnostics = [...diagnostics.filter((d) => d.code === 'FCT_E109'), ...verifyViewGraph(parsed)]
      diagnostics.push(...viewDiagnostics.filter((d) => !diagnostics.includes(d)))
      if (viewDiagnostics.length === 0) {
        const compiled = await mapBounded(parsed, concurrency, async (view) => {
          const sourceHash = hashParts(view.source)
          const inputHash = hashParts(template.COMPILER_VERSION, optionsFingerprint, 'view', view.file, sourceHash)
          const key = `view:${view.file}`
          activeKeys.add(key)
          const cached = cache?.get<ViewResult>(key, inputHash)
          if (cached !== undefined) {
            cachedViews++
            return { view, result: cached.meta }
          }
          const optimized = optimizeTemplate(view.ast)
          let code = template.compileTemplateAst(optimized.template, view.file, { staticOnly: optimized.stats.staticOnly })
          if (minifyOn && minifier !== undefined) code = (await minifier.minify(code, view.file, false)).code
          const result: ViewResult = {
            code,
            file: `v-${hashParts(view.file, sourceHash).slice(0, 16)}.mjs`,
            staticOnly: optimized.stats.staticOnly,
            foldedExpressions: optimized.stats.foldedExpressions,
            eliminatedBranches: optimized.stats.eliminatedBranches,
            coalescedTexts: optimized.stats.coalescedTexts,
          }
          cache?.set(key, inputHash, { code }, result)
          compiledViews++
          return { view, result }
        })
        for (const { view, result } of compiled) {
          totalViews++
          if (result.staticOnly) staticViews++
          foldedExpressions += result.foldedExpressions
          eliminatedBranches += result.eliminatedBranches
          coalescedTexts += result.coalescedTexts
          outputs.set(`views/${result.file}`, result.code)
          const entry: ViewManifestEntry = {
            name: view.name,
            kind: view.kind,
            source: view.file,
            file: result.file,
            hash: hashParts(result.code),
            layout: view.ast.layout ?? null,
            staticOnly: result.staticOnly,
            fragments: view.ast.body.filter((node) => node.type === 'fragment').map((node) => node.name),
          }
          if (view.kind === 'component') components[view.name] = entry
          else views[view.name] = entry
        }
      }
    }
  }

  // Route conflicts are warnings: they are reported, but only an error fails the build.
  diagnostics.push(...detectRouteConflicts(moduleRoutes))

  // Phase 3: any error means the build failed. `outDir` is left as it was.
  const errors = diagnostics.filter((d) => d.severity === 'error')
  if (errors.length > 0) {
    throw new FactoriaError('FCT_E098', `Build failed with ${errors.length} error(s):\n${formatDiagnostics(errors)}`, {
      meta: { diagnostics: errors, files: errors.map((e) => `${e.file}: ${e.message}`) },
    })
  }
  // Phase 4: commit. Only reached when there is no error, so `outDir` is replaced by a complete build.
  const hasViews = Object.keys(views).length + Object.keys(components).length > 0
  const viewsManifest: ViewsManifest = {
    version: 1,
    compilerVersion: `${FACTORIA_COMPILER_VERSION}:${templateCompilerVersion}`,
    generatedAt: new Date().toISOString(),
    views,
    components,
  }
  const moduleHashes = Object.values(modules).map((m) => m.hash).toSorted()
  const viewHashes = [...Object.values(views), ...Object.values(components)].map((v) => v.hash).toSorted()
  const stats: CompileStats = {
    totalModules: tsFiles.length,
    compiledModules,
    cachedModules,
    totalViews,
    compiledViews,
    cachedViews,
    staticViews,
    foldedExpressions,
    eliminatedBranches,
    coalescedTexts,
    bytesBefore,
    bytesAfter,
    durationMs: Math.round(performance.now() - started),
  }
  const manifest: BuildManifest = {
    version: 1,
    compilerVersion: FACTORIA_COMPILER_VERSION,
    buildHash: hashParts(...moduleHashes, ...viewHashes),
    generatedAt: new Date().toISOString(),
    minify: minifyOn,
    sourcemap,
    sourcesContent,
    modules,
    ...(hasViews ? { views: { manifest: 'views/manifest.json', count: totalViews, staticCount: staticViews } } : {}),
    ...(moduleRoutes.length > 0 ? { routes: { count: moduleRoutes.length, entries: moduleRoutes } } : {}),
    stats,
  }

  removeSync(outDir)
  for (const [rel, text] of outputs) {
    const target = join(outDir, rel)
    ensureDirSync(dirname(target))
    writeTextFileSync(target, text)
  }
  const manifestPath = join(outDir, 'manifest.json')
  writeFileAtomicSync(manifestPath, JSON.stringify(manifest, null, 2), { ensureDir: true })
  const viewsManifestPath = hasViews ? join(outDir, 'views', 'manifest.json') : undefined
  if (viewsManifestPath !== undefined) writeFileAtomicSync(viewsManifestPath, JSON.stringify(viewsManifest, null, 2), { ensureDir: true })
  const pkg = join(root, 'package.json')
  if (existsSync(pkg)) writeFileAtomicSync(join(outDir, 'package.json'), await readTextFile(pkg), { ensureDir: true })
  cache?.commit(activeKeys)

  return { outDir, manifestPath, ...(viewsManifestPath === undefined ? {} : { viewsManifestPath }), manifest, diagnostics }
}
