import { randomUUID } from 'node:crypto'
import type { Container } from '@factoria-js/core'
import type { AuditEntry } from './contracts.ts'

export const DEFAULT_AUDIT_TABLE = 'factoria_admin_audit'

export interface AuditRecord {
  readonly userId: string
  readonly resource: string
  readonly recordId: string
  readonly action: AuditEntry['action']
  /** Attribute NAMES that were written or changed. Values are never recorded. */
  readonly fields: readonly string[]
}

export interface AuditLog {
  record(entry: AuditRecord): Promise<void>
  list(): Promise<AuditEntry[]>
}

/** The audit log: a table created on first use through the `'db'` binding. */
export function createAuditLog(container: Container, table: string = DEFAULT_AUDIT_TABLE): AuditLog {
  let ensured: Promise<void> | undefined

  function ensure(): Promise<void> {
    ensured ??= (async () => {
      const db = container.make('db')
      if (await db.schema.hasTable(table)) return
      const q = (name: string): string => db.dialect.quoteIdentifier(name)
      await db.rawQuery(
        `create table ${q(table)} (${q('id')} varchar(36) primary key, ${q('at')} varchar(32) not null, ${q('user_id')} varchar(255) not null, ${q('resource')} varchar(255) not null, ${q('record_id')} varchar(255) not null, ${q('action')} varchar(16) not null, ${q('fields')} text not null)`,
      )
    })().catch((error: unknown) => {
      ensured = undefined
      throw error
    })
    return ensured
  }

  return {
    async record(entry) {
      await ensure()
      await container.make('db').from(table).insert({
        id: randomUUID(),
        at: new Date().toISOString(),
        user_id: entry.userId,
        resource: entry.resource,
        record_id: entry.recordId,
        action: entry.action,
        fields: JSON.stringify([...entry.fields]),
      })
    },
    async list() {
      await ensure()
      const rows = await container.make('db').from(table).orderBy('at', 'asc').get()
      return rows.map((row): AuditEntry => ({
        id: String(row.id),
        at: String(row.at),
        userId: String(row.user_id),
        resource: String(row.resource),
        recordId: String(row.record_id),
        action: row.action as AuditEntry['action'],
        fields: JSON.parse(String(row.fields)) as string[],
      }))
    },
  }
}
