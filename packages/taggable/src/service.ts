import { FactoriaError } from '@factoria-js/core'
import type { Database, DbValue, QueryBuilder, Row } from '@factoria-js/database/contracts'
import type { PopularOptions, PopularTag, Tag, TagDraft, TagFilter, TagInput, TagInputs, TagOptions, TagService } from './contracts.ts'
import { TAG_TABLES as T } from './migration.ts'
import { invalid, limitOf, listOf, localeName, nameMap, slugOf, subjectKey, tagName, typeName } from './validate.ts'

type Reader = Pick<Database, 'from'>
type Raw = Pick<Database, 'dialect' | 'from' | 'rawQuery'>
type Key = ReturnType<typeof subjectKey>
type Names = Readonly<Record<string, string>>
type Builder = QueryBuilder<Row>

interface NameRef {
  readonly kind: 'name'
  readonly key: string
  readonly type: string | null
  readonly slug: string
  readonly name: string
  readonly names: Names
}
interface IdRef {
  readonly kind: 'id'
  readonly id: number
}
type Ref = NameRef | IdRef

interface Resolved {
  readonly tags: readonly Tag[]
  /** References that matched no stored tag. */
  readonly missing: number
}

const COLUMNS = ['id', 'name', 'slug', 'type', 'names', 'sort_order', 'created_at'] as const

const keyOf = (type: string | null, slug: string): string => `${type ?? ''}|${slug}`

const byOrder = (a: Tag, b: Tag): number => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name) || a.id - b.id

const byId = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true })

function toInstant(value: DbValue | undefined): Temporal.Instant {
  if (value instanceof Temporal.Instant) return value
  if (value instanceof Temporal.PlainDateTime) return value.toZonedDateTime('UTC').toInstant()
  if (typeof value === 'number' || typeof value === 'bigint') return Temporal.Instant.fromEpochMilliseconds(Number(value))
  const raw = String(value)
  // SQLite returns "2026-01-01 10:00:00"-style text for some column types.
  return Temporal.Instant.from(/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`)
}

function parseNames(value: DbValue | undefined): Names {
  if (typeof value !== 'string') return {}
  try {
    const parsed = JSON.parse(value) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  } catch {
    return {}
  }
}

function toTag(row: Row): Tag {
  return {
    id: Number(row.id),
    name: String(row.name),
    slug: String(row.slug),
    type: row.type === null || row.type === undefined ? null : String(row.type),
    names: parseNames(row.names),
    sortOrder: Number(row.sort_order),
    createdAt: toInstant(row.created_at),
  }
}

const notFound = (id: number): FactoriaError => new FactoriaError('FCT_E073', `Tag ${id} does not exist.`, { expose: true, meta: { id } })

const duplicate = (name: string, type: string | null): FactoriaError =>
  new FactoriaError('FCT_E083', `name: another tag${type === null ? '' : ` of type "${type}"`} already has the slug of "${name}".`, {
    expose: true,
    issues: [{ pointer: '#/name', detail: 'a tag with this slug already exists in the type.' }],
  })

/** Narrows a builder to one tag type; `null` means the untyped tags. */
function typed(builder: Builder, column: string, type: string | null): Builder {
  return type === null ? builder.whereNull(column) : builder.where(column, type)
}

/** The type a read is narrowed to: `undefined` every type, `null` untyped, else a checked type name. */
function filterOf(options: TagFilter | undefined): string | null | undefined {
  const type = options?.type
  return type === undefined || type === null ? type : typeName(type)
}

function tagId(tag: unknown, field = 'tag'): number {
  const id = (tag as { readonly id?: unknown } | null | undefined)?.id
  if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw invalid(`${field}.id`, 'must be an integer.')
  return id
}

function nameRef(name: unknown, names: unknown, type: string | null, field: string): NameRef {
  const clean = tagName(name, field)
  const slug = slugOf(clean, field)
  return { kind: 'name', key: keyOf(type, slug), type, slug, name: clean, names: nameMap(names, `${field}.names`) }
}

function toRef(input: unknown, type: string | null, field: string): Ref {
  if (typeof input === 'string') return nameRef(input, undefined, type, field)
  if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
    const entry = input as TagDraft & { readonly id?: unknown }
    return entry.id === undefined ? nameRef(entry.name, entry.names, type, field) : { kind: 'id', id: tagId(entry, field) }
  }
  throw invalid(field, 'must be a name, a draft ({ name }) or a tag.')
}

/** Checks every input and drops repeats (same slug in the type, same id), keeping the first. */
function parse(input: TagInputs, options: TagOptions | undefined, field = 'tags'): readonly Ref[] {
  const type = options?.type === undefined ? null : typeName(options.type, 'type')
  const seen = new Set<string>()
  const refs: Ref[] = []
  for (const entry of listOf(input, field)) {
    const ref = toRef(entry, type, field)
    const identity = ref.kind === 'id' ? `#${ref.id}` : ref.key
    if (seen.has(identity)) continue
    seen.add(identity)
    refs.push(ref)
  }
  return refs
}

