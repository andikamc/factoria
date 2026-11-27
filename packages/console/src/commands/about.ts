import { defineCommand } from '../command.ts'

export const aboutCommand = defineCommand('about', {
  description: 'Display application environment, versions and counts',
  async run({ app, output, flags }) {
    const instance = await app()
    const data = {
      name: instance.name,
      env: instance.env,
      debug: instance.debug,
      apiVersion: instance.apiVersion,
      nodeVersion: process.version,
      pluginCount: instance.plugins.length,
      bindingCount: instance.container.bindings().length,
    }

    if (flags.json) {
      output.result(data)
      return 0
    }

    output.table(
      [
        { property: 'Application', value: data.name },
        { property: 'Environment', value: data.env },
        { property: 'Debug', value: String(data.debug) },
        { property: 'API Version', value: data.apiVersion },
        { property: 'Node Version', value: data.nodeVersion },
        { property: 'Plugins', value: String(data.pluginCount) },
        { property: 'Bindings', value: String(data.bindingCount) },
      ],
      ['property', 'value'],
    )
    return 0
  },
})
