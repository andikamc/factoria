import { Model, col } from '../../src/index.ts'

/** Unique `code`; history on, with `pin` redacted by name and `apiToken` redacted as a secret-looking name. */
export class Account extends Model.define(
  'accounts',
  {
    id: col.increments(),
    code: col.string(40).unique(),
    region: col.string(20),
    name: col.string(80),
    pin: col.string(10).nullable(),
    apiToken: col.string(64).nullable(),
    visits: col.integer().default(0),
    createdAt: col.timestamp().autoCreate(),
    updatedAt: col.timestamp().autoUpdate(),
    deletedAt: col.timestamp().nullable(),
  },
  { softDeletes: true, history: { redact: ['pin'], limit: 5 } },
) {}

/** No soft deletes, no history: dedupe needs force. */
export class Tag extends Model.define('tags', {
  id: col.increments(),
  label: col.string(40),
  color: col.string(20).nullable(),
  addedOn: col.date().nullable(),
}) {}

/** No soft deletes, with a secret-looking attribute: a hard dedupe would snapshot it in plain text. */
export class Credential extends Model.define('credentials', {
  id: col.increments(),
  label: col.string(40),
  password: col.string(80),
}) {}

export const WRITE_MODELS = [Account, Tag, Credential] as const
