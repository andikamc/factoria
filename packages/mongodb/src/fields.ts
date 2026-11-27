import type { Field, FieldMeta } from './contracts.ts'

function make<T, O extends boolean, A extends boolean>(meta: FieldMeta): Field<T, O, A> {
  return {
    meta,
    optional: () => make<T, true, A>({ ...meta, optional: true }),
    unique: () => make<T, O, A>({ ...meta, unique: true }),
    autoCreate: () => make<T, O, true>({ ...meta, autoCreate: true }),
    autoUpdate: () => make<T, O, true>({ ...meta, autoUpdate: true }),
  }
}

function base(kind: FieldMeta['kind'], item?: FieldMeta): FieldMeta {
  const meta = { kind, optional: false, unique: false, autoCreate: false, autoUpdate: false }
  return item === undefined ? meta : { ...meta, item }
}

/** Field builders, mirroring the ORM's `col.*` naming. */
export const field = {
  string: (): Field<string> => make(base('string')),
  int: (): Field<number> => make(base('int')),
  number: (): Field<number> => make(base('number')),
  boolean: (): Field<boolean> => make(base('boolean')),
  date: (): Field<Date> => make(base('date')),
  array: <T, O extends boolean, A extends boolean>(item: Field<T, O, A>): Field<T[]> => make(base('array', item.meta)),
}
