import { resolve } from 'node:path'
import { createMigrator } from '@factoria-js/database'
import { createTestApp } from '@factoria-js/testing'

const root = resolve(import.meta.dirname, '../..')

/**
 * The app as configured in factoria.config.ts, on a fresh in-memory SQLite database with every migration in
 * database/migrations applied. Each call is isolated: tests never share data or touch storage/app.db.
 * Use it as `await using app = await testApp()`.
 */
export async function testApp() {
  // factoria.config.ts reads DB_DATABASE when it is imported, so set it first.
  process.env.DB_DATABASE = ':memory:'
  const { default: config } = await import('../../factoria.config.ts')
  const app = await createTestApp({ ...config, rootDir: root })
  await createMigrator({ database: app.app.container.make('db'), migrations: resolve(root, 'database/migrations') }).migrate()
  return app
}
