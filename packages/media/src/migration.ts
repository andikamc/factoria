import type { Migration, SchemaBuilder } from '@factoria-js/database'

/** The table the media rows are stored in when `MediaConfig.table` is not set. */
export const DEFAULT_MEDIA_TABLE = 'media'

function defineTable(schema: SchemaBuilder, table: string): SchemaBuilder {
  return schema
    .createTable(table, (t) => {
      t.string('id', 36).primary()
      t.string('model_type', 191)
      t.string('model_id', 191)
      t.string('collection', 191)
      t.string('name', 255)
      t.string('file_name', 255)
      t.string('mime_type', 127)
      t.string('disk', 64)
      t.string('key', 512)
      t.bigInteger('size')
      t.string('checksum', 64).nullable()
      t.text('custom_properties')
      t.text('conversions')
      t.integer('order')
      t.timestamptz('created_at')
    })
    .createIndex(table, ['model_type', 'model_id', 'collection'], { name: `${table}_owner` })
}

/**
 * The migration that creates the `media` table: `export default mediaMigration()`. It only adds a table, so it is
 * safe to run on an existing database. Pass another name to store the rows in a table of your own.
 */
export function mediaMigration(table: string = DEFAULT_MEDIA_TABLE): Migration {
  return Object.freeze({
    kind: 'migration' as const,
    up: ({ schema }: { readonly schema: SchemaBuilder }) => {
      defineTable(schema, table)
    },
    down: ({ schema }: { readonly schema: SchemaBuilder }) => {
      schema.dropTable(table)
    },
  })
}
