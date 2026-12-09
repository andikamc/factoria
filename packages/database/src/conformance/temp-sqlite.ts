import { mkdtemp, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Database } from '../contracts.ts'
import { sqlite } from '../drivers/index.ts'
import { createDatabaseManager, defineDatabaseConfig } from '../index.ts'

/** A temporary SQLite database. `db` queries it; `file` lets a second connection open the same database. */
export interface TempSqliteDatabase {
  /** The database, on its own connection. */
  readonly db: Database
  /** The SQLite file, inside the temporary directory. */
  readonly file: string
  /** Closes the connection and removes the directory. Calling it again changes nothing. */
  close(): Promise<void>
  /** The same as `close()`, for `await using`. */
  [Symbol.asyncDispose](): Promise<void>
}

/**
 * A fresh SQLite database in its own temporary directory, for tests. `prefix` names the directory and must be a plain
 * name, not a path. Nothing is opened until the first query; `close()` (or `await using`) closes the connection and
 * removes the directory.
 */
export async function tempSqliteDatabase(options: { readonly prefix?: string } = {}): Promise<TempSqliteDatabase> {
  const dir = await mkdtemp(join(tmpdir(), options.prefix ?? 'factoria-db-'))
  const file = join(dir, 'test.sqlite')
  const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file }) } }))
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => {
    closing ??= manager.close().finally(() => rm(dir, { recursive: true, force: true }))
    return closing
  }
  return { db: manager, file, close, [Symbol.asyncDispose]: close }
}
