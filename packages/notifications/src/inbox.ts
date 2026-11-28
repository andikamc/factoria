import { randomUUID } from 'node:crypto'
import type { Database, Row } from '@factoria-js/database/contracts'
import type { DatabaseNotification, Inbox, Notifiable } from './contracts.ts'

export interface InboxOptions {
  /** Resolves the database lazily. */
  readonly database: () => Database
  /** Table name. Default `factoria_notifications`. */
  readonly table?: string
  /** Create the table on first use. Default true. */
  readonly autoCreate?: boolean
}

/** DDL of the inbox table on the database's dialect. */
export function inboxTableSql(db: Pick<Database, 'dialect'>, table = 'factoria_notifications'): readonly string[] {
  const q = (name: string): string => db.dialect.quoteIdentifier(name)
  const columns = (text: string, big: string): string =>
    `${q('id')} varchar(36) primary key, ${q('notifiable_id')} varchar(191) not null, ${q('type')} varchar(191) not null, ${q('data')} ${text} not null, ${q('read_at')} ${big} null, ${q('created_at')} ${big} not null`
  switch (db.dialect.name) {
    case 'mysql':
      return [`create table if not exists ${q(table)} (${columns('longtext', 'bigint')}, key ${q(`${table}_notifiable`)} (${q('notifiable_id')}, ${q('read_at')}))`]
    case 'postgres':
      return [
        `create table if not exists ${q(table)} (${columns('text', 'bigint')})`,
        `create index if not exists ${q(`${table}_notifiable`)} on ${q(table)} (${q('notifiable_id')}, ${q('read_at')})`,
      ]
    default:
      return [
        `create table if not exists ${q(table)} (${columns('text', 'integer')})`,
        `create index if not exists ${q(`${table}_notifiable`)} on ${q(table)} (${q('notifiable_id')}, ${q('read_at')})`,
      ]
  }
}

export interface DatabaseInbox extends Inbox {
  /** Stores one entry for `user`. */
  add(user: Notifiable, type: string, data: Readonly<Record<string, unknown>>): Promise<DatabaseNotification>
}

/** Binds `?` markers with the dialect's placeholders. */
const sql = (db: Database, text: string): string => {
  let index = 0
  return text.replace(/\?/g, () => db.dialect.placeholder(index++))
}

const toEntry = (row: Row): DatabaseNotification => ({
  id: String(row.id),
  notifiableId: String(row.notifiable_id),
  type: String(row.type),
  data: JSON.parse(String(row.data)) as Readonly<Record<string, unknown>>,
  readAt: row.read_at === null ? null : Temporal.Instant.fromEpochMilliseconds(Number(row.read_at)),
  createdAt: Temporal.Instant.fromEpochMilliseconds(Number(row.created_at)),
})

/** The database inbox: `factoria_notifications(id, notifiable_id, type, data, read_at, created_at)`. */
export function createDatabaseInbox(options: InboxOptions): DatabaseInbox {
  const table = options.table ?? 'factoria_notifications'
  let ready: Promise<void> | undefined
  const ensure = (): Promise<void> => {
    if (options.autoCreate === false) return Promise.resolve()
    ready ??= (async () => {
      const db = options.database()
      for (const statement of inboxTableSql(db, table)) await db.rawQuery(statement)
    })().catch((error: unknown) => {
      ready = undefined
      throw error
    })
    return ready
  }
  const list = async (user: Notifiable, onlyUnread: boolean): Promise<readonly DatabaseNotification[]> => {
    await ensure()
    const db = options.database()
    const q = (name: string): string => db.dialect.quoteIdentifier(name)
    const result = await db.rawQuery(
      sql(db, `select * from ${q(table)} where ${q('notifiable_id')} = ?${onlyUnread ? ` and ${q('read_at')} is null` : ''} order by ${q('created_at')} desc, ${q('id')} desc`),
      [String(user.id)],
    )
    return result.rows.map(toEntry)
  }

  return {
    async add(user, type, data) {
      await ensure()
      const db = options.database()
      const q = (name: string): string => db.dialect.quoteIdentifier(name)
      const id = randomUUID()
      const createdAt = Temporal.Now.instant()
      await db.rawQuery(sql(db, `insert into ${q(table)} (${q('id')}, ${q('notifiable_id')}, ${q('type')}, ${q('data')}, ${q('created_at')}) values (?, ?, ?, ?, ?)`), [
        id,
        String(user.id),
        type,
        JSON.stringify(data),
        createdAt.epochMilliseconds,
      ])
      return { id, notifiableId: String(user.id), type, data, readAt: null, createdAt }
    },
    all: (user) => list(user, false),
    unread: (user) => list(user, true),
    async markAsRead(id) {
      await ensure()
      const db = options.database()
      const q = (name: string): string => db.dialect.quoteIdentifier(name)
      const result = await db.rawQuery(sql(db, `update ${q(table)} set ${q('read_at')} = ? where ${q('id')} = ? and ${q('read_at')} is null`), [Temporal.Now.instant().epochMilliseconds, id])
      return result.rowCount > 0
    },
    async markAllAsRead(user) {
      await ensure()
      const db = options.database()
      const q = (name: string): string => db.dialect.quoteIdentifier(name)
      const result = await db.rawQuery(sql(db, `update ${q(table)} set ${q('read_at')} = ? where ${q('notifiable_id')} = ? and ${q('read_at')} is null`), [
        Temporal.Now.instant().epochMilliseconds,
        String(user.id),
      ])
      return result.rowCount
    },
  }
}
