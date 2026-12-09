import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from '@factoria-js/support/fs'
import { dirname, resolve } from 'node:path'
import { defineCommand } from '../command.ts'
import type { PackageManager } from '../contracts.ts'
import { projectRoot, writeNewFiles } from '../fs-util.ts'
import { detectPackageManager } from '../recipes/plan.ts'

const HOOK_REL = '.githooks/pre-commit'

/**
 * POSIX sh pre-commit hook: runs `typecheck`, `lint` (when defined in `package.json`), and `test`
 * whenever staged changes exist. Uses the detected package manager's `run` subcommand so every
 * manager executes the declared `package.json` script.
 */
function renderPreCommitHook(pm: PackageManager): string {
  return `#!/bin/sh
# Factoria pre-commit hook (installed by \`fct hooks:install\`).
# Runs the project's typecheck, lint (when configured in package.json), and test scripts
# when staged changes are present.
# Skip once: git commit --no-verify
# Uninstall: git config --unset core.hooksPath
set -eu

# Run from the project root so package.json and relative paths resolve consistently.
CDPATH='' cd -- "$(dirname -- "$0")/.."

# Inspect staged changes (Added, Copied, Modified, Renamed); skip when nothing is staged.
staged=$(git diff --cached --name-only --diff-filter=ACMR 2>/dev/null || true)
if [ -z "$staged" ]; then
  exit 0
fi

has_script() {
  [ -f package.json ] && node -e "const pkg = JSON.parse(require('node:fs').readFileSync('package.json', 'utf8')); process.exit(pkg.scripts && typeof pkg.scripts[process.argv[1]] === 'string' && pkg.scripts[process.argv[1]] !== '' ? 0 : 1)" "$1" 2>/dev/null
}

if has_script typecheck; then
  ${pm} run typecheck
fi

if has_script lint; then
  ${pm} run lint
fi

if has_script test; then
  ${pm} run test
fi
`
}

type GitRepoState = 'root' | 'subdirectory' | 'none'

function gitRepoState(root: string): GitRepoState {
  const probe = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8' })
  if (probe.status !== 0) return 'none'
  const topLevel = probe.stdout.trim()
  if (topLevel === '') return 'none'
  try {
    return realpathSync(topLevel) === realpathSync(root) ? 'root' : 'subdirectory'
  } catch {
    return 'none'
  }
}

export const hooksInstallCommand = defineCommand('hooks:install', {
  description: 'Install .githooks/pre-commit (typecheck, lint, test) and configure git core.hooksPath',
  flags: {
    force: {
      type: 'boolean',
      description: 'Overwrite an existing .githooks/pre-commit hook',
      default: false,
    },
  },
  run({ cwd, env, flags, output }) {
    const root = projectRoot(cwd)
    const hookFile = resolve(root, HOOK_REL)
    const pm = detectPackageManager(root, env)
    const content = renderPreCommitHook(pm)

    if (flags.force) {
      mkdirSync(dirname(hookFile), { recursive: true })
      writeFileSync(hookFile, content, 'utf8')
    } else {
      writeNewFiles(root, { [HOOK_REL]: content })
    }

    try {
      chmodSync(hookFile, 0o755)
    } catch {
      // Windows does not use POSIX execute bits.
    }

    const repoState = gitRepoState(root)
    let hooksPathConfigured = false
    if (repoState === 'root') {
      const configured = spawnSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: root, encoding: 'utf8' })
      if (configured.status === 0) {
        hooksPathConfigured = true
      } else {
        output.warn(`Installed ${HOOK_REL}, but could not set git config core.hooksPath: ${(configured.stderr || configured.stdout).trim()}`)
      }
    }

    output.result({
      root,
      hook: HOOK_REL,
      packageManager: pm,
      hooksPathConfigured,
    })

    output.success(`Installed ${HOOK_REL} (using ${pm}).`)
    if (hooksPathConfigured) {
      output.line('Configured git: core.hooksPath = .githooks')
    } else if (repoState === 'subdirectory') {
      output.line('Skipped setting git core.hooksPath because this project is inside a subdirectory of a git repository.')
    } else {
      output.line('Not a git repository; skipped setting core.hooksPath. Run `git config core.hooksPath .githooks` after `git init`.')
    }
    return 0
  },
})
