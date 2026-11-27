import { defineCommand } from '../command.ts'

export const pluginListCommand = defineCommand('plugin:list', {
  description: 'List registered plugins and providers',
  async run({ app, output, flags }) {
    const instance = await app()
    const data = instance.plugins.map((plugin) => ({
      order: plugin.order,
      name: plugin.name,
      kind: plugin.kind,
      scope: plugin.scope,
      requires: plugin.requires,
      hooks: Array.from(new Set(plugin.hooks.map((h) => h.hook))),
      extensions: plugin.extensions.map((e) => (e.detail ? `${e.point}: ${e.detail}` : e.point)),
      bindings: plugin.bindings,
    }))

    if (flags.json) {
      output.result(data)
      return 0
    }

    if (data.length === 0) {
      output.line('No plugins registered.')
      return 0
    }

    output.table(
      data.map((p) => ({
        order: String(p.order),
        name: p.name,
        kind: p.kind,
        scope: p.scope,
        requires: p.requires.join(', ') || '-',
        hooks: p.hooks.join(', ') || '-',
        extensions: p.extensions.join(', ') || '-',
        bindings: p.bindings.join(', ') || '-',
      })),
      ['order', 'name', 'kind', 'scope', 'requires', 'hooks', 'extensions', 'bindings'],
    )
    return 0
  },
})
