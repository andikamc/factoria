/**
 * `fct build --sea`: one executable that serves the app on a machine without Node.
 *
 * Uses Node's own `--build-sea` with the virtual file system (Node ≥ 26.9): the built `dist/` files
 * and the production `node_modules` become read-only assets mounted next to the entry, so relative
 * and bare imports resolve as usual. The binary is the Node that runs `fct`, for this platform only
 * (no cross-compiling). On macOS the result is ad-hoc signed so it starts. Native addons (`.node`)
 * cannot load from the VFS: the build refuses them.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from '@factoria-js/support/fs'
import { join, relative, resolve, sep } from 'node:path'
import { FactoriaError } from '@factoria-js/core'

/** Every file under `dir`, following package symlinks (pnpm) but never leaving `limit`. */
function filesUnder(dir: string, seen = new Set<string>()): string[] {
  const real = realpathSync(dir)
  if (seen.has(real)) return []
  seen.add(real)
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.name === '.bin' || entry.name === '.cache') continue
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) {
      const target = realpathSync(path)
      if (lstatSync(target).isDirectory()) out.push(...filesUnder(path, seen).map((file) => file))
      else out.push(path)
    } else if (stat.isDirectory()) out.push(...filesUnder(path, seen))
    else out.push(path)
  }
  return out
}

export interface SeaBuild {
  readonly executable: string
  readonly assets: number
  readonly bytes: number
}

/**
 * Builds the executable from an existing `dist/` build. `entry` is relative to `dist`
 * (e.g. `bin/server.js`). The output goes to `<out>/<name>`.
 */
export function buildSea(options: { readonly root: string; readonly dist: string; readonly entry: string; readonly name: string; readonly node?: string }): SeaBuild {
  const node = options.node ?? process.execPath
  const major = Number(/^v(\d+)\.(\d+)/.exec(process.version)?.[1] ?? 0)
  const minor = Number(/^v\d+\.(\d+)/.exec(process.version)?.[1] ?? 0)
  if (major < 26 || (major === 26 && minor < 9)) throw new FactoriaError('FCT_E098', `fct build --sea needs Node 26.9 or later (the SEA virtual file system); this is ${process.version}.`)
  const entry = join(options.dist, options.entry)
  if (!existsSync(entry)) throw new FactoriaError('FCT_E098', `SEA entry ${relative(options.root, entry)} was not found in the build.`)

  // The VFS mounts the main script at its root, so a small main at the root of dist/ imports the
  // real entry: every built file keeps its relative path, and `../app/x.js` resolves in the mount.
  const assets: Record<string, string> = {}
  for (const file of filesUnder(options.dist)) assets[relative(options.dist, file).split(sep).join('/')] = realpathSync(file)
  const modules = join(options.root, 'node_modules')
  if (existsSync(modules)) {
    for (const file of filesUnder(modules)) {
      if (file.endsWith('.node')) throw new FactoriaError('FCT_E098', `${relative(options.root, file)} is a native addon; addons cannot load inside a single executable.`)
      assets[`node_modules/${relative(modules, file).split(sep).join('/')}`] = realpathSync(file)
    }
  }

  const outDir = join(options.dist, '..', '.sea')
  mkdirSync(outDir, { recursive: true })
  const executable = resolve(outDir, process.platform === 'win32' ? `${options.name}.exe` : options.name)
  const config = join(outDir, 'sea-config.json')
  const main = join(outDir, 'sea-main.mjs')
  writeFileSync(main, `await import(${JSON.stringify(`./${options.entry.split(sep).join('/')}`)})\n`)
  writeFileSync(
    config,
    JSON.stringify({
      main,
      mainFormat: 'module',
      output: executable,
      useVfs: true,
      disableExperimentalSEAWarning: true,
      // NODE_OPTIONS cannot change a production binary's runtime flags.
      execArgvExtension: 'none',
      assets,
    }),
  )
  try {
    execFileSync(node, ['--build-sea', config], { cwd: options.root, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 })
    if (process.platform === 'darwin') execFileSync('codesign', ['--sign', '-', '--force', executable], { stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    const stderr = (error as { stderr?: Buffer }).stderr?.toString().trim()
    throw new FactoriaError('FCT_E098', `Building the single executable failed: ${stderr || (error instanceof Error ? error.message : String(error))}`, { cause: error })
  }
  return { executable, assets: Object.keys(assets).length, bytes: lstatSync(executable).size }
}
