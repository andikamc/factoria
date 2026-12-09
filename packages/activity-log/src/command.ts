import { FactoriaError, defineCommand } from '@factoria-js/core'
import type { Command } from '@factoria-js/core'
import { verifyActivityChain } from './verify.ts'

/**
 * The `activity:verify` command: walks the hash chain and exits non-zero when an entry does not verify, reporting `FCT_E156`
 * with the first bad entry id in its meta. The HMAC key comes from `ACTIVITY_LOG_HASH_KEY` when the chain uses one, so it
 * never appears in the command line or shell history.
 */
export const activityVerifyCommand: Command = defineCommand('activity:verify', {
  description: 'Verify the activity-log hash chain and report the first entry that does not match',
  async run(context) {
    const app = await context.app()
    const db = () => app.container.make('db')
    const key = context.env.ACTIVITY_LOG_HASH_KEY
    const report = await verifyActivityChain({ database: db, ...(key === undefined || key === '' ? {} : { key }) })
    if (report.ok) {
      context.output.success(`Activity chain verified: ${report.checked} entries.`)
      context.output.result(report)
      return 0
    }
    const error = new FactoriaError('FCT_E156', `Activity chain broken at entry ${report.firstBad?.id} (${report.firstBad?.reason}).`, {
      meta: { id: report.firstBad?.id, reason: report.firstBad?.reason, checked: report.checked },
    })
    context.output.error(error.message)
    context.output.result(error.toProblem())
    return 1
  },
})
