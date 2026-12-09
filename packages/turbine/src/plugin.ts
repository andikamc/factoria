import { definePlugin } from '@factoria-js/core'
import { createTurbineCommands } from './commands.ts'

/**
 * The `@factoria-js/turbine` plugin: adds `turbine:start`, `turbine:reload`, `turbine:stop` and `turbine:status`.
 * It binds no services and starts nothing by itself: `fct turbine:start` runs the workers.
 */
const turbinePlugin = definePlugin<undefined>({
  name: '@factoria-js/turbine',
  boot({ extend }) {
    for (const command of createTurbineCommands()) extend.command(command)
  },
})

/** The `@factoria-js/turbine` plugin: adds the `turbine:*` commands to `fct`. */
export function turbine() {
  return turbinePlugin(undefined)
}