/** The stored tag of each reference, in order; `undefined` where there is none. Two queries at most per type. */
async function find(q: Reader, refs: readonly Ref[]): Promise<readonly (Tag | undefined)[]> {
  const ids = refs.filter((ref) => ref.kind === 'id').map((ref) => ref.id)
  const byTagId = new Map<number, Tag>()
  if (ids.length > 0) for (const row of await q.from(T.tags).whereIn('id', ids).get()) byTagId.set(Number(row.id), toTag(row))
  const slugs = new Map<string | null, string[]>()
  for (const ref of refs) if (ref.kind === 'name') slugs.set(ref.type, [...(slugs.get(ref.type) ?? []), ref.slug])
  const byKey = new Map<string, Tag>()
  for (const [type, list] of slugs) {
    for (const row of await typed(q.from(T.tags).whereIn('slug', list), 'type', type).get()) {
      const tag = toTag(row)
      byKey.set(keyOf(tag.type, tag.slug), tag)
    }
  }
  return refs.map((ref) => (ref.kind === 'id' ? byTagId.get(ref.id) : byKey.get(ref.key)))
}

/**
 * Creates the tag, or returns the one that exists. The unique index on (slug, type) does not hold for untyped tags
 * (NULLs are distinct in SQL), so the service settles a race itself: after the insert it looks at every row with
 * that slug and type, the lowest id wins, and a loser removes its own row and returns the winner.
 */
async function createTag(q: Reader, ref: NameRef): Promise<Tag> {
  const existing = (await find(q, [ref]))[0]
  if (existing !== undefined) return existing
  const top = await typed(q.from(T.tags), 'type', ref.type).orderBy('sort_order', 'desc').first()
  let ownId: number | undefined
  try {
    const result = await q.from(T.tags).insert({
      name: ref.name,
      slug: ref.slug,
      type: ref.type,
      names: Object.keys(ref.names).length === 0 ? null : JSON.stringify(ref.names),
      sort_order: top === undefined ? 0 : Number(top.sort_order) + 1,
      created_at: Temporal.Now.instant(),
    })
    const generated = result.insertId ?? result.rows[0]?.id
    ownId = generated === undefined || generated === null ? undefined : Number(generated)
  } catch (error) {
    // The unique index refused it: another process created the tag between the lookup and the insert.
    const raced = (await find(q, [ref]))[0]
    if (raced === undefined) throw error
    return raced
  }
  const rows = await typed(q.from(T.tags).where('slug', ref.slug), 'type', ref.type).orderBy('id', 'asc').get()
  const winner = rows[0]
  if (winner === undefined) throw notFound(0)
  if (ownId !== undefined && Number(winner.id) !== ownId) await q.from(T.tags).where('id', ownId).delete()
  return toTag(winner)
}

/**
 * The stored tags of the references, each once. With `create` a name that does not exist is created and an id that
 * does not exist is FCT_E073; without it they are only counted in `missing`.
 */
