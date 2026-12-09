// Stands in for a Turbine primary in the command tests: it writes a marker file each time it gets SIGHUP,
// and exits when it gets SIGTERM, so `turbine:reload` and `turbine:stop` can be checked against a real process.
import { writeFileSync } from '@factoria-js/support/fs'

const marker = process.env.MARKER
process.on('SIGHUP', () => {
  writeFileSync(marker, 'reloaded')
})
process.on('SIGTERM', () => {
  process.exit(0)
})
setInterval(() => {}, 1000)
// Tells the test the handlers are installed: a SIGHUP that arrives earlier would kill the process (its default action).
process.stdout.write('ready\n')
