import { mkdirSync, writeFileSync } from '@factoria-js/support/fs'
import { dirname, resolve } from 'node:path'
import { FactoriaError } from '@factoria-js/core'
import { defineCommand } from '../command.ts'
import { findConfigFile } from '../project.ts'
import { builtinRecipes } from '../recipes/builtin.ts'
import { planRecipe, renderDiff, resolveRecipe } from '../recipes/plan.ts'
import { runProcess } from '../recipes/process.ts'

export const addCommand = defineCommand('add', {
  description: `Install and configure a package from its recipe (built-in: ${builtinRecipes()
    .map((recipe) => recipe.package)
    .join(', ')})`,
  args: [{ name: 'name', description: 'Package name or built-in alias, e.g. http or @factoria-js/http', required: true }],
  flags: {
    yes: { type: 'boolean', short: 'y', description: 'Apply without asking (needed without a TTY)', default: false },
    dryRun: { type: 'boolean', description: 'Print the plan and diff; change nothing', default: false },
    skipInstall: { type: 'boolean', description: 'Do not run the package manager', default: false },
  },
  async run({ args, flags, cwd, output, confirm, env }) {
    const name = String(args.name)
    const configFile = findConfigFile(cwd)
    if (configFile === undefined) {
      throw new FactoriaError('FCT_E062', 'factoria.config.ts was not found in the current directory or its parents.')
    }
    const rootDir = dirname(configFile)

    // 1. Plan everything first: nothing is written or installed until the user agrees.
    const recipe = await resolveRecipe(name, rootDir)
    const plan = planRecipe(recipe, rootDir, configFile, env)
    const installLine = plan.install === undefined ? undefined : [plan.install.command, ...plan.install.args].join(' ')

    output.result({
      package: recipe.package,
      packageManager: plan.packageManager,
      install: installLine ?? null,
      changes: plan.changes.map((change) => ({ path: change.path, action: change.action })),
      applied: false,
      nextSteps: recipe.nextSteps ?? [],
    })

    if (plan.changes.length === 0 && plan.install === undefined) {
      output.success(`${recipe.package} is already installed and configured.`)
      return 0
    }

    output.line(`Recipe for ${recipe.package} (${plan.packageManager}):`)
    if (installLine !== undefined) output.line(`  install: ${installLine}`)
    for (const change of plan.changes) {
      output.line()
      output.line(renderDiff(change))
    }
    output.line()

    if (flags.dryRun) {
      output.line('Dry run: nothing was changed.')
      return 0
    }

    // 2. Confirm. Declining leaves every file exactly as it was.
    const approved = flags.yes || (await confirm('Apply these changes?'))
    if (!approved) {
      output.warn('No changes were made.')
      return 1
    }

    // 3. Install before writing, so a failed install leaves the project untouched.
    if (plan.install !== undefined && !flags.skipInstall) {
      output.line(`Running ${installLine}…`)
      const code = await runProcess(plan.install.command, plan.install.args, rootDir)
      if (code !== 0) {
        throw new FactoriaError('FCT_E065', `\`${installLine}\` exited with code ${code}. No project file was changed.`, { meta: { code } })
      }
    }

    // 4. Write the planned files.
    for (const change of plan.changes) {
      const target = resolve(rootDir, change.path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, change.after, 'utf8')
    }

    output.result({
      package: recipe.package,
      packageManager: plan.packageManager,
      install: installLine ?? null,
      changes: plan.changes.map((change) => ({ path: change.path, action: change.action })),
      applied: true,
      nextSteps: recipe.nextSteps ?? [],
    })
    output.success(`${recipe.package} is installed and configured.`)
    for (const step of recipe.nextSteps ?? []) output.line(`  • ${step}`)
    return 0
  },
})
