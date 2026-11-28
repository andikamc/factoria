import { defineCommand } from '../command.ts'
import { loadProject } from '../project.ts'
import { upgradeProject } from '../upgrade.ts'

export const upgradeCommand = defineCommand('upgrade', {
  description: 'Upgrade @factoria-js/* to a new major and run the codemods each package ships',
  flags: {
    to: { type: 'string', description: 'Target version for every @factoria-js/* package, e.g. 2.0.0' },
    'dry-run': { type: 'boolean', description: 'Show what would change; write nothing', default: false },
  },
  async run({ flags, cwd, output }) {
    if (typeof flags.to !== 'string' || !/^\d+\.\d+\.\d+/.test(flags.to)) {
      output.error('Pass --to <version>, e.g. fct upgrade --to 2.0.0')
      return 1
    }
    const project = await loadProject({ cwd })
    const write = flags['dry-run'] !== true
    const plan = await upgradeProject(project.rootDir, flags.to, write)
    for (const entry of plan.packages) output.line(`${entry.name} ${entry.from} → ${entry.to}: ${entry.codemods.length === 0 ? 'no codemods' : entry.codemods.join(', ')}`)
    for (const change of plan.changes) output.line(`  ${write ? 'changed' : 'would change'} ${change.file} (${change.codemods.join(', ')})`)
    output.result(plan)
    if (plan.packages.length === 0) output.line('Nothing to upgrade.')
    else output.success(`${write ? 'Upgraded' : 'Planned'} ${plan.packages.length} package(s), ${plan.changes.length} file(s). Run your tests and fct check next.`)
    return 0
  },
})
