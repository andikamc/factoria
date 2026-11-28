import { defineCommand as coreDefineCommand } from '@factoria-js/core'
import type { Command, CommandDefinition, FlagsShape } from './contracts.ts'

/**
 * Defines a CLI command with type-safe arguments and flags.
 */
export const defineCommand: <const F extends FlagsShape = FlagsShape>(
  name: string,
  definition: CommandDefinition<F>,
) => Command<F> = coreDefineCommand as <const F extends FlagsShape = FlagsShape>(
  name: string,
  definition: CommandDefinition<F>,
) => Command<F>
