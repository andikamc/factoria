import { after, before, describe } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { querySuite } from './query-suite.ts'

describe('@factoria-js/reports queries [sqlite]', () => {
  let db: DatabaseManager | undefined
  before(() => {
    db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
  })
  after(async () => {
    await db?.close()
  })
  querySuite(() => db!)
})
