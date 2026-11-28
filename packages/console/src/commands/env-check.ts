import { createApp, isFactoriaError } from '@factoria-js/core'
import { defineCommand } from '../command.ts'
import { loadProject } from '../project.ts'

export const envCheckCommand = defineCommand('env:check', {
  description: 'Validate environment variables against definition',
  async run({ output, flags, cwd }) {
    try {
      const project = await loadProject({ cwd })
      const app = createApp({
        ...project.config,
        rootDir: project.rootDir,
      })
      await app.register()
      if (flags.json) {
        output.result({ ok: true, issues: [] })
      } else {
        output.line('ok')
      }
      return 0
    } catch (error) {
      if (isFactoriaError(error) && error.code === 'FCT_E010') {
        const issues = (error.meta?.issues as { key: string; message: string }[] | undefined) ?? [
          { key: 'env', message: error.message },
        ]
        if (flags.json) {
          output.result({ ok: false, issues })
        } else {
          for (const issue of issues) {
            output.error(`${issue.key}: ${issue.message}`)
          }
        }
        return 1
      }
      throw error
    }
  },
})