async function resolve(q: Reader, refs: readonly Ref[], create: boolean): Promise<Resolved> {
  const found = await find(q, refs)
  const tags = new Map<number, Tag>()
  let missing = 0
  for (const [index, ref] of refs.entries()) {
    let tag = found[index]
    if (tag === undefined && create) {
      if (ref.kind === 'id') throw notFound(ref.id)
      tag = await createTag(q, ref)
    }
    if (tag === undefined) missing += 1
    else tags.set(tag.id, tag)
  }
  return { tags: [...tags.values()], missing }
}

function subjectRows(q: Reader, key: Key): Builder {
  return q.from(T.taggables).where('taggable_type', key.taggable_type).where('taggable_id', key.taggable_id)
}

/** Attaches the tag ids that the subject does not have yet. A concurrent attach of the same pair counts as done. */
async function linkAll(q: Reader, key: Key, ids: readonly number[]): Promise<void> {
  if (ids.length === 0) return
  const held = new Set((await subjectRows(q, key).whereIn('tag_id', ids).get()).map((row) => Number(row.tag_id)))
  const missing = ids.filter((id) => !held.has(id))
  if (missing.length === 0) return
  try {
    await q.from(T.taggables).insert(missing.map((id) => ({ tag_id: id, ...key })))
  } catch (error) {
    if ((await subjectRows(q, key).whereIn('tag_id', missing).count()) !== missing.length) throw error
  }
}

/** The tags of a subject, in display order; `filter` is as in `filterOf`. */
async function heldTags(q: Reader, key: Key, filter: string | null | undefined): Promise<readonly Tag[]> {
  let builder = q
    .from(T.taggables)
    .join(T.tags, `${T.taggables}.tag_id`, '=', `${T.tags}.id`)
    .where(`${T.taggables}.taggable_type`, key.taggable_type)
    .where(`${T.taggables}.taggable_id`, key.taggable_id)
    .select(...COLUMNS.map((column) => `${T.tags}.${column}`))
  if (filter !== undefined) builder = typed(builder, `${T.tags}.type`, filter)
  return (await builder.get()).map(toTag).toSorted(byOrder)
}

async function requireTag(q: Reader, id: number): Promise<Tag> {
  const row = await q.from(T.tags).where('id', id).first()
  if (row === undefined) throw notFound(id)
  return toTag(row)
}

/** `$1, $2, …` or `?, ?, …`, from placeholder number `from`, in the dialect of the connection. */
const marks = (db: Raw, from: number, count: number): string => Array.from({ length: count }, (_, index) => db.dialect.placeholder(from + index)).join(', ')

/**
 * Ids of the subjects carrying every one of `tagIds`: GROUP BY with HAVING COUNT(DISTINCT tag_id). The query builder
 * has no HAVING, so this is raw SQL; identifiers are quoted, every value is a bound parameter.
 */
async function subjectsWithAll(db: Raw, subjectType: string, tagIds: readonly number[]): Promise<readonly string[]> {
  const q = (name: string): string => db.dialect.quoteIdentifier(name)
  const sql =
    `select ${q('taggable_id')} from ${q(T.taggables)} where ${q('taggable_type')} = ${db.dialect.placeholder(0)} ` +
    `and ${q('tag_id')} in (${marks(db, 1, tagIds.length)}) ` +
    `group by ${q('taggable_id')} having count(distinct ${q('tag_id')}) = ${db.dialect.placeholder(tagIds.length + 1)}`
  const result = await db.rawQuery(sql, [subjectType, ...tagIds, tagIds.length])
  return result.rows.map((row) => String(row.taggable_id))
}

/** Tags with the number of subjects carrying them: raw SQL with GROUP BY, the bound parameter being the type. */
async function usage(db: Raw, filter: string | null | undefined): Promise<readonly PopularTag[]> {
  const q = (name: string): string => db.dialect.quoteIdentifier(name)
  const columns = COLUMNS.map((column) => `${q(T.tags)}.${q(column)}`).join(', ')
  const where = filter === undefined ? '' : filter === null ? ` where ${q(T.tags)}.${q('type')} is null` : ` where ${q(T.tags)}.${q('type')} = ${db.dialect.placeholder(0)}`
  const sql =
    `select ${columns}, count(*) as ${q('taggings')} from ${q(T.tags)} inner join ${q(T.taggables)} on ${q(T.taggables)}.${q('tag_id')} = ${q(T.tags)}.${q('id')}` +
    `${where} group by ${columns}`
  const result = await db.rawQuery(sql, typeof filter === 'string' ? [filter] : [])
  return result.rows.map((row) => ({ ...toTag(row), count: Number(row.taggings) }))
}

