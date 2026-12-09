import { existsSync, realpathSync } from '@factoria-js/support/fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { FactoriaError } from '@factoria-js/core'
import { defineCommand } from '../command.ts'
import { loadProject } from '../project.ts'
import { runNodeChild } from './serve.ts'

export const startCommand = defineCommand('start', {
  description: 'Run the production build (node dist/bin/server.js); build it first with fct build',
  flags: {
    out: { type: 'string', description: 'Build directory', default: 'dist' },
    entry: { type: 'string', description: 'Server entry in the build directory (default: factoria.config.ts "entry" as .js, then bin/server.js)' },
    permission: { type: 'boolean', description: "Run under Node's permission model: read the app directory, use the network, nothing else" },
    'allow-write': { type: 'string', description: 'With --permission: comma-separated directories the app may write (e.g. storage)' },
  },
  async run({ flags, cwd, output }) {
    const project = await loadProject({ cwd })
    const configured = typeof flags.entry === 'string' && flags.entry !== '' ? flags.entry : (project.config.entry ?? 'bin/server.ts')
    const entry = isAbsolute(configured) ? configured : resolve(project.rootDir, String(flags.out), configured.replace(/\.ts$/, '.js'))
    if (!existsSync(entry)) {
      throw new FactoriaError('FCT_E098', `Build output "${relative(project.rootDir, entry) || entry}" was not found. Run \`fct build\` first.`)
    }
    output.result({ entry })
    output.line(`Starting ${relative(project.rootDir, entry) || entry}…`)
    // Production defaults; the process environment (PORT, DATABASE_URL, …) is the only configuration.
    const env = { ...process.env, NODE_ENV: process.env.NODE_ENV ?? 'production' }
    // A minified build writes .js.map files; the flag makes stack traces name the original .ts lines.
    const sourceMaps = existsSync(join(dirname(entry), `${basename(entry)}.map`)) ? ['--enable-source-maps'] : []
    if (flags.permission !== true) return runNodeChild([...sourceMaps, join(entry)], project.rootDir, env)
    const grants = permissionGrants(project.rootDir, typeof flags['allow-write'] === 'string' ? flags['allow-write'] : '')
    output.line(`Permission model: ${grants.join(' ')}`)
    return runNodeChild([...grants, ...sourceMaps, join(entry)], project.rootDir, env)
  },
})

/**
 * The minimal grants for a built Factoria app: read its own directory (code, node_modules,
 * config), use the network (HTTP server, database, outgoing HTTP), and write only where told. No child
 * processes, workers, addons or WASI. Native drivers that need addons are not covered.
 */
export function permissionGrants(rootDir: string, allowWrite: string): string[] {
  const root = realpathSync(rootDir)
  const grants = ['--permission', `--allow-fs-read=${root}`, '--allow-net']
  for (const directory of allowWrite.split(',').map((part) => part.trim()).filter(Boolean)) {
    const target = resolve(root, directory)
    if (!existsSync(target)) throw new FactoriaError('FCT_E098', `--allow-write directory "${directory}" does not exist.`)
    grants.push(`--allow-fs-write=${realpathSync(target)}`)
  }
  return grants
}
