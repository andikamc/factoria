import { sqlite } from '../src/drivers/index.ts'
import { runDatabaseConformance } from '../src/conformance/index.ts'

// CI entry: the built-in SQLite driver (node:sqlite, in memory) must pass the conformance suite.
runDatabaseConformance({
  name: 'sqlite',
  connection: () => sqlite({ file: ':memory:' }),
  skip: { cancellation: 'node:sqlite queries are synchronous' },
})