const byUse = (a: PopularTag, b: PopularTag): number => b.count - a.count || a.name.localeCompare(b.name) || a.id - b.id

/**
 * The name of the tag in `locale`, falling back to the bare language (`pt-BR` → `pt`) and then to `tag.name`.
 * Without a locale it is the name.
 */
export function nameOf(tag: Pick<Tag, 'name' | 'names'>, locale?: string): string {
  if (locale === undefined) return tag.name
  const exact = tag.names[locale]
  if (exact !== undefined) return exact
  const language = locale.split('-')[0] ?? locale
  return tag.names[language] ?? tag.name
}

/**
 * The tagging service over a database connection. The plugin calls this with `() => container.make('db')`; call it
 * yourself to use the service without the plugin (tests, scripts).
 */
export function createTags(database: () => Database): TagService {
  async function findOrCreate(input: TagInput, options?: TagOptions): Promise<Tag>
  async function findOrCreate(inputs: readonly TagInput[], options?: TagOptions): Promise<readonly Tag[]>
  async function findOrCreate(input: TagInput | readonly TagInput[], options?: TagOptions): Promise<Tag | readonly Tag[]> {
    const refs = parse(input, options)
    const db = database()
    if (Array.isArray(input)) return (await resolve(db, refs, true)).tags
    const [tag] = (await resolve(db, refs, true)).tags
    if (tag === undefined) throw notFound(0)
    return tag
  }

  return {
    findOrCreate,

    async attach(subject, tags, options) {
      const key = subjectKey(subject)
      const refs = parse(tags, options)
      const db = database()
      const { tags: resolved } = await resolve(db, refs, true)
      await db.transaction((trx) => linkAll(trx, key, resolved.map((tag) => tag.id)))
      return resolved
    },

    async detach(subject, tags, options) {
      const key = subjectKey(subject)
      const db = database()
      const { tags: found } = await resolve(db, parse(tags, options), false)
      return found.length === 0 ? 0 : subjectRows(db, key).whereIn('tag_id', found.map((tag) => tag.id)).delete()
    },

    async sync(subject, tags, options) {
      const key = subjectKey(subject)
      const kind = options?.type === undefined ? null : typeName(options.type, 'type')
      const db = database()
      const { tags: wanted } = await resolve(db, parse(tags, options), true)
      const stray = wanted.find((tag) => tag.type !== kind)
      if (stray !== undefined) throw invalid('tags', `tag ${stray.id} is of type ${stray.type === null ? 'none' : `"${stray.type}"`}, but this sync is for ${kind === null ? 'untyped tags' : `type "${kind}"`}.`)
      await db.transaction(async (trx) => {
        const keep = new Set(wanted.map((tag) => tag.id))
        const stale = (await heldTags(trx, key, kind)).filter((tag) => !keep.has(tag.id)).map((tag) => tag.id)
        if (stale.length > 0) await subjectRows(trx, key).whereIn('tag_id', stale).delete()
        await linkAll(trx, key, wanted.map((tag) => tag.id))
      })
      return wanted
    },

    async tagsOf(subject, options) {
      return heldTags(database(), subjectKey(subject), filterOf(options))
    },

    async withAnyTags(subjectType, tags, options) {
      const owner = typeName(subjectType, 'subjectType')
      const db = database()
      const { tags: found } = await resolve(db, parse(tags, options), false)
      if (found.length === 0) return []
      const rows = await db
        .from(T.taggables)
        .where('taggable_type', owner)
        .whereIn('tag_id', found.map((tag) => tag.id))
        .select('taggable_id')
        .groupBy('taggable_id')
        .get()
      return rows.map((row) => String(row.taggable_id)).toSorted(byId)
    },

    async withAllTags(subjectType, tags, options) {
      const owner = typeName(subjectType, 'subjectType')
      const db = database()
      const { tags: found, missing } = await resolve(db, parse(tags, options), false)
      // A tag that does not exist is carried by nobody, so no subject has all of them.
      if (found.length === 0 || missing > 0) return []
      return (await subjectsWithAll(db, owner, found.map((tag) => tag.id))).toSorted(byId)
    },

    async withoutTags(subjectType, tags, options) {
      const owner = typeName(subjectType, 'subjectType')
      const db = database()
      const { tags: found } = await resolve(db, parse(tags, options), false)
      let builder = db.from(T.taggables).where('taggable_type', owner)
      if (found.length > 0) {
        const q = (name: string): string => db.dialect.quoteIdentifier(name)
        builder = builder.whereRaw(
          `${q('taggable_id')} not in (select ${q('taggable_id')} from ${q(T.taggables)} where ${q('taggable_type')} = ? and ${q('tag_id')} in (${found.map(() => '?').join(', ')}))`,
          [owner, ...found.map((tag) => tag.id)],
        )
      }
      const rows = await builder.select('taggable_id').groupBy('taggable_id').get()
      return rows.map((row) => String(row.taggable_id)).toSorted(byId)
    },

    async popular(options?: PopularOptions) {
      const limit = options?.limit === undefined ? 10 : limitOf(options.limit)
      const used = await usage(database(), filterOf(options))
      return used.toSorted(byUse).slice(0, limit)
    },

    async rename(tag, name) {
      const id = tagId(tag)
      const clean = tagName(name)
      const slug = slugOf(clean)
      const db = database()
      const current = await requireTag(db, id)
      const taken = async (): Promise<boolean> => {
        const other = await typed(db.from(T.tags).where('slug', slug), 'type', current.type).first()
        return other !== undefined && Number(other.id) !== id
      }
      if (await taken()) throw duplicate(clean, current.type)
      try {
        await db.from(T.tags).where('id', id).update({ name: clean, slug })
      } catch (error) {
        if (await taken()) throw duplicate(clean, current.type)
        throw error
      }
      return requireTag(db, id)
    },

    async translate(tag, locale, name) {
      const id = tagId(tag)
      const where = localeName(locale)
      const clean = tagName(name)
      const db = database()
      const current = await requireTag(db, id)
      await db.from(T.tags).where('id', id).update({ names: JSON.stringify({ ...current.names, [where]: clean }) })
      return requireTag(db, id)
    },

    async delete(tag) {
      const id = tagId(tag)
      // The pivot rows go first, so the delete does not depend on the engine enforcing the cascade.
      return database().transaction(async (trx) => {
        await trx.from(T.taggables).where('tag_id', id).delete()
        return (await trx.from(T.tags).where('id', id).delete()) > 0
      })
    },

    async reorder(type, orderedIds) {
      const kind = type === null ? null : typeName(type, 'type')
      const wanted = listOfIds(orderedIds)
      await database().transaction(async (trx) => {
        const current = (await typed(trx.from(T.tags), 'type', kind).get()).map(toTag).toSorted(byOrder)
        const known = new Set(current.map((tag) => tag.id))
        for (const id of wanted) if (!known.has(id)) throw notFound(id)
        const listed = new Set(wanted)
        const order = [...wanted, ...current.filter((tag) => !listed.has(tag.id)).map((tag) => tag.id)]
        const before = new Map(current.map((tag) => [tag.id, tag.sortOrder]))
        for (const [position, id] of order.entries()) {
          if (before.get(id) !== position) await trx.from(T.tags).where('id', id).update({ sort_order: position })
        }
      })
    },
  }
}

/** Integer ids without repeats; anything else is FCT_E042. */
function listOfIds(value: unknown): readonly number[] {
  if (!Array.isArray(value)) throw invalid('orderedIds', 'must be a list of tag ids.')
  const ids = (value as readonly unknown[]).map((id) => tagId({ id }, 'orderedIds'))
  if (new Set(ids).size !== ids.length) throw invalid('orderedIds', 'must not repeat an id.')
  return ids
}
