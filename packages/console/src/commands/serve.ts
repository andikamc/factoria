import { spawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { existsSync } from '@factoria-js/support/fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { FactoriaError } from '@factoria-js/core'
import { defineCommand } from '../command.ts'
import { loadProject } from '../project.ts'

/** Default server entry, matching `FactoriaConfig.entry` (design §11). */
const DEFAULT_ENTRY = 'bin/server.ts'

/** Starts a child process; replaced in tests so no real server is spawned. */
export type Spawner = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

let spawner: Spawner = (command, args, options) => spawn(command, [...args], options)

/** @internal Test hook: swap the process spawner and get the previous one back. */
export function setSpawner(next: Spawner): Spawner {
  const previous = spawner
  spawner = next
  return previous
}

/**
 * Node arguments for the dev server. `--watch` restarts on any change to the entry's import graph
 *; `--watch-path` adds the config and app folders so edits to files the entry loads
 * lazily (route files, config) also restart it. `.ts` runs directly; no build step.
 */
export function serveArgs(rootDir: string, entry: string, watch: boolean, appEnv = 'local'): string[] {
  const args: string[] = []
  // `.env`, then `.env.<APP_ENV>`, through Node's own `--env-file` (later files win, the shell wins over
  // both): the same order core's `loadEnv()` uses. Only files that exist are passed, so a project
  // without them starts silently. An APP_ENV that is not a plain name is never turned into a path.
  const names = /^[\w.-]+$/.test(appEnv) && !appEnv.includes('..') ? ['.env', `.env.${appEnv}`] : ['.env']
  for (const name of names) {
    const file = resolve(rootDir, name)
    if (existsSync(file)) args.push(`--env-file=${file}`)
  }
  if (watch) {
    args.push('--watch', '--watch-preserve-output')
    for (const extra of ['factoria.config.ts', 'app', 'config', 'routes', 'start']) {
      const path = resolve(rootDir, extra)
      if (existsSync(path)) args.push(`--watch-path=${path}`)
    }
  }
  args.push(entry)
  return args
}

export const serveCommand = defineCommand('serve', {
  description: 'Run the app server from .ts sources with .env loaded; --watch restarts it when files change',
  flags: {
    watch: { type: 'boolean', description: 'Restart the server when a source file changes', default: false },
    entry: { type: 'string', description: `Server entry file (default: factoria.config.ts "entry", then ${DEFAULT_ENTRY})` },
  },
  async run({ flags, cwd, output }) {
    // Only the config file is read here; the app itself boots inside the child process.
    const project = await loadProject({ cwd })
    const configured = typeof flags.entry === 'string' && flags.entry !== '' ? flags.entry : (project.config.entry ?? DEFAULT_ENTRY)
    const entry = isAbsolute(configured) ? configured : resolve(project.rootDir, configured)
    if (!existsSync(entry)) {
      throw new FactoriaError(
        'FCT_E061',
        `Server entry "${relative(project.rootDir, entry) || entry}" was not found. Create it, set "entry" in factoria.config.ts, or pass --entry.`,
      )
    }

    const appEnv = process.env.APP_ENV ?? 'local'
    const args = serveArgs(project.rootDir, entry, flags.watch === true, appEnv)
    output.result({ entry, watch: flags.watch === true, args })
    output.line(`Starting ${relative(project.rootDir, entry) || entry}${flags.watch ? ' (watching for changes)' : ''}…`)

    // `fct serve` is the development server: default to the local environment (debug on).
    return runNodeChild(args, project.rootDir, { ...process.env, APP_ENV: appEnv })
  },
})

/**
 * Runs `node <args>` (argv array, no shell) with inherited stdio and resolves with its exit code.
 * Forwards Ctrl+C and SIGTERM so the app's graceful shutdown runs in the child. With `--watch`,
 * Node's watcher stays alive after the app exits, so the signal also ends the watcher.
 */
export async function runNodeChild(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
  const child = spawner(process.execPath, args, { cwd, stdio: 'inherit', env })
  const forward = (signal: NodeJS.Signals): void => {
    child.kill(signal)
  }
  process.on('SIGINT', forward)
  process.on('SIGTERM', forward)
  try {
    return await new Promise<number>((resolveExit, reject) => {
      child.once('error', (error) =>
        reject(new FactoriaError('FCT_E061', `Could not start the server: ${error.message}`, { cause: error })),
      )
      child.once('exit', (code, signal) => resolveExit(code ?? (signal === null ? 0 : 1)))
    })
  } finally {
    process.off('SIGINT', forward)
    process.off('SIGTERM', forward)
  }
}
