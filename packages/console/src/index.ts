/**
 * Public API of `@factoria-js/console` (fct CLI, commands, and kernel).
 */
export type * from './contracts.ts'

export { defineCommand } from './command.ts'
export { defineBackfill } from './backfill.ts'
export type { BackfillContext, BackfillCursor, BackfillDatabase, BackfillDefinition, BackfillScope } from './backfill.ts'
export { DESTRUCTIVE_COMMANDS } from './destructive.ts'
export { createKernel } from './kernel.ts'
export { createOutput, detectAgent } from './output.ts'
export type { CreateOutputOptions, OutputInstance } from './output.ts'
export { parseArgv } from './args.ts'
export type { ParsedArgv } from './args.ts'
export { findConfigFile, loadProject } from './project.ts'
export type { LoadedProject } from './project.ts'
export { defineRecipe } from './recipes/define.ts'
export { upgradeProject } from './upgrade.ts'
export type { Codemod, UpgradeChange, UpgradePlan } from './upgrade.ts'
