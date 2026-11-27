#!/usr/bin/env node
import { createKernel } from '../index.ts'

// `fct docs … | head` closes stdout before the output ends. That is the reader saying "enough", not an error:
// stop quietly, as Unix tools do, instead of crashing with an unhandled EPIPE.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EPIPE') process.exit(0)
  throw error
})

const code = await createKernel().run(process.argv.slice(2))
process.exitCode = code
